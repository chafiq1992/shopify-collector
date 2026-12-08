import os
import json
import logging
import re
from typing import List, Optional, Dict, Any, Tuple
import asyncio

logger = logging.getLogger(__name__)
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Query, HTTPException, Header, Request, Depends, Response, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import JSONResponse, FileResponse
import httpx
import hmac, hashlib, base64
from datetime import date, datetime, timezone, timedelta
from urllib.parse import quote
from pydantic import BaseModel, Field
import random
from functools import lru_cache
from contextlib import asynccontextmanager
from contextvars import ContextVar
from io import BytesIO
import qrcode
from qrcode.constants import ERROR_CORRECT_M
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, case, or_
from sqlalchemy.exc import IntegrityError

# Local auth/db modules (optional)
HAVE_AUTH_DB = True
try:
    from .db import get_session, init_db, SessionLocal
    from .models import User, OrderEvent, DailyUserStats, AppSetting, PrintJob, ReturnScan
    from . import collection_tracking as tracking
    from .auth_routes import router as auth_router, get_current_user, get_current_user_optional, require_admin, hash_password
    from .admin_bootstrap_routes import router as admin_bootstrap_router
    from .shopify_oauth_routes import router as shopify_oauth_router
    from .settings_store import (
        get_invoice_routing_rules,
        get_shopify_oauth_record,
        list_registered_shopify_store_labels,
        list_shopify_oauth_store_labels,
        register_shopify_store_label,
        set_invoice_routing_rules,
    )
    from .return_scan_routes import router as return_scan_router
    from .confirmation_routes import router as confirmation_router
    from .confirmation_draft_routes import router as confirmation_draft_router
    from .confirmation_product_routes import router as confirmation_product_router
    from .confirmation_orders_routes import router as confirmation_orders_router
    from .chat_request_routes import router as chat_request_router
    from .chat_order_routes import router as chat_order_router
    from .inventory_helper_routes import router as inventory_helper_router
except Exception:
    HAVE_AUTH_DB = False
    get_session = None  # type: ignore
    init_db = None  # type: ignore
    SessionLocal = None  # type: ignore
    PrintJob = None  # type: ignore
    auth_router = None  # type: ignore
    admin_bootstrap_router = None  # type: ignore
    def get_current_user():  # type: ignore
        raise HTTPException(status_code=503, detail="auth not configured")
    def require_admin():  # type: ignore
        raise HTTPException(status_code=503, detail="auth not configured")
    async def get_current_user_optional():  # type: ignore
        return None
    class User(BaseModel):  # type: ignore
        id: str = "unknown"
        email: Optional[str] = None
        name: Optional[str] = None
    class OrderEvent:  # type: ignore
        # placeholder for typing only
        pass
    class DailyUserStats:  # type: ignore
        pass

# Order Tagger imports
from .geocode import geocode_order_address
from .geo_zones import load_zones, find_zone_match

# Delivery Rate Calculator routes (no DB/auth dependency, only Shopify)
try:
    from .delivery_rate_routes import router as delivery_rate_router
except Exception:
    delivery_rate_router = None  # type: ignore

# ---------- Settings (multi-store) ----------
SHOPIFY_API_VERSION = os.environ.get("SHOPIFY_API_VERSION", "2025-01").strip()
try:
    SHOPIFY_OVERRIDES_TIMEOUT_SECONDS = float(os.environ.get("SHOPIFY_OVERRIDES_TIMEOUT_SECONDS", "6").strip() or 6)
except Exception:
    SHOPIFY_OVERRIDES_TIMEOUT_SECONDS = 6.0

# Back-compat defaults (irrakids-only) while supporting per-store overrides
DEFAULT_DOMAIN = os.environ.get("IRRAKIDS_STORE_DOMAIN", "").strip()
DEFAULT_PASSWORD = os.environ.get("SHOPIFY_PASSWORD", "").strip()
DEFAULT_API_KEY = os.environ.get("SHOPIFY_API_KEY", "").strip()
_STORE_LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")


def normalize_store_label(store: Optional[str], *, default: str = "irrakids") -> str:
    raw = (store or default or "irrakids").strip().lower()
    if not raw:
        raw = default or "irrakids"
    if not _STORE_LABEL_RE.match(raw):
        raise HTTPException(status_code=400, detail="invalid store label")
    return raw


def _store_env_suffix(store_key: str) -> str:
    return re.sub(r"[^A-Z0-9]+", "_", (store_key or "").upper()).strip("_")

def resolve_store_settings(store: Optional[str]) -> Tuple[str, str, str]:
    """Return (domain, password, api_key) for the requested store.

    Supports any normalized store label through:
      SHOPIFY_SHOP_DOMAIN_<STORE>, SHOPIFY_ACCESS_TOKEN_<STORE>, SHOPIFY_API_KEY_<STORE>

    Keeps legacy env vars for irrakids and irranova.
    """
    key = normalize_store_label(store)

    # New preferred env var convention:
    #   SHOPIFY_SHOP_DOMAIN_<STORE> and SHOPIFY_ACCESS_TOKEN_<STORE>
    # Back-compat:
    #   IRRAKIDS_STORE_DOMAIN / IRRANOVA_STORE_DOMAIN and *_SHOPIFY_PASSWORD / SHOPIFY_PASSWORD
    upper = _store_env_suffix(key)
    domain = os.environ.get(f"SHOPIFY_SHOP_DOMAIN_{upper}", "").strip()
    token = os.environ.get(f"SHOPIFY_ACCESS_TOKEN_{upper}", "").strip()
    api_key = os.environ.get(f"SHOPIFY_API_KEY_{upper}", "").strip()

    if key == "irranova":
        # IMPORTANT:
        # - Do NOT fall back to DEFAULT_PASSWORD for irranova.
        #   DEFAULT_PASSWORD is the global SHOPIFY_PASSWORD and is intended for irrakids.
        #   Falling back would send the wrong token to the wrong shop (causing 401),
        #   and would prevent OAuth DB fallback from ever being used.
        domain = domain or os.environ.get("IRRANOVA_STORE_DOMAIN", "").strip()
        token = token or os.environ.get("IRRANOVA_SHOPIFY_PASSWORD", "").strip()
        api_key = api_key or os.environ.get("IRRANOVA_SHOPIFY_API_KEY", "").strip()
    elif key == "irrakids":
        # irrakids keeps backward compatibility with global fallbacks
        domain = domain or os.environ.get("IRRAKIDS_STORE_DOMAIN", DEFAULT_DOMAIN).strip()
        token = token or (os.environ.get("IRRAKIDS_SHOPIFY_PASSWORD", "").strip() or DEFAULT_PASSWORD)
        api_key = api_key or (os.environ.get("IRRAKIDS_SHOPIFY_API_KEY", "").strip() or DEFAULT_API_KEY)

    return (domain, token, api_key)


def _oauth_store_keys_raw() -> str:
    return (
        (os.environ.get("SHOPIFY_STORE_KEYS") or "").strip()
        or (os.environ.get("SHOPIFY_STORE_KEY") or "").strip()
        or (os.environ.get("SHOPIFY_OAUTH_STORES") or "").strip()
    )


def _oauth_enabled_stores() -> set[str]:
    raw = _oauth_store_keys_raw()
    if not raw:
        return {"irranova"}  # safe default
    out: set[str] = set()
    for part in raw.split(","):
        p = (part or "").strip().lower()
        if p:
            out.add(p)
    return out


def _oauth_all_stores_enabled() -> bool:
    raw = _oauth_store_keys_raw()
    return raw in ("*", "all", "ALL")


def _store_labels_from_env() -> set[str]:
    labels = {"irrakids", "irranova"}
    for env_key in os.environ:
        if env_key.startswith("SHOPIFY_SHOP_DOMAIN_"):
            labels.add(env_key.removeprefix("SHOPIFY_SHOP_DOMAIN_").lower())
        elif env_key.startswith("SHOPIFY_ACCESS_TOKEN_"):
            labels.add(env_key.removeprefix("SHOPIFY_ACCESS_TOKEN_").lower())
        elif env_key.startswith("SHOPIFY_CLIENT_ID_"):
            labels.add(env_key.removeprefix("SHOPIFY_CLIENT_ID_").lower())
        elif env_key.startswith("SHOPIFY_CLIENT_SECRET_"):
            labels.add(env_key.removeprefix("SHOPIFY_CLIENT_SECRET_").lower())
    if not _oauth_all_stores_enabled():
        labels.update(_oauth_enabled_stores())
    return {label for label in labels if _STORE_LABEL_RE.match(label)}


async def known_store_labels() -> list[str]:
    labels = set(_store_labels_from_env())
    if HAVE_AUTH_DB and SessionLocal is not None:
        try:
            async with SessionLocal() as db:  # type: ignore[misc]
                labels.update(await list_shopify_oauth_store_labels(db))  # type: ignore[name-defined]
                labels.update(await list_registered_shopify_store_labels(db))  # type: ignore[name-defined]
        except Exception:
            pass
    return sorted(labels)


async def resolve_store_settings_effective(store: Optional[str]) -> Tuple[str, str, str]:
    """
    Mixed-mode Shopify credential resolver:
    - Prefer env for all stores (new vars first, then legacy)
    - If store is OAuth-enabled and env is missing, fall back to DB shopify_oauth record
    """
    domain, token, api_key = resolve_store_settings(store)
    if domain and token:
        return (domain, token, api_key)

    key = normalize_store_label(store)

    if HAVE_AUTH_DB and SessionLocal is not None:
        try:
            async with SessionLocal() as db:  # type: ignore[misc]
                rec = await get_shopify_oauth_record(db, key)  # type: ignore[arg-type]
                if isinstance(rec, dict):
                    shop = (rec.get("shop") or "").strip().lower()
                    access_token = (rec.get("access_token") or "").strip()
                    if shop and access_token:
                        return (shop, access_token, api_key)
        except Exception:
            pass

    return (domain, token, api_key)

# ---------- FastAPI ----------
# The interactive docs publish every route and parameter of this API, which
# carries customer data. Off unless explicitly asked for (e.g. local dev).
ENABLE_API_DOCS = os.environ.get("ENABLE_API_DOCS", "").strip().lower() in ("1", "true", "yes", "on")
app = FastAPI(
    title="Order Collector API",
    version="1.0.0",
    docs_url="/docs" if ENABLE_API_DOCS else None,
    redoc_url="/redoc" if ENABLE_API_DOCS else None,
    openapi_url="/openapi.json" if ENABLE_API_DOCS else None,
)
if HAVE_AUTH_DB and auth_router is not None:
    app.include_router(auth_router)
if HAVE_AUTH_DB and admin_bootstrap_router is not None:
    app.include_router(admin_bootstrap_router)
if HAVE_AUTH_DB and "shopify_oauth_router" in globals() and shopify_oauth_router is not None:  # type: ignore[name-defined]
    app.include_router(shopify_oauth_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "return_scan_router" in globals() and return_scan_router is not None:  # type: ignore[name-defined]
    app.include_router(return_scan_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "confirmation_router" in globals() and confirmation_router is not None:  # type: ignore[name-defined]
    app.include_router(confirmation_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "confirmation_draft_router" in globals() and confirmation_draft_router is not None:  # type: ignore[name-defined]
    app.include_router(confirmation_draft_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "confirmation_product_router" in globals() and confirmation_product_router is not None:  # type: ignore[name-defined]
    app.include_router(confirmation_product_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "confirmation_orders_router" in globals() and confirmation_orders_router is not None:  # type: ignore[name-defined]
    app.include_router(confirmation_orders_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "chat_request_router" in globals() and chat_request_router is not None:  # type: ignore[name-defined]
    app.include_router(chat_request_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "chat_order_router" in globals() and chat_order_router is not None:  # type: ignore[name-defined]
    app.include_router(chat_order_router)  # type: ignore[arg-type]
if HAVE_AUTH_DB and "inventory_helper_router" in globals() and inventory_helper_router is not None:  # type: ignore[name-defined]
    app.include_router(inventory_helper_router)  # type: ignore[arg-type]
if delivery_rate_router is not None:
    app.include_router(delivery_rate_router)

# CORS (relaxed for simplicity; tighten in prod)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Compress JSON responses to reduce payload sizes for large order lists
app.add_middleware(GZipMiddleware, minimum_size=500)

# NOTE: Static mount is added AFTER API routes to avoid shadowing /api paths.

# ---------- Lightweight Print Relay (in-memory) ----------
# This lets the same Cloud Run service act as the relay for phone → PC printing.

RELAY_API_KEY = os.environ.get("API_KEY", "CHANGE_ME_API_KEY").strip()

def _load_pcs_from_env() -> Dict[str, str]:
    pcs: Dict[str, str] = {}
    # Look for pairs like PC_ID_1 / PC_SECRET_1, PC_ID_2 / PC_SECRET_2, ...
    for i in range(1, 11):
        pid = os.environ.get(f"PC_ID_{i}")
        sec = os.environ.get(f"PC_SECRET_{i}")
        if pid and sec:
            pcs[pid] = sec
    # Back-compat: allow single pair PC_ID / PC_SECRET
    pid = os.environ.get("PC_ID")
    sec = os.environ.get("PC_SECRET")
    if pid and sec:
        pcs[pid] = sec
    return pcs

PCS: Dict[str, str] = _load_pcs_from_env() or {
    "pc-lab-1": "SECRET1",
}

# Default routing and webhook secrets
DEFAULT_PC_ID = os.environ.get("DEFAULT_PC_ID", next(iter(PCS.keys()), "pc-lab-1")).strip()
SHOPIFY_WEBHOOK_SECRET_DEFAULT = os.environ.get("SHOPIFY_WEBHOOK_SECRET", "").strip()
SHOPIFY_WEBHOOK_SECRET_IRRAKIDS = os.environ.get("IRRAKIDS_SHOPIFY_WEBHOOK_SECRET", "").strip()
SHOPIFY_WEBHOOK_SECRET_IRRANOVA = os.environ.get("IRRANOVA_SHOPIFY_WEBHOOK_SECRET", "").strip()
IRRAKIDS_STORE_DOMAIN = os.environ.get("IRRAKIDS_STORE_DOMAIN", "").strip().lower()
IRRANOVA_STORE_DOMAIN = os.environ.get("IRRANOVA_STORE_DOMAIN", "").strip().lower()
AUTO_TAGGING_ENABLED = os.environ.get("AUTO_TAGGING_ENABLED", "0").strip() in ("1", "true", "TRUE", "yes", "on")
AUTO_TAGGING_ENABLED_IRRAKIDS = os.environ.get("AUTO_TAGGING_ENABLED_IRRAKIDS", "").strip()
AUTO_TAGGING_ENABLED_IRRANOVA = os.environ.get("AUTO_TAGGING_ENABLED_IRRANOVA", "").strip()
ZONES_FILE_IRRAKIDS = os.environ.get("IRRAKIDS_ZONES_FILE", "").strip()
ZONES_FILE_IRRANOVA = os.environ.get("IRRANOVA_ZONES_FILE", "").strip()
ADDRESS_ALIAS_FILE = os.environ.get("ADDRESS_ALIAS_FILE", "").strip()
GEO_BOUNDS_SW = os.environ.get("GEO_BOUNDS_SW", "-13.5,20.5").strip()
GEO_BOUNDS_NE = os.environ.get("GEO_BOUNDS_NE", "-0.5,36.1").strip()

# Optional dedupe/cutoff controls
PC_TAG_MIN_CREATED_AT = os.environ.get("PC_TAG_MIN_CREATED_AT", "").strip()  # ISO8601 e.g., 2025-01-01T00:00:00Z
RECENT_ENQUEUE_SECONDS = int(os.environ.get("RECENT_ENQUEUE_SECONDS", "30").strip() or 30)
RECENT_ENQUEUED_ORDERS: Dict[str, int] = {}

# ── Reliable job store with lease semantics, dedup, and auto-reclaim ──
_JOB_LOCK = asyncio.Lock()
# { pc_id -> { job_id -> { "payload": {...}, "status": "pending"|"inflight", "leased_at": float|None, "attempts": int } } }
JOB_STORE: Dict[str, Dict[str, dict]] = {}
_DEDUP_CACHE: Dict[str, float] = {}
_DEDUP_WINDOW_SEC = 30
_INFLIGHT_TIMEOUT_SEC = 90
_MAX_ATTEMPTS = 4

# THE switch for running beside another live deployment of this app, named to
# match /opt/apex and /opt/whatsapp on the same box. It defaults to ON so the
# Cloud Run service — which does not set it — keeps behaving exactly as it
# does today; only the Netcup deployment ever sets it to 0.
#
# This app runs no schedulers and no cron: every `while True` in it is either
# request-scoped pagination or a long-poll with a deadline. The one piece of
# queue-consuming work is the /pull print relay below.
WORKER_LOOPS = (os.environ.get("WORKER_LOOPS", "1") or "1").strip() not in ("0", "false", "False")

def _dedup_key_for_label(delivery_order_id: str, store: Optional[str] = None) -> str:
    return f"label:{delivery_order_id}:{store or ''}"

def _dedup_key_for_orders(orders: list, store: Optional[str] = None) -> str:
    return f"orders:{','.join(sorted(str(o).lstrip('#') for o in orders))}:{store or ''}"

def _print_order_numbers(orders: list) -> list[str]:
    return list(dict.fromkeys(str(o).strip().lstrip('#') for o in orders if str(o).strip().lstrip('#')))

def _print_job_id(pc_id: str, request_id: Optional[str]) -> str:
    import uuid
    if request_id:
        return hashlib.sha256(f"{pc_id}\0{request_id}".encode()).hexdigest()
    return str(uuid.uuid4())

def _print_content(payload: dict) -> dict:
    return {"orders": sorted(_print_order_numbers(payload.get("orders") or [])),
            "copies": payload.get("copies", 1), "pdf_url": payload.get("pdf_url"),
            "store": payload.get("store"), "type": payload.get("type"),
            "delivery_order_id": payload.get("delivery_order_id"), "envoy_code": payload.get("envoy_code")}

async def _enqueue_job(pc_id: str, payload: dict, dedup_key: str = "") -> dict:
    """Enqueue once, including retries after a lost response or a completed print."""
    import time as _t
    now = _t.time()
    if SessionLocal is not None and PrintJob is not None:
        try:
            from datetime import datetime, timezone
            from datetime import timedelta
            async with SessionLocal() as session:
                # Serialize enqueue decisions across PostgreSQL instances. SQLite's
                # write transaction provides the same protection for local installs.
                from sqlalchemy import text, update
                if session.bind.dialect.name == "postgresql":
                    lock_key = int.from_bytes(hashlib.sha256(pc_id.encode()).digest()[:8], "big", signed=True)
                    await session.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})
                else:
                    await session.execute(update(PrintJob).where(PrintJob.pc_id == pc_id).values(status=PrintJob.status))
                existing = await session.scalar(select(PrintJob).where(
                    PrintJob.pc_id == pc_id, PrintJob.job_id == payload["job_id"],
                ))
                if existing and _print_content(existing.payload) != _print_content(payload):
                    raise HTTPException(status_code=409, detail="Print request ID was reused with different content")
                if existing and existing.status == "alias":
                    existing = await session.scalar(select(PrintJob).where(
                        PrintJob.pc_id == pc_id, PrintJob.job_id == existing.payload["duplicate_of"],
                    ))
                if dedup_key:
                    cutoff = datetime.now(timezone.utc) - timedelta(seconds=_DEDUP_WINDOW_SEC)
                    recent = PrintJob.created_at >= cutoff
                    if payload.get("type") == "label":
                        recent = recent & (PrintJob.status != "failed")
                    existing = existing or await session.scalar(
                        select(PrintJob).where(
                            PrintJob.dedup_key == dedup_key,
                            PrintJob.pc_id == pc_id,
                            or_(PrintJob.status.in_(["pending", "inflight"]), recent),
                        ).limit(1)
                    )
                if existing:
                    if existing.job_id != payload["job_id"]:
                        # Remember this request ID as well. Otherwise a lost
                        # duplicate response retried after the click window
                        # could create another copy of the completed batch.
                        alias = await session.scalar(select(PrintJob.id).where(PrintJob.job_id == payload["job_id"]))
                        if not alias:
                            session.add(PrintJob(job_id=payload["job_id"], pc_id=pc_id,
                                payload={**payload, "duplicate_of": existing.job_id}, status="alias", attempts=0))
                            await session.flush()
                    count = await session.scalar(
                        select(func.count()).select_from(PrintJob).where(
                            PrintJob.pc_id == pc_id,
                            PrintJob.status.in_(["pending", "inflight"]),
                        )
                    )
                    await session.commit()
                    return {"ok": True, "job_id": existing.job_id, "queued": count or 0, "dedup": True, "status": existing.status}
                row = PrintJob(
                    job_id=payload["job_id"],
                    pc_id=pc_id,
                    payload=payload,
                    status="pending",
                    leased_at=None,
                    attempts=0,
                    dedup_key=dedup_key or None,
                )
                session.add(row)
                await session.commit()
                count = await session.scalar(
                    select(func.count()).select_from(PrintJob).where(
                        PrintJob.pc_id == pc_id,
                        PrintJob.status.in_(["pending", "inflight"]),
                    )
                )
                return {"ok": True, "job_id": payload["job_id"], "queued": count or 1}
        except HTTPException:
            raise
        except Exception as e:
            logger.exception("[PRINT_RELAY] DB enqueue failed")
            # A commit may have succeeded before the connection failed. Creating
            # a second, process-local copy would make that uncertainty a duplicate.
            raise HTTPException(status_code=503, detail="Print queue unavailable; retry the same request") from e
    async with _JOB_LOCK:
        store_q = JOB_STORE.setdefault(pc_id, {})
        existing = store_q.get(payload["job_id"])
        if existing and _print_content(existing["payload"]) != _print_content(payload):
            raise HTTPException(status_code=409, detail="Print request ID was reused with different content")
        if existing and existing["status"] == "alias":
            existing = store_q.get(existing["payload"]["duplicate_of"])
        if not existing and dedup_key:
            existing = next((j for j in store_q.values() if j.get("dedup_key") == dedup_key and (
                j["status"] in ("pending", "inflight")
                or (now - j.get("created_at", 0) < _DEDUP_WINDOW_SEC
                    and (payload.get("type") != "label" or j["status"] != "failed"))
            )), None)
        count = sum(j["status"] in ("pending", "inflight") for j in store_q.values())
        if existing:
            if existing["payload"]["job_id"] != payload["job_id"]:
                store_q[payload["job_id"]] = {"payload": {**payload, "duplicate_of": existing["payload"]["job_id"]}, "status": "alias", "attempts": 0, "created_at": now}
            return {"ok": True, "job_id": existing["payload"]["job_id"], "queued": count, "dedup": True, "status": existing["status"]}
        jid = payload["job_id"]
        store_q[jid] = {"payload": payload, "status": "pending", "leased_at": None, "attempts": 0, "dedup_key": dedup_key, "created_at": now}
        return {"ok": True, "job_id": jid, "queued": count + 1}

# Backward-compat alias so any old code referencing JOBS still works at import-time
JOBS = JOB_STORE
# In-memory minimal customer override cache: { "store:order_no" -> { customer, shippingAddress, phone, email, tags } }
ORDER_OVERRIDES: Dict[str, Dict[str, Any]] = {}


def _override_cache_key(store: Optional[str], order_no: str) -> str:
    return f"{(store or '').strip().lower()}:{str(order_no or '').strip().lstrip('#')}"

# Lightweight in-memory cache for orders API responses, with TTL and basic LRU trimming
from time import time as _now
ORDERS_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
ORDERS_CACHE_TTL_SECONDS = int(os.environ.get("ORDERS_CACHE_TTL_SECONDS", "5").strip() or 5)
ORDERS_CACHE_MAX_KEYS = int(os.environ.get("ORDERS_CACHE_MAX_KEYS", "200").strip() or 200)

def _orders_cache_key(payload: Dict[str, Any]) -> str:
    try:
        # Stable key using sorted JSON
        return json.dumps(payload, sort_keys=True, separators=(",", ":"))
    except Exception:
        return str(payload)

def _orders_cache_get(key: str) -> Optional[Dict[str, Any]]:
    try:
        ts, val = ORDERS_CACHE.get(key, (0.0, None))
        if not val:
            return None
        if (_now() - ts) > ORDERS_CACHE_TTL_SECONDS:
            try: del ORDERS_CACHE[key]
            except Exception: pass
            return None
        return val
    except Exception:
        return None

def _orders_cache_set(key: str, val: Dict[str, Any]):
    try:
        ORDERS_CACHE[key] = (_now(), val)
        # Trim oldest if above limit
        if len(ORDERS_CACHE) > ORDERS_CACHE_MAX_KEYS:
            try:
                oldest_key = sorted(ORDERS_CACHE.items(), key=lambda kv: kv[1][0])[0][0]
                del ORDERS_CACHE[oldest_key]
            except Exception:
                pass
    except Exception:
        pass

@lru_cache(maxsize=4096)
def _qr_png_b64(text: str, box_size: int = 8, border: int = 2) -> str:
    """Generate a compact QR PNG (base64-encoded, ASCII) for the given text.

    Cached in-memory to handle bursts efficiently.
    """
    try:
        qr = qrcode.QRCode(
            version=None,
            error_correction=ERROR_CORRECT_M,
            box_size=box_size,
            border=border,
        )
        qr.add_data(text)
        qr.make(fit=True)
        img = qr.make_image(fill_color="black", back_color="white")
        buf = BytesIO()
        img.save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception:
        # Fallback: return empty string on any unexpected issue
        return ""

class EnqueueBody(BaseModel):
    pc_id: str
    orders: List[str] = []
    copies: int = 1
    pdf_url: Optional[str] = None
    store: Optional[str] = None
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=128)

class EnqueueLabelBody(BaseModel):
    delivery_order_id: str
    store: Optional[str] = None
    envoy_code: Optional[str] = None
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    order_number: Optional[str] = Field(default=None, max_length=64)
    company: Optional[str] = Field(default=None, max_length=128)

class AckBody(BaseModel):
    pc_id: str
    secret: str
    job_id: str
    retry: bool = True
    error: Optional[str] = Field(default=None, max_length=500)
    lease_attempt: Optional[int] = Field(default=None, ge=1)

def _require_api_key(x_api_key: Optional[str]):
    if RELAY_API_KEY and x_api_key != RELAY_API_KEY:
        raise HTTPException(status_code=401, detail="bad api key")

def _has_relay_access(x_api_key: Optional[str], authorization: Optional[str]) -> bool:
    if x_api_key and x_api_key == RELAY_API_KEY:
        return True
    if authorization and authorization.startswith("Bearer "):
        try:
            from jose import jwt as _jwt
            _jwt.decode(authorization.split(" ", 1)[1], os.environ.get("JWT_SECRET", ""), algorithms=["HS256"])
            return True
        except Exception:
            return False
    return False

def _require_pc(pc_id: str, secret: str):
    expect = PCS.get(pc_id)
    if not expect or secret != expect:
        raise HTTPException(status_code=401, detail="unauthorized")


# ---------- Print-route access: /api/overrides and /api/delivery-label ----------
# Both return customer data (name, phone, address) and are called by three kinds
# of client: signed-in staff in the browser (bearer token), the print agents on
# the shop PCs (pc_id + X-PC-Secret, exactly as /pull), and a browser tab opened
# with window.open(), which cannot carry a header (a short-lived signed URL,
# /api/delivery-label only).
#
# The agents are installed on shop PCs and are updated by hand, so this rolls
# out in two steps. While PRINT_ROUTES_ENFORCE is off, a request with none of
# the three is still served, and leaves one greppable line in the log:
#     print_route_unauthenticated route=<name> ip=<client> ua=<user agent>
# Once that line stops appearing, set PRINT_ROUTES_ENFORCE=1 and such requests
# get a 401.
PRINT_ROUTES_ENFORCE = os.environ.get("PRINT_ROUTES_ENFORCE", "0").strip().lower() in ("1", "true", "yes", "on")
LABEL_URL_TTL_SECONDS = 600  # signed label links live at most 10 minutes
import time as _time_mod


def _print_route_log(line: str) -> None:
    # print(), like the rest of this module: uvicorn only configures its own
    # loggers, so an INFO record on a module logger would never reach docker logs.
    print(line, flush=True)


def _label_signing_key() -> Optional[bytes]:
    # Derived from JWT_SECRET (already a server-only secret) with a fixed label,
    # so a label signature can never double as anything else. Refuse to sign at
    # all with the development default.
    secret = (os.environ.get("JWT_SECRET") or "").strip()
    if not secret or secret == "CHANGE_ME_SECRET":
        return None
    return hmac.new(secret.encode("utf-8"), b"delivery-label-url/v1", hashlib.sha256).digest()


def _label_signature(key: bytes, order_id: str, envoy_code: str, exp: int) -> str:
    msg = f"{order_id}\n{envoy_code}\n{int(exp)}".encode("utf-8")
    return hmac.new(key, msg, hashlib.sha256).hexdigest()


def sign_delivery_label_url(order_id: str, envoy_code: Optional[str], now: Optional[int] = None) -> Optional[str]:
    key = _label_signing_key()
    if key is None:
        return None
    exp = int(now if now is not None else _time_mod.time()) + LABEL_URL_TTL_SECONDS
    env = (envoy_code or "").strip()
    sig = _label_signature(key, str(order_id), env, exp)
    qs = {"exp": str(exp), "sig": sig}
    if env:
        qs["envoy_code"] = env
    from urllib.parse import urlencode as _urlencode
    return f"/api/delivery-label/{quote(str(order_id), safe='')}?{_urlencode(qs)}"


def _label_signature_valid(order_id: str, envoy_code: Optional[str], exp: Optional[str], sig: Optional[str]) -> bool:
    if not exp or not sig:
        return False
    key = _label_signing_key()
    if key is None:
        return False
    try:
        exp_i = int(exp)
    except (TypeError, ValueError):
        return False
    now = int(_time_mod.time())
    # Expired, or claiming a lifetime longer than we ever issue.
    if exp_i < now or exp_i > now + LABEL_URL_TTL_SECONDS + 5:
        return False
    expect = _label_signature(key, str(order_id), (envoy_code or "").strip(), exp_i)
    return hmac.compare_digest(expect, str(sig))


def _pc_credentials_valid(pc_id: Optional[str], secret: Optional[str]) -> bool:
    try:
        _require_pc(pc_id or "", secret or "")
        return True
    except HTTPException:
        return False


def _log_value(v: Optional[str], limit: int = 120) -> str:
    s = (v or "-").strip() or "-"
    return re.sub(r"\s+", "_", s)[:limit]


def _print_route_gate(request: Request, route: str, *, user: Any, pc_id: Optional[str], pc_secret: Optional[str], signed_ok: bool = False) -> str:
    """Decide how a print-route request is authenticated; returns user|pc|signed|none.

    Raises 401 for "none" only while PRINT_ROUTES_ENFORCE is on. Logs route,
    client IP and user agent, never the query (it holds order numbers).
    """
    if user is not None:
        via = "user"
    elif pc_id and pc_secret and _pc_credentials_valid(pc_id, pc_secret):
        via = "pc"
    elif signed_ok:
        via = "signed"
    else:
        via = "none"
    ip = request.client.host if request.client else "-"
    ua = request.headers.get("user-agent")
    if via == "none":
        _print_route_log(
            f"print_route_unauthenticated route={route} ip={_log_value(ip, 64)} "
            f"ua={_log_value(ua)} enforce={1 if PRINT_ROUTES_ENFORCE else 0}"
        )
        if PRINT_ROUTES_ENFORCE:
            raise HTTPException(status_code=401, detail="unauthorized")
    else:
        _print_route_log(f"print_route_authenticated route={route} via={via} ip={_log_value(ip, 64)} ua={_log_value(ua)}")
    return via

# ---------- Best-effort tagging to trigger webhook ----------
async def _find_order_gid_by_number(number: str, store: Optional[str]) -> Optional[str]:
    try:
        q = """
        query One($first: Int!, $query: String) {
          orders(first: $first, query: $query, sortKey: UPDATED_AT, reverse: true) {
            edges { node { id name } }
          }
        }
        """
        variables = {"first": 1, "query": f"name:{str(number).lstrip('#')}"}
        data = await shopify_graphql(q, variables, store=store)
        edges = (data.get("orders") or {}).get("edges") or []
        if not edges:
            return None
        node = edges[0].get("node") or {}
        return node.get("id")
    except Exception:
        return None

async def _tag_orders_before_print(numbers: List[str], store: Optional[str]):
    if not numbers:
        return
    # De-duplicate. Tagging runs in the background so every requested order
    # receives the print marker without delaying submission to the queue.
    try:
        unique: List[str] = []
        seen = set()
        for n in numbers:
            k = str(n).lstrip('#')
            if k and k not in seen:
                seen.add(k)
                unique.append(k)
    except Exception:
        unique = [str(n).lstrip('#') for n in numbers if str(n).strip()]

    mutation = """
    mutation AddTag($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
    }
    """
    for num in unique:
        try:
            gid = await _find_order_gid_by_number(num, store)
            if not gid:
                continue
            # Ignore errors; webhook firing is best-effort
            try:
                await shopify_graphql(mutation, {"id": gid, "tags": ["cod print"]}, store=store)
            except Exception:
                continue
        except Exception:
            continue

@app.post("/enqueue")
async def enqueue(job: EnqueueBody, x_api_key: Optional[str] = Header(default=None)):
    _require_api_key(x_api_key)
    if job.pc_id not in PCS:
        raise HTTPException(status_code=404, detail="unknown pc_id")
    import time as _t, uuid as _uuid
    jid = _print_job_id(job.pc_id, job.request_id)
    payload = {
        "job_id": jid,
        "ts": int(_t.time()),
        "orders": _print_order_numbers(job.orders or []),
        "copies": max(1, job.copies),
        "pdf_url": job.pdf_url or None,
        "store": (job.store or None),
    }
    dk = _dedup_key_for_orders(payload["orders"], job.store) if payload["orders"] else ""
    result = await _enqueue_job(job.pc_id, payload, dk)
    if not result.get("dedup"):
        try:
            if payload.get("orders"):
                asyncio.create_task(_tag_orders_before_print(payload["orders"], payload.get("store")))
        except Exception:
            pass
    return result

@app.post("/api/enqueue-orders")
async def enqueue_orders(
    job: EnqueueBody,
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
):
    if not _has_relay_access(x_api_key, authorization):
        raise HTTPException(status_code=401, detail="unauthorized")
    if job.pc_id not in PCS:
        raise HTTPException(status_code=404, detail="unknown pc_id")
    import time as _t, uuid as _uuid
    jid = _print_job_id(job.pc_id, job.request_id)
    payload = {
        "job_id": jid,
        "ts": int(_t.time()),
        "orders": _print_order_numbers(job.orders or []),
        "copies": max(1, job.copies),
        "pdf_url": job.pdf_url or None,
        "store": (job.store or None),
    }
    dk = _dedup_key_for_orders(payload["orders"], job.store) if payload["orders"] else ""
    result = await _enqueue_job(job.pc_id, payload, dk)
    if not result.get("dedup"):
        try:
            if payload.get("orders"):
                asyncio.create_task(_tag_orders_before_print(payload["orders"], payload.get("store")))
        except Exception:
            pass
    return result

@app.get("/pull")
async def pull(
    pc_id: str,
    max_items: int = 5,
    wait: int = 0,
    x_pc_secret: Optional[str] = Header(default=None, alias="X-PC-Secret"),
    secret: Optional[str] = Query(default=None, include_in_schema=False),
):
    # Prefer a header so credentials never appear in Cloud Run request URLs.
    # Retain the hidden query parameter temporarily for older installed agents.
    _require_pc(pc_id, x_pc_secret or secret or "")
    # A standby deployment must still refuse consumption. Active deployments
    # use conditional UPDATE claims so only one agent can receive each job.
    if not WORKER_LOOPS:
        raise HTTPException(
            status_code=503,
            detail="print relay disabled on this deployment (WORKER_LOOPS=0)",
        )
    import time as _t
    max_items = min(max(max_items, 1), 50)
    wait = min(max(wait, 0), 25)
    deadline = _t.time() + wait

    while True:
        out: List[dict] = []
        if SessionLocal is not None and PrintJob is not None:
            try:
                now = _t.time()
                async with SessionLocal() as session:
                    from sqlalchemy import update, and_
                    cutoff = int(now) - _INFLIGHT_TIMEOUT_SEC
                    await session.execute(
                        update(PrintJob)
                        .where(
                            and_(
                                PrintJob.pc_id == pc_id,
                                PrintJob.status == "inflight",
                                PrintJob.leased_at != None,
                                PrintJob.leased_at < cutoff,
                            )
                        )
                        .values(status=case((PrintJob.attempts < _MAX_ATTEMPTS, "pending"), else_="failed"), leased_at=None)
                    )
                    await session.commit()
                    rows = (
                        await session.execute(
                            select(PrintJob.id)
                            .where(PrintJob.pc_id == pc_id, PrintJob.status == "pending", PrintJob.attempts < _MAX_ATTEMPTS)
                            .order_by(PrintJob.created_at.asc())
                            .limit(max_items)
                        )
                    )
                    for job_pk in rows.scalars().all():
                        claimed = (await session.execute(
                            update(PrintJob).where(PrintJob.id == job_pk, PrintJob.status == "pending")
                            .values(status="inflight", leased_at=int(now), attempts=PrintJob.attempts + 1)
                            .returning(PrintJob.payload, PrintJob.attempts)
                        )).first()
                        if claimed is not None:
                            out.append({**claimed.payload, "lease_attempt": claimed.attempts})
                    await session.commit()
            except Exception as e:
                logger.exception("[PRINT_RELAY] DB pull failed")
                raise HTTPException(status_code=503, detail="Print queue unavailable") from e

        if not out and (SessionLocal is None or PrintJob is None):
            async with _JOB_LOCK:
                store = JOB_STORE.get(pc_id, {})
                now = _t.time()
                for _jid, _job in store.items():
                    if _job["status"] == "inflight" and now - (_job.get("leased_at") or 0) > _INFLIGHT_TIMEOUT_SEC:
                        _job["status"] = "pending" if _job.get("attempts", 0) < _MAX_ATTEMPTS else "failed"
                        _job["leased_at"] = None
                pending = [(jid, j) for jid, j in store.items() if j["status"] == "pending"]
                pending.sort(key=lambda x: x[1]["payload"].get("ts", 0))
                for jid, j in pending[:max_items]:
                    j["status"] = "inflight"
                    j["leased_at"] = now
                    j["attempts"] = j.get("attempts", 0) + 1
                    out.append({**j["payload"], "lease_attempt": j["attempts"]})

        if out:
            return {"ok": True, "jobs": out}
        if _t.time() >= deadline:
            return {"ok": True, "jobs": []}
        await asyncio.sleep(0.5)

@app.post("/ack")
async def ack(b: AckBody):
    _require_pc(b.pc_id, b.secret)
    if SessionLocal is not None and PrintJob is not None:
        try:
            async with SessionLocal() as session:
                from sqlalchemy import update
                acknowledged = await session.scalar(
                    update(PrintJob).where(
                        PrintJob.pc_id == b.pc_id,
                        PrintJob.job_id == b.job_id,
                        *([PrintJob.attempts == b.lease_attempt] if b.lease_attempt is not None else []),
                    ).values(status="completed", leased_at=None).returning(PrintJob.job_id)
                )
                await session.commit()
                if b.lease_attempt is not None and acknowledged is None:
                    raise HTTPException(status_code=409, detail="Print lease is no longer owned by this attempt")
            return {"ok": True}
        except HTTPException:
            raise
        except Exception as e:
            logger.exception("[PRINT_RELAY] DB ack failed")
            raise HTTPException(status_code=503, detail="Print acknowledgement unavailable") from e
    async with _JOB_LOCK:
        store = JOB_STORE.get(b.pc_id, {})
        job = store.get(b.job_id)
        if job and (b.lease_attempt is None or job["attempts"] == b.lease_attempt):
            job.update(status="completed", leased_at=None)
        elif b.lease_attempt is not None:
            raise HTTPException(status_code=409, detail="Print lease is no longer owned by this attempt")
    return {"ok": True}

@app.post("/nack")
async def nack(b: AckBody):
    """Retry pre-print failures; hold ambiguous spool submissions for review."""
    _require_pc(b.pc_id, b.secret)
    if SessionLocal is not None and PrintJob is not None:
        try:
            async with SessionLocal() as session:
                from sqlalchemy import update
                status = case((PrintJob.attempts < _MAX_ATTEMPTS, "pending"), else_="failed") if b.retry else "failed"
                row = (await session.execute(
                    update(PrintJob).where(
                        PrintJob.pc_id == b.pc_id,
                        PrintJob.job_id == b.job_id,
                        PrintJob.status == "inflight",
                        *([PrintJob.attempts == b.lease_attempt] if b.lease_attempt is not None else []),
                    ).values(status=status, leased_at=None).returning(PrintJob.status, PrintJob.attempts)
                )).first()
                if not row:
                    current_status = await session.scalar(select(PrintJob.status).where(
                        PrintJob.pc_id == b.pc_id, PrintJob.job_id == b.job_id,
                    ))
                    await session.commit()
                    return {"ok": True, "status": current_status or "not_found"}
                await session.commit()
            if row.status == "failed":
                return {"ok": True, "status": "failed", "reason": "max_attempts" if b.retry else "manual_review"}
            return {"ok": True, "status": "requeued"}
        except Exception as e:
            logger.exception("[PRINT_RELAY] DB nack failed")
            raise HTTPException(status_code=503, detail="Print retry queue unavailable") from e
    async with _JOB_LOCK:
        store = JOB_STORE.get(b.pc_id, {})
        job = store.get(b.job_id)
        if not job:
            return {"ok": True, "status": "not_found"}
        if b.lease_attempt is not None and job["attempts"] != b.lease_attempt:
            return {"ok": True, "status": "stale_lease"}
        if job["status"] != "inflight":
            return {"ok": True, "status": job["status"]}
        if not b.retry:
            job.update(status="failed", leased_at=None)
            return {"ok": True, "status": "failed", "reason": "manual_review"}
        if job.get("attempts", 0) >= _MAX_ATTEMPTS:
            job.update(status="failed", leased_at=None)
            return {"ok": True, "status": "failed", "reason": "max_attempts"}
        job["status"] = "pending"
        job["leased_at"] = None
    return {"ok": True, "status": "requeued"}

@app.post("/renew")
async def renew(b: AckBody):
    """Keep a long-running batch leased while its agent renders and spools."""
    _require_pc(b.pc_id, b.secret)
    import time
    if SessionLocal is not None and PrintJob is not None:
        try:
            from sqlalchemy import update
            async with SessionLocal() as session:
                jid = await session.scalar(update(PrintJob).where(
                    PrintJob.pc_id == b.pc_id, PrintJob.job_id == b.job_id,
                    PrintJob.status == "inflight",
                    *([PrintJob.attempts == b.lease_attempt] if b.lease_attempt is not None else []),
                ).values(leased_at=int(time.time())).returning(PrintJob.job_id))
                await session.commit()
        except Exception as e:
            logger.exception("[PRINT_RELAY] DB renewal failed")
            raise HTTPException(status_code=503, detail="Print lease renewal unavailable") from e
        return {"ok": True, "renewed": jid is not None}
    async with _JOB_LOCK:
        job = JOB_STORE.get(b.pc_id, {}).get(b.job_id)
        if not job or job["status"] != "inflight" or (b.lease_attempt is not None and job["attempts"] != b.lease_attempt):
            return {"ok": True, "renewed": False}
        job["leased_at"] = time.time()
        return {"ok": True, "renewed": True}

async def _require_label_ready(
    delivery_order_id: str, envoy_code: Optional[str], *,
    order_number: Optional[str] = None, company: Optional[str] = None,
) -> dict:
    """Refuse a label until its order has landed in its envoy company.

    Checked on the server because both ways a label leaves this app (the
    print queue and the signed browser link) are reachable without the
    Order Lookup buttons that gate them.
    """
    from .delivery_sync import check_label_readiness

    ready = await check_label_readiness(
        delivery_url=DELVERY_BACKEND_URL,
        admin_token=DELVERY_ADMIN_TOKEN,
        delivery_order_id=delivery_order_id,
        envoy_code=envoy_code,
        order_number=order_number,
        expected_company=company,
        client_factory=_shared_delivery_http_client,
    )
    if not ready.get("ok"):
        _print_route_log(
            f"label_refused order={delivery_order_id} reason={ready.get('reason')} status={ready.get('status')}"
        )
        raise HTTPException(status_code=int(ready.get("status") or 409), detail=ready.get("message") or "Label is not ready")
    return ready


@app.post("/api/enqueue-label")
async def enqueue_label(
    body: EnqueueLabelBody,
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
):
    if not _has_relay_access(x_api_key, authorization):
        raise HTTPException(status_code=401, detail="unauthorized")
    dlv_id = str(body.delivery_order_id).strip()
    ready = await _require_label_ready(
        dlv_id, body.envoy_code, order_number=body.order_number, company=body.company,
    )
    store = (body.store or "").strip() or None
    payload = {
        "job_id": _print_job_id(DEFAULT_PC_ID, body.request_id),
        "ts": int(_time_mod.time()),
        "type": "label",
        "delivery_order_id": dlv_id,
        "store": store,
        "envoy_code": ready.get("envoyCode") or (body.envoy_code or "").strip() or None,
    }
    dk = _dedup_key_for_label(dlv_id, store)
    return await _enqueue_job(DEFAULT_PC_ID, payload, dk)


@app.get("/api/print-job-statuses")
async def print_job_statuses(
    job_ids: List[str] = Query(..., min_length=1, max_length=50),
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
):
    if not _has_relay_access(x_api_key, authorization):
        raise HTTPException(status_code=401, detail="unauthorized")
    if any(not job_id or len(job_id) > 64 for job_id in job_ids):
        raise HTTPException(status_code=422, detail="Invalid print job ID")

    def statuses(rows: dict) -> dict:
        result = {}
        for job_id in job_ids:
            row = rows.get(job_id)
            if row and row["status"] == "alias":
                row = rows.get((row["payload"] or {}).get("duplicate_of"))
            result[job_id] = _public_job_status(row["status"]) if row else "not_found"
        return {"statuses": result}

    if SessionLocal is not None and PrintJob is not None:
        async def load(session, ids):
            found = await session.execute(
                select(PrintJob.job_id, PrintJob.status, PrintJob.payload).where(
                    PrintJob.pc_id == DEFAULT_PC_ID, PrintJob.job_id.in_(ids),
                )
            )
            return {row.job_id: row._mapping for row in found}

        try:
            async with SessionLocal() as session:
                rows = await load(session, job_ids)
                aliases = {
                    (row["payload"] or {}).get("duplicate_of")
                    for row in rows.values() if row["status"] == "alias"
                }
                missing = aliases.difference(rows, {None})
                if missing:
                    rows.update(await load(session, missing))
                return statuses(rows)
        except Exception as exc:
            logger.exception("[PRINT_RELAY] DB print-job-statuses failed")
            raise HTTPException(status_code=503, detail="Print status unavailable") from exc

    async with _JOB_LOCK:
        return statuses(JOB_STORE.get(DEFAULT_PC_ID, {}))


def _public_job_status(status: Optional[str]) -> str:
    # Browsers poll this every 2s until they see "done". Acked jobs are kept as
    # "completed" (a missing row also means it finished), so report both as done
    # or every printed label is polled for as long as the tab stays open.
    if not status or status == "completed":
        return "done"
    return status


@app.get("/api/print-job-status")
async def print_job_status(
    job_id: str,
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
):
    if not _has_relay_access(x_api_key, authorization):
        raise HTTPException(status_code=401, detail="unauthorized")

    if SessionLocal is not None and PrintJob is not None:
        try:
            async with SessionLocal() as session:
                row = await session.scalar(
                    select(PrintJob).where(
                        PrintJob.pc_id == DEFAULT_PC_ID,
                        PrintJob.job_id == job_id,
                    )
                )
                if row is not None and row.status == "alias":
                    row = await session.scalar(
                        select(PrintJob).where(
                            PrintJob.pc_id == DEFAULT_PC_ID,
                            PrintJob.job_id == (row.payload or {}).get("duplicate_of"),
                        )
                    )
                queued = int((await session.scalar(
                    select(func.count()).select_from(PrintJob).where(
                        PrintJob.pc_id == DEFAULT_PC_ID,
                        PrintJob.status.in_(["pending", "inflight"]),
                    )
                )) or 0)
                return {
                    "ok": True,
                    "job_id": job_id,
                    "status": _public_job_status(row.status if row else None),
                    "queued": queued,
                }
        except Exception as e:
            print(f"[PRINT_RELAY] DB print-job-status failed: {e}")

    async with _JOB_LOCK:
        store = JOB_STORE.get(DEFAULT_PC_ID, {})
        job = store.get(job_id)
        if job and job.get("status") == "alias":
            job = store.get((job.get("payload") or {}).get("duplicate_of"))
        queued = len([1 for item in store.values() if item.get("status") in ("pending", "inflight")])
        return {
            "ok": True,
            "job_id": job_id,
            "status": _public_job_status(job.get("status") if job else None),
            "queued": queued,
        }

# ---------- Shopify Webhook (orders/create) for Auto-Tagging by zone ----------
def _normalize_spaces(text: Optional[str]) -> str:
    try:
        import re as _re
        return _re.sub(r"\s+", " ", (text or "").strip())
    except Exception:
        return (text or "").strip()

def _parse_tags_from_webhook(val: Any) -> List[str]:
    try:
        if isinstance(val, list):
            return [str(x).strip() for x in val if str(x).strip()]
        if isinstance(val, str):
            # Shopify webhooks often send tags as comma-separated string
            parts = [p.strip() for p in val.split(",")]
            return [p for p in parts if p]
    except Exception:
        pass
    return []

def _log_order_tagger(payload: Dict[str, Any]) -> None:
    try:
        print(json.dumps({"component": "order_tagger", **payload}, ensure_ascii=False))
    except Exception:
        try:
            print({"component": "order_tagger", **payload})
        except Exception:
            pass

@app.post("/api/shopify/webhooks/orders/create")
async def orders_create_webhook(
    request: Request,
    x_shopify_hmac_sha256: Optional[str] = Header(default=None),
    x_shopify_shop_domain: Optional[str] = Header(default=None),
):
    # Verify HMAC
    raw = await request.body()
    secret = _secret_for_shop(x_shopify_shop_domain or "")
    if not _verify_shopify_hmac(raw, x_shopify_hmac_sha256 or "", secret):
        raise HTTPException(status_code=401, detail="bad hmac")

    data = await request.json()
    store_key = _store_key_for_shop_domain(x_shopify_shop_domain or "") or None

    # Extract shipping address
    shipping = data.get("shipping_address") or {}
    addr1 = _normalize_spaces(shipping.get("address1") or "")
    addr2 = _normalize_spaces(shipping.get("address2") or "")
    city_in = _normalize_spaces(shipping.get("city") or "")
    province = _normalize_spaces((shipping.get("province") or shipping.get("province_code") or ""))
    zip_code = _normalize_spaces((shipping.get("zip") or shipping.get("postal_code") or ""))

    # Build and geocode (with fallback to city-only). Prefer Shopify-provided coords from the
    # "View map" link so we avoid calling Google Maps Geocoding when lat/lng are already present.
    aliases = _load_address_aliases()
    bounds = _parse_bounds()
    geo = None

    lat_from_shopify = shipping.get("latitude")
    lng_from_shopify = shipping.get("longitude")
    try:
        if lat_from_shopify is not None and lng_from_shopify is not None:
            lat_val = float(lat_from_shopify)
            lng_val = float(lng_from_shopify)
            geo = {
                "ok": True,
                "address_string": ", ".join([p for p in [addr1, addr2, city_in, province, zip_code] if p]),
                "lat": lat_val,
                "lng": lng_val,
                "corrected_city": city_in or None,
                "raw": {"source": "shopify_shipping_coordinates"},
                "reason": None,
            }
    except Exception:
        geo = None

    if geo is None:
        geo = await geocode_order_address(addr1, addr2, city_in, province, zip_code, api_key=None, region="ma", alias_map=aliases, bounds=bounds, country="Morocco")

    order_id_num = data.get("id")
    order_name = (data.get("name") or "").strip()
    tags_from_payload = _parse_tags_from_webhook(data.get("tags"))
    corrected_city = geo.get("corrected_city")
    lat = geo.get("lat")
    lng = geo.get("lng")

    matched_tag = None
    status = "skipped"
    reason = None

    if geo.get("ok") and lat is not None and lng is not None:
        try:
            # Select per-store zones file if provided
            zones_path = None
            if (store_key or "") == "irranova" and ZONES_FILE_IRRANOVA:
                zones_path = ZONES_FILE_IRRANOVA
            elif (store_key or "") == "irrakids" and ZONES_FILE_IRRAKIDS:
                zones_path = ZONES_FILE_IRRAKIDS
            zones = load_zones(zones_path)
            match = find_zone_match(float(lng), float(lat), zones)
            if match and isinstance(match, dict):
                matched_tag = (match.get("tag") or match.get("properties", {}).get("tag") or "").strip() or None
        except Exception:
            matched_tag = None

        if matched_tag:
            # Idempotency: skip if tag already present
            already_has = any((t or "").strip().lower() == matched_tag.lower() for t in (tags_from_payload or []))
            if already_has:
                status = "skipped"
                reason = "already_tagged"
            elif _is_auto_tagging_enabled_for_store(store_key) and order_id_num:
                # GraphQL tagsAdd
                mutation = """
                mutation AddTag($id: ID!, $tags: [String!]!) {
                  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
                }
                """
                try:
                    gid = f"gid://shopify/Order/{int(order_id_num)}"
                except Exception:
                    gid = None
                if gid:
                    try:
                        resp = await shopify_graphql(mutation, {"id": gid, "tags": [matched_tag]}, store=store_key)
                        # Check userErrors for true success
                        ue = (((resp or {}).get("tagsAdd") or {}).get("userErrors")) or []
                        if ue:
                            status = "skipped"
                            reason = "shopify_user_errors"
                            try:
                                _log_order_tagger({"order_id": order_id_num, "store": store_key, "action": "tagsAdd", "userErrors": ue})
                            except Exception:
                                pass
                        else:
                            status = "tagged"
                            reason = None
                    except Exception as e:
                        status = "skipped"
                        reason = "shopify_tags_add_failed"
                else:
                    status = "skipped"
                    reason = "no_gid"
            else:
                # Feature disabled, log would-be tag
                status = "skipped"
                enabled = _is_auto_tagging_enabled_for_store(store_key)
                reason = "feature_disabled" if not enabled else "no_order_id"
        else:
            status = "skipped"
            reason = "no_zone"
    else:
        status = "skipped"
        reason = "geocode_failed"

    # Structured log
    _log_order_tagger({
        "order_id": order_id_num,
        "order_name": order_name,
        "address_string": geo.get("address_string"),
        "lat": lat,
        "lng": lng,
        "corrected_city": corrected_city,
        "matched_tag": matched_tag,
        "status": status,
        "reason": reason,
        "shop": x_shopify_shop_domain,
        "enabled": bool(_is_auto_tagging_enabled_for_store(store_key)),
        "store": store_key,
    })

    # Do not block order processing
    return {"ok": True}

# ---------- Order Tagger status endpoint ----------
@app.get("/api/order-tagger/status")
async def order_tagger_status(
    store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
    _user: User = Depends(get_current_user),  # type: ignore
):
    try:
        sk = (store or "").strip().lower() or None
        zones_path = None
        if sk == "irranova" and ZONES_FILE_IRRANOVA:
            zones_path = ZONES_FILE_IRRANOVA
        elif sk == "irrakids" and ZONES_FILE_IRRAKIDS:
            zones_path = ZONES_FILE_IRRANOVA if False else ZONES_FILE_IRRAKIDS  # explicit
        zones = load_zones(zones_path)
        feats = (zones.get("features") or [])
        summary = [{
            "name": ((f.get("properties") or {}).get("name")),
            "tag": ((f.get("properties") or {}).get("tag")),
            "geometryType": (f.get("geometry") or {}).get("type"),
        } for f in feats]
    except Exception:
        summary = []
    return {
        "ok": True,
        "enabled": bool(_is_auto_tagging_enabled_for_store(sk)),
        "store": (sk or "default"),
        "zones": summary,
    }

# ---------- WebSocket Manager ----------
class ConnectionManager:
    def __init__(self):
        self.active: List[WebSocket] = []
    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active.append(websocket)
    def disconnect(self, websocket: WebSocket):
        if websocket in self.active:
            self.active.remove(websocket)
    async def broadcast(self, message: Dict[str, Any]):
        for ws in list(self.active):
            try:
                await ws.send_text(json.dumps(message))
            except Exception:
                self.disconnect(ws)

manager = ConnectionManager()

@app.websocket("/ws")
async def ws_updates(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            # Keep-alive; we don't require messages from the client
            await websocket.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(websocket)

# ---------- Shopify GraphQL helper ----------
_SHOPIFY_HTTP_CLIENT: Optional[httpx.AsyncClient] = None
_SHOPIFY_HTTP_CLIENT_LOCK = asyncio.Lock()
_COLLECTION_SHOPIFY_SETTINGS: ContextVar[Optional[Tuple[str, Tuple[str, str, str]]]] = ContextVar(
    "collection_shopify_settings", default=None
)


async def _get_shopify_http_client() -> httpx.AsyncClient:
    """Reuse TLS connections across Shopify calls handled by this instance."""
    global _SHOPIFY_HTTP_CLIENT
    client = _SHOPIFY_HTTP_CLIENT
    if client is not None and not client.is_closed:
        return client
    async with _SHOPIFY_HTTP_CLIENT_LOCK:
        client = _SHOPIFY_HTTP_CLIENT
        if client is None or client.is_closed:
            _SHOPIFY_HTTP_CLIENT = httpx.AsyncClient(
                timeout=30,
                limits=httpx.Limits(max_connections=100, max_keepalive_connections=30),
            )
        return _SHOPIFY_HTTP_CLIENT


@asynccontextmanager
async def _shared_shopify_http_client():
    # Keep the existing call-site structure while deliberately leaving the shared
    # client open until instance shutdown.
    yield await _get_shopify_http_client()


@app.on_event("shutdown")
async def _close_shopify_http_client():
    global _SHOPIFY_HTTP_CLIENT
    # Stop shared background work before closing the pool it uses.
    from .lookup_aux_routes import close_lookup_tasks
    await close_lookup_tasks()
    client, _SHOPIFY_HTTP_CLIENT = _SHOPIFY_HTTP_CLIENT, None
    if client is not None and not client.is_closed:
        await client.aclose()


# ---------- Delivery app HTTP client ----------
# The label flow makes ~10 sequential calls to the Delivery app per fulfilled
# order. A fresh AsyncClient per call paid a full TCP + TLS handshake every
# time; one keep-alive pool pays it once per instance.
_DELIVERY_HTTP_CLIENT: Optional[httpx.AsyncClient] = None
_DELIVERY_HTTP_CLIENT_LOCK = asyncio.Lock()


async def _get_delivery_http_client() -> httpx.AsyncClient:
    global _DELIVERY_HTTP_CLIENT
    client = _DELIVERY_HTTP_CLIENT
    if client is not None and not client.is_closed:
        return client
    async with _DELIVERY_HTTP_CLIENT_LOCK:
        client = _DELIVERY_HTTP_CLIENT
        if client is None or client.is_closed:
            _DELIVERY_HTTP_CLIENT = httpx.AsyncClient(
                timeout=30.0,
                limits=httpx.Limits(max_connections=50, max_keepalive_connections=20, keepalive_expiry=60.0),
            )
        return _DELIVERY_HTTP_CLIENT


@asynccontextmanager
async def _shared_delivery_http_client(**_ignored):
    # Same shape as `httpx.AsyncClient(...)` in an `async with`, without
    # closing the shared pool on exit.
    yield await _get_delivery_http_client()


@app.on_event("shutdown")
async def _close_delivery_http_client():
    global _DELIVERY_HTTP_CLIENT
    client, _DELIVERY_HTTP_CLIENT = _DELIVERY_HTTP_CLIENT, None
    if client is not None and not client.is_closed:
        await client.aclose()


def _shopify_graphql_url(
    domain: str,
    password: str,
    api_key: str,
    api_version: Optional[str] = None,
) -> str:
    # Always use header token auth; do not embed credentials in URL
    version = (api_version or SHOPIFY_API_VERSION).strip()
    return f"https://{domain}/admin/api/{version}/graphql.json"


def _shopify_graphql_retry_delay(data: Dict[str, Any], attempt: int, base_delay: float = 0.75) -> float:
    """Use Shopify's cost metadata when available, with bounded backoff."""
    exponential = base_delay * (2 ** attempt)
    cost = ((data.get("extensions") or {}).get("cost") or {}) if isinstance(data, dict) else {}
    throttle = cost.get("throttleStatus") or {}
    try:
        requested = float(cost.get("requestedQueryCost") or cost.get("actualQueryCost") or 0)
        available = float(throttle.get("currentlyAvailable") or 0)
        restore_rate = float(throttle.get("restoreRate") or 0)
        cost_wait = max(0.0, requested - available) / restore_rate if restore_rate > 0 else 0.0
    except (TypeError, ValueError, ZeroDivisionError):
        cost_wait = 0.0
    return min(15.0, max(exponential, cost_wait + 0.25) + random.uniform(0, 0.2))

async def shopify_graphql(
    query: str,
    variables: Dict[str, Any] | None,
    *,
    store: Optional[str],
    api_version: Optional[str] = None,
    retry_transient: bool = True,
    retry_safe: bool = True,
) -> Dict[str, Any]:
    """Run an Admin GraphQL call. Throttling is always retried (Shopify ran
    nothing). Pass retry_transient=False for a mutation that must not run twice,
    such as orderCreate: a timeout or 5xx can arrive after Shopify already
    applied it, so resending would duplicate it. Pass retry_safe=False to
    disable all automatic retries for a durable confirmation-create intent."""
    collection_settings = _COLLECTION_SHOPIFY_SETTINGS.get()
    if collection_settings and store == collection_settings[0]:
        domain, access_token, api_key = collection_settings[1]
    else:
        domain, access_token, api_key = await resolve_store_settings_effective(store)
    if not domain or not access_token:
        raise HTTPException(status_code=400, detail="Shopify credentials not configured for selected store")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    # Always use token/password header (custom/private app password)
    headers["X-Shopify-Access-Token"] = access_token

    max_retries = 7 if retry_safe else 1
    base_delay = 0.75
    last_exc: Optional[Exception] = None
    url = _shopify_graphql_url(domain, access_token, api_key, api_version)
    async with _shared_shopify_http_client() as client:
        for attempt in range(max_retries):
            try:
                r = await client.post(url, headers=headers, json={"query": query, "variables": variables or {}})
                if not retry_safe and r.status_code in (401, 403):
                    raise HTTPException(status_code=r.status_code, detail="Shopify rejected this request's credentials or access")
                # Handle HTTP throttling
                if r.status_code in (429, 430, 503):
                    if not retry_safe and r.status_code == 503:
                        # A server failure can follow a committed mutation.
                        raise HTTPException(status_code=502, detail="Shopify returned an uncertain server failure")
                    # Respect Retry-After when present
                    ra = r.headers.get("Retry-After")
                    if attempt < max_retries - 1:
                        try:
                            wait = float(ra) if ra else (base_delay * (2 ** attempt) + random.uniform(0, 0.15))
                        except Exception:
                            wait = base_delay * (2 ** attempt) + random.uniform(0, 0.15)
                        await asyncio.sleep(wait)
                        continue
                    else:
                        raise HTTPException(status_code=429, detail="Shopify API is throttling requests. Please try again shortly.")

                r.raise_for_status()
                data = r.json()
                # GraphQL-level errors
                if "errors" in data:
                    errs = data.get("errors") or []
                    # If throttled at GraphQL layer, backoff and retry
                    is_throttled = any(((e.get("extensions") or {}).get("code") or "").upper() == "THROTTLED" for e in errs)
                    if is_throttled:
                        if attempt < max_retries - 1:
                            await asyncio.sleep(_shopify_graphql_retry_delay(data, attempt, base_delay))
                            continue
                        raise HTTPException(
                            status_code=429,
                            detail="Shopify is busy. Inventory Helper waited and retried; please try again in a moment.",
                        )
                    # Non-throttling errors → surface as 502
                    detail = f"Shopify GraphQL errors: {errs}"
                    raise HTTPException(status_code=502, detail=detail)
                return data["data"]
            except HTTPException as he:
                last_exc = he
                # Only retry HTTPException if throttling and attempts remain (handled above). Others break.
                break
            except Exception as e:
                last_exc = e
                # Retry transient network failures with backoff
                if retry_transient and attempt < max_retries - 1:
                    wait = base_delay * (2 ** attempt) + random.uniform(0, 0.15)
                    try:
                        await asyncio.sleep(wait)
                        continue
                    except Exception:
                        pass
                break

    # Final failure
    if isinstance(last_exc, HTTPException):
        raise last_exc
    raise HTTPException(status_code=502, detail=f"Shopify request failed: {last_exc}")


PENDING_PURCHASE_ORDER_TIMEOUT_SECONDS = 3.0


async def _enrich_orders_with_inventory(items: List["OrderDTO"], *, store: Optional[str], include_purchase_orders: bool = True) -> None:
    async def pending_purchase_orders():
        if not HAVE_AUTH_DB or not SessionLocal:
            return
        try:
            from .purchase_order_badges import enrich_orders_with_purchase_orders
            from .inventory_helper_routes import _TRANSFER_API_VERSION
            async with SessionLocal() as db:
                await asyncio.wait_for(
                    enrich_orders_with_purchase_orders(
                        items, store=normalize_store_label(store), db=db,
                        graphql=shopify_graphql, api_version=_TRANSFER_API_VERSION,
                    ),
                    timeout=PENDING_PURCHASE_ORDER_TIMEOUT_SECONDS,
                )
        except asyncio.TimeoutError:
            logger.warning("Pending purchase-order enrichment timed out; using cached membership")
        except Exception:
            logger.warning("Pending purchase-order enrichment failed", exc_info=True)

    if include_purchase_orders:
        await asyncio.gather(_enrich_orders_with_on_hand(items, store=store), pending_purchase_orders())
    else:
        await _enrich_orders_with_on_hand(items, store=store)


_INVENTORY_STOCK_FIELDS = """
    edges { node { quantities(names: ["on_hand", "committed"]) { name quantity } } }
    pageInfo { hasNextPage endCursor }
"""
_INVENTORY_STOCK_QUERY = """
query InvOnHand($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on InventoryItem {
      id
      inventoryLevels(first: 20) { STOCK_FIELDS }
    }
  }
}
""".replace("STOCK_FIELDS", _INVENTORY_STOCK_FIELDS)
_INVENTORY_STOCK_PAGE = """
query InventoryStockPage($id: ID!, $after: String!) {
  inventoryItem(id: $id) {
    inventoryLevels(first: 20, after: $after) { STOCK_FIELDS }
  }
}
""".replace("STOCK_FIELDS", _INVENTORY_STOCK_FIELDS)


async def _enrich_orders_with_on_hand(items: List["OrderDTO"], *, store: Optional[str]) -> None:
    """Read both physical and committed units from the same Shopify inventory levels."""
    by_inventory: Dict[str, list] = {}
    for order in items:
        for variant in order.variants:
            if (variant.status or "").lower() == "unfulfilled" and variant.inventory_item_id:
                by_inventory.setdefault(variant.inventory_item_id, []).append(variant)

    inventory_ids = list(by_inventory)
    for offset in range(0, len(inventory_ids), 25):
        batch = inventory_ids[offset:offset + 25]
        try:
            data = await shopify_graphql(_INVENTORY_STOCK_QUERY, {"ids": batch}, store=store)
        except HTTPException:
            # Stock access and throttling must never prevent the order from loading.
            return
        for node in data.get("nodes") or []:
            inventory_id = node.get("id") if node else None
            if inventory_id not in by_inventory:
                continue
            connection = node.get("inventoryLevels")
            quantities: Dict[str, int] = {}
            seen_cursors = set()
            while connection is not None:
                for edge in connection.get("edges") or []:
                    for item in (edge.get("node") or {}).get("quantities") or []:
                        name, value = item.get("name"), item.get("quantity")
                        if name in ("on_hand", "committed") and isinstance(value, int):
                            quantities[name] = quantities.get(name, 0) + value
                page_info = connection.get("pageInfo") or {}
                if not page_info.get("hasNextPage"):
                    for variant in by_inventory[inventory_id]:
                        variant.on_hand_quantity = quantities.get("on_hand")
                        variant.committed_quantity = quantities.get("committed")
                    break
                cursor = page_info.get("endCursor")
                if not cursor or cursor in seen_cursors:
                    break
                seen_cursors.add(cursor)
                try:
                    page = await shopify_graphql(
                        _INVENTORY_STOCK_PAGE, {"id": inventory_id, "after": cursor}, store=store
                    )
                except HTTPException:
                    break
                connection = (page.get("inventoryItem") or {}).get("inventoryLevels")


# ---------- Schemas ----------
class OrderVariant(BaseModel):
    id: Optional[str] = None
    product_id: Optional[str] = None
    product_title: Optional[str] = None
    image: Optional[str] = None
    barcode: Optional[str] = None
    sku: Optional[str] = None
    title: Optional[str] = None
    available_quantity: Optional[int] = None  # Shopify variant inventoryQuantity (AVAILABLE)
    on_hand_quantity: Optional[int] = None  # Sum of inventory levels quantities(name="on_hand") across locations
    committed_quantity: Optional[int] = None
    pending_purchase_order_quantity: Optional[int] = None
    inventory_item_id: Optional[str] = None  # Shopify InventoryItem GID (used to fetch on_hand in batch)
    qty: int
    original_qty: Optional[int] = None
    status: Optional[str] = None  # fulfilled | unfulfilled | removed | unknown
    unfulfilled_qty: Optional[int] = None
    unit_price: Optional[float] = None
    currency_code: Optional[str] = None
    color: Optional[str] = None
    size: Optional[str] = None
    pending_purchase_orders: List[Dict[str, Any]] = Field(default_factory=list)


class OrderDTO(BaseModel):
    id: str
    number: str
    customer: Optional[str] = None
    shipping_city: Optional[str] = None
    shipping_name: Optional[str] = None
    shipping_phone: Optional[str] = None
    shipping_address1: Optional[str] = None
    shipping_address2: Optional[str] = None
    shipping_zip: Optional[str] = None
    shipping_province: Optional[str] = None
    shipping_country: Optional[str] = None
    billing_name: Optional[str] = None
    billing_phone: Optional[str] = None
    billing_address1: Optional[str] = None
    billing_address2: Optional[str] = None
    billing_city: Optional[str] = None
    billing_zip: Optional[str] = None
    billing_province: Optional[str] = None
    billing_country: Optional[str] = None
    sales_channel: Optional[str] = None
    tags: List[str] = []
    note: Optional[str] = None
    variants: List[OrderVariant] = []
    total_price: float = 0.0
    considered_fulfilled: bool = False
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    fulfilled_at: Optional[str] = None
    # All fulfillment timestamps (createdAt) found on the order.
    # Used to match "Fulfilled on <date>" like Shopify Admin (any fulfillment in range, not only the latest).
    fulfillment_times: List[str] = []
    financial_status: Optional[str] = None
    fulfillment_status: Optional[str] = None
    return_status: Optional[str] = None
    cancelled_at: Optional[str] = None
    shipping_price: Optional[float] = None
    discount_total: Optional[float] = None
    currency_code: Optional[str] = None

# ---------- Helpers ----------
def build_query_string(
    base_query: str,
    status_filter: Optional[str],
    tag_filter: Optional[str],
    search: Optional[str],
    cod_date: Optional[str],
    cod_dates: Optional[str] = None,
    collect_prefix: Optional[str] = None,
    collect_exclude_tag: Optional[str] = None,
    verification_include_tag: Optional[str] = None,
    exclude_out: bool = False,
    product_id: Optional[str] = None,
    financial_status: Optional[str] = None,
) -> str:
    q = base_query.strip() if base_query else ""
    # New filter modes
    if status_filter == "collect":
        # open, unfulfilled and NOT tagged with pc
        q += " status:open fulfillment_status:unfulfilled"
        ex = (collect_exclude_tag or "pc").strip()
        if ex:
            q += f" -tag:{ex}"
    elif status_filter == "verification":
        # open, unfulfilled and tagged with pc
        q += " status:open fulfillment_status:unfulfilled"
        inc = (verification_include_tag or "pc").strip()
        if inc:
            q += f" tag:{inc}"
    elif status_filter == "urgent":
        # open, unfulfilled and tagged urgent
        q += " status:open fulfillment_status:unfulfilled tag:urgent"
    elif status_filter == "m3tla":
        # open, unfulfilled and tagged m3
        q += " status:open fulfillment_status:unfulfilled tag:m3"
    # Tag chip filter
    if tag_filter:
        q += f" tag:{tag_filter}"
    # Global OUT exclusion
    if exclude_out:
        q += " -tag:out"
    # Financial status narrowing (paid | pending)
    if financial_status:
        fs = (financial_status or "").strip().lower()
        if fs == "paid":
            q += " financial_status:paid"
        elif fs == "pending":
            # Shopify "pending payment" in Admin can correspond to multiple internal values,
            # commonly: pending, authorized, partially_paid. Include all so the UI matches Admin.
            q += " (financial_status:pending OR financial_status:authorized OR financial_status:partially_paid)"
        elif fs in ("paid_or_pending", "paid,pending", "paid|pending", "paid_pending"):
            q += " (financial_status:paid OR financial_status:pending OR financial_status:authorized OR financial_status:partially_paid)"
    # Optional COD date tag(s): expect dd/mm/yy
    # If multiple provided (comma-separated), build an OR group across tags with the chosen prefix
    prefix = (collect_prefix or "cod").strip()
    dates_list: List[str] = []
    if cod_dates:
        try:
            dates_list = [d.strip() for d in (cod_dates or "").split(",") if d and d.strip()]
        except Exception:
            dates_list = []
    if dates_list:
        parts = [f'tag:"{prefix} {d}"' for d in dates_list]
        if parts:
            q += " (" + " OR ".join(parts) + ")"
    else:
        # Single date fallback for backward compatibility
        if cod_date:
            tag_val = cod_date.strip()
            if tag_val:
                # quote because of space
                q += f' tag:"{prefix} {tag_val}"'
    # Search: try to search by order name if numeric, else client filters by SKU
    if search:
        s = search.strip().lstrip("#")
        if s.isdigit():
            q += f" name:{s}"
    # Filter by product id if provided (supports Shopify GID or numeric id)
    if product_id:
        pid = (product_id or "").strip()
        if pid:
            # Extract trailing digits if a GID is passed
            import re
            m = re.search(r"(\d+)$", pid)
            numeric = m.group(1) if m else None
            if numeric:
                q += f" line_item.product_id:{numeric}"
            else:
                # Fallback to substring match on raw value (less reliable)
                q += f" line_item.product_id:{pid}"
    return q.strip()

def normalize_sales_channel(node: Dict[str, Any]) -> Optional[str]:
    channel_info = (node.get("channelInformation") or {}) or {}
    channel_def = (channel_info.get("channelDefinition") or {}) or {}
    order_app = (node.get("app") or {}) or {}
    raw_source = str(node.get("sourceName") or "").strip()

    raw_map = {
        "web": "Online Store",
        "online_store": "Online Store",
        "pos": "Point of Sale",
        "shopify_draft_order": "Draft Orders",
        "draft_orders": "Draft Orders",
        "iphone": "Mobile App",
        "android": "Mobile App",
    }

    def _clean(value: Any) -> Optional[str]:
        text = str(value or "").strip()
        if not text:
            return None
        if text.isdigit():
            return None
        mapped = raw_map.get(text.lower())
        if mapped:
            return mapped
        return text

    for candidate in (
        order_app.get("name"),
        channel_def.get("subChannelName"),
        channel_def.get("channelName"),
        raw_source,
    ):
        cleaned = _clean(candidate)
        if cleaned:
            return cleaned
    return None

def map_order_node(node: Dict[str, Any]) -> OrderDTO:
    variants: List[OrderVariant] = []
    # Use all lineItems; Shopify 2025-01 removed unfulfilledLineItems on Order
    li_edges = node.get("lineItems", {}).get("edges", [])
    for edge in li_edges:
        li = edge["node"]
        img = None
        var = li.get("variant")
        available_qty: Optional[int] = None
        inv_item_id: Optional[str] = None
        try:
            if var is not None and (var.get("inventoryQuantity") is not None):
                available_qty = int(var.get("inventoryQuantity"))
        except Exception:
            available_qty = None
        try:
            inv_item_id = (((var or {}).get("inventoryItem") or {}).get("id") or None)
        except Exception:
            inv_item_id = None
        if var and var.get("image"):
            img = var["image"].get("url")
        if (not img) and var and ((var.get("product") or {}).get("featuredImage")):
            try:
                img = (var.get("product") or {}).get("featuredImage", {}).get("url")
            except Exception:
                img = img
        qty_raw = li.get("quantity", 0)
        current_qty_raw = li.get("currentQuantity")
        unfulfilled_qty_raw = li.get("unfulfilledQuantity")
        try:
            qty = int(qty_raw or 0)
        except Exception:
            qty = 0
        try:
            current_qty = None if current_qty_raw is None else int(current_qty_raw)
        except Exception:
            current_qty = None
        try:
            unfulfilled_qty = None if unfulfilled_qty_raw is None else int(unfulfilled_qty_raw)
        except Exception:
            unfulfilled_qty = None
        # Shopify `quantity` includes removed units; `currentQuantity` reflects the live post-edit quantity.
        effective_qty = current_qty if current_qty is not None else qty
        status_val = "unknown"
        try:
            if int(effective_qty) <= 0:
                status_val = "removed"
            else:
                if unfulfilled_qty is None:
                    status_val = "unfulfilled"
                else:
                    status_val = "fulfilled" if int(unfulfilled_qty) == 0 else "unfulfilled"
        except Exception:
            status_val = "unknown"
        unit_price_val: Optional[float] = None
        unit_price_ccy: Optional[str] = None
        try:
            up = ((li.get("originalUnitPriceSet") or {}).get("shopMoney") or {})
            if up.get("amount") is not None:
                unit_price_val = float(up.get("amount"))
            unit_price_ccy = up.get("currencyCode")
        except Exception:
            unit_price_val = None
            unit_price_ccy = None

        color_val: Optional[str] = None
        size_val: Optional[str] = None
        try:
            opts = (var or {}).get("selectedOptions") or []
            for opt in opts:
                n = str((opt or {}).get("name") or "").strip().lower()
                v_opt = str((opt or {}).get("value") or "").strip()
                if not v_opt:
                    continue
                if n == "color" and not color_val:
                    color_val = v_opt
                if n == "size" and not size_val:
                    size_val = v_opt
        except Exception:
            pass

        variants.append(OrderVariant(
            id=(var or {}).get("id"),
            product_id=((var or {}).get("product") or {}).get("id"),
            product_title=((var or {}).get("product") or {}).get("title"),
            image=img,
            barcode=(var or {}).get("barcode"),
            sku=li.get("sku") or (var or {}).get("sku"),
            title=(var or {}).get("title"),
            available_quantity=available_qty,
            on_hand_quantity=None,
            inventory_item_id=inv_item_id,
            qty=effective_qty,
            original_qty=qty,
            status=status_val,
            unfulfilled_qty=unfulfilled_qty,
            unit_price=unit_price_val,
            currency_code=unit_price_ccy,
            color=color_val,
            size=size_val,
        ))
    # Prefer currentTotalPriceSet if available, else totalPriceSet
    price = 0.0
    try:
        ctps = (node.get("currentTotalPriceSet") or {}).get("shopMoney") or {}
        tps = (node.get("totalPriceSet") or {}).get("shopMoney") or {}
        amt = ctps.get("amount") or tps.get("amount") or 0
        price = float(amt)
    except Exception:
        price = 0.0
    active_variants = [
        v for v in variants
        if (getattr(v, "status", None) or "").lower() not in ("removed", "restocked")
        and getattr(v, "qty", 1) > 0
    ]
    considered_fulfilled = len(active_variants) > 0 and all(
        (getattr(v, "status", None) or "").lower() == "fulfilled" for v in active_variants
    )
    # Determine the last fulfillment timestamp from fulfillments nodes if present
    fulfilled_at_val: Optional[str] = None
    fulfillment_times: List[str] = []
    try:
        # Shopify schema differs by version:
        # - Some versions: fulfillments is a list of objects [{createdAt, status}, ...]
        # - Others: fulfillments is a connection { nodes: [...] } or { edges: [{node: ...}] }
        fulf = node.get("fulfillments")
        if isinstance(fulf, list):
            for f in fulf:
                try:
                    ts = (f or {}).get("createdAt")
                    if ts:
                        fulfillment_times.append(str(ts))
                except Exception:
                    continue
        elif isinstance(fulf, dict):
            nodes = (fulf.get("nodes") or [])
            if isinstance(nodes, list):
                for f in nodes:
                    try:
                        ts = (f or {}).get("createdAt")
                        if ts:
                            fulfillment_times.append(str(ts))
                    except Exception:
                        continue
            edges = (fulf.get("edges") or [])
            if isinstance(edges, list):
                for e in edges:
                    try:
                        f = (e or {}).get("node") or {}
                        ts = (f or {}).get("createdAt")
                        if ts:
                            fulfillment_times.append(str(ts))
                    except Exception:
                        continue
        if fulfillment_times:
            fulfilled_at_val = max(fulfillment_times)  # latest (display)
    except Exception:
        fulfilled_at_val = None
    cust_name: Optional[str] = None
    try:
        cust_name = ((node.get("customer") or {}) or {}).get("displayName")
    except Exception:
        cust_name = None
    # Draft orders / some channels may not populate `customer`, but shippingAddress.name is usually present.
    if not cust_name:
        try:
            cust_name = ((node.get("shippingAddress") or {}) or {}).get("name") or None
        except Exception:
            cust_name = None
    ship = (node.get("shippingAddress") or {}) or {}
    bill = (node.get("billingAddress") or {}) or {}
    shipping_price_val: Optional[float] = None
    discount_total_val: Optional[float] = None
    currency_code_val: Optional[str] = None
    try:
        ship_money = ((node.get("totalShippingPriceSet") or {}).get("shopMoney") or {})
        if ship_money.get("amount") is not None:
            shipping_price_val = float(ship_money.get("amount"))
        currency_code_val = ship_money.get("currencyCode") or currency_code_val
    except Exception:
        shipping_price_val = None
    try:
        disc_money = ((node.get("totalDiscountsSet") or {}).get("shopMoney") or {})
        if disc_money.get("amount") is not None:
            discount_total_val = float(disc_money.get("amount"))
        currency_code_val = disc_money.get("currencyCode") or currency_code_val
    except Exception:
        discount_total_val = None
    try:
        total_money = ((node.get("currentTotalPriceSet") or {}).get("shopMoney") or {})
        currency_code_val = total_money.get("currencyCode") or currency_code_val
    except Exception:
        pass

    return OrderDTO(
        id=node["id"],
        number=node["name"],
        customer=cust_name,
        shipping_city=ship.get("city"),
        shipping_name=ship.get("name"),
        shipping_phone=ship.get("phone"),
        shipping_address1=ship.get("address1"),
        shipping_address2=ship.get("address2"),
        shipping_zip=ship.get("zip"),
        shipping_province=ship.get("province"),
        shipping_country=ship.get("country"),
        billing_name=bill.get("name"),
        billing_phone=bill.get("phone"),
        billing_address1=bill.get("address1"),
        billing_address2=bill.get("address2"),
        billing_city=bill.get("city"),
        billing_zip=bill.get("zip"),
        billing_province=bill.get("province"),
        billing_country=bill.get("country"),
        sales_channel=normalize_sales_channel(node),
        tags=node.get("tags") or [],
        note=node.get("note"),
        variants=variants,
        total_price=price,
        considered_fulfilled=considered_fulfilled,
        created_at=node.get("createdAt"),
        updated_at=node.get("updatedAt"),
        fulfilled_at=fulfilled_at_val,
        fulfillment_times=fulfillment_times,
        financial_status=node.get("displayFinancialStatus"),
        fulfillment_status=node.get("displayFulfillmentStatus"),
        return_status=node.get("returnStatus"),
        cancelled_at=node.get("cancelledAt"),
        shipping_price=shipping_price_val,
        discount_total=discount_total_val,
        currency_code=currency_code_val,
    )

# Lightweight query for bulk aggregation scans (no line items/images) used by
# fetch_fulfilled_orders_in_range — keeps large-range pagination cheap.
_FULFILLED_ORDERS_SCAN_QUERY = """
query OrdersScan($first: Int!, $after: String, $query: String, $reverse: Boolean!) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        name
        createdAt
        updatedAt
        tags
        fulfillments { createdAt status }
        displayFinancialStatus
        displayFulfillmentStatus
        returnStatus
        cancelledAt
      }
    }
    pageInfo { hasNextPage }
  }
  ordersCount(query: $query) { count }
}
"""

def _order_fulfilled_in_window(order: "OrderDTO", start_dt: Optional[datetime], end_dt: Optional[datetime]) -> bool:
    """True if any fulfillment timestamp on *order* (falling back to fulfilled_at, then updated_at)
    falls within [start_dt, end_dt). Mirrors the proven post-filter heuristic used by list_orders()."""
    def _in_range(ts: Optional[str]) -> bool:
        if not ts:
            return False
        dt = _parse_iso8601(ts)
        if not dt:
            return False
        if not dt.tzinfo:
            dt = dt.replace(tzinfo=timezone.utc)
        if start_dt and dt < start_dt:
            return False
        if end_dt and dt >= end_dt:
            return False
        return True
    try:
        ts_list = getattr(order, "fulfillment_times", None) or []
        if ts_list:
            return any(_in_range(t) for t in ts_list)
        if _in_range(getattr(order, "fulfilled_at", None)):
            return True
        return _in_range(getattr(order, "updated_at", None))
    except Exception:
        return False

async def fetch_fulfilled_orders_in_range(
    store: Optional[str],
    date_from: str,
    date_to: str,
    max_pages: int = 60,
) -> List["OrderDTO"]:
    """Fetch every FULFILLED order whose fulfillment date falls within [date_from, date_to]
    (inclusive, ISO YYYY-MM-DD), for the delivery-rate calculator.

    Standalone from list_orders()'s fulfillment-date fast/fallback logic on purpose: that code
    path is proven but tightly coupled to cursor/limit/cache-key params of a single-page endpoint.
    This function always fully paginates (up to max_pages) and always re-validates every page's
    fulfillment timestamp against the requested window client-side — unlike list_orders()'s
    aggregate_by mode, which only validates page 1. That extra validation matters here because
    the result feeds a KPI, not just a browsing list.
    """
    try:
        start_dt = datetime.fromisoformat(date_from).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc)
    except Exception:
        start_dt = None
    try:
        end_dt = datetime.fromisoformat(date_to).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc) + timedelta(days=1)
    except Exception:
        end_dt = None

    base = "status:any fulfillment_status:fulfilled"
    q_fast = f"{base} fulfillment_date:>={date_from} fulfillment_date:<={date_to}".strip()
    q_fallback = f"{base} updated_at:>={date_from}".strip()
    try:
        to_dt = datetime.fromisoformat(date_to).replace(tzinfo=timezone.utc)
        drift_cap = (to_dt + timedelta(days=8)).date()
        now_cap = (datetime.now(timezone.utc).date() + timedelta(days=1))
        cap = (now_cap if drift_cap < now_cap else drift_cap).isoformat()
        q_fallback = f"{q_fallback} updated_at:<{cap}".strip()
    except Exception:
        pass

    async def _fetch_page(q: str, reverse: bool, after: Optional[str]) -> Dict[str, Any]:
        variables = {"first": 250, "after": after, "query": q, "reverse": reverse}
        try:
            return await shopify_graphql(_FULFILLED_ORDERS_SCAN_QUERY, variables, store=store)
        except HTTPException as he:
            if he.status_code in (429, 502, 503):
                return {}
            raise

    async def _paginate_from(q: str, reverse: bool, first_data: Dict[str, Any]) -> List["OrderDTO"]:
        results: List["OrderDTO"] = []
        data = first_data
        pages = 0
        after: Optional[str] = None
        while data and pages < max_pages:
            ords = data.get("orders") or {}
            edges = ords.get("edges") or []
            page_items = [map_order_node(e["node"]) for e in edges if (e or {}).get("node")]
            results.extend(o for o in page_items if _order_fulfilled_in_window(o, start_dt, end_dt))
            pages += 1
            has_more = (ords.get("pageInfo") or {}).get("hasNextPage") or False
            if not has_more or not edges:
                break
            after = edges[-1].get("cursor")
            data = await _fetch_page(q, reverse, after)
        return results

    # Fast path: try Shopify's server-side fulfillment_date search term first (cheap — one page).
    data0 = await _fetch_page(q_fast, True, None)
    edges0 = ((data0.get("orders") or {}).get("edges")) or []

    should_fallback = not edges0
    if not should_fallback:
        # Shopify sometimes silently ignores fulfillment_date:* — detect that by checking
        # whether the first returned order is actually inside the requested window.
        sample = map_order_node(edges0[0]["node"])
        should_fallback = not _order_fulfilled_in_window(sample, start_dt, end_dt)

    if should_fallback:
        data0 = await _fetch_page(q_fallback, False, None)
        return await _paginate_from(q_fallback, False, data0)

    return await _paginate_from(q_fast, True, data0)

def _order_item_count(order: "OrderDTO") -> int:
    total = 0
    for variant in (getattr(order, "variants", None) or []):
        try:
            qty = int(variant.unfulfilled_qty) if getattr(variant, "unfulfilled_qty", None) is not None else int(getattr(variant, "qty", 0) or 0)
        except Exception:
            qty = 0
        if qty > 0:
            total += qty
    return total

def _order_summary_payload(order: "OrderDTO") -> Dict[str, Any]:
    variants: List[Dict[str, Any]] = []
    for variant in (getattr(order, "variants", None) or []):
        variants.append({
            "id": getattr(variant, "id", None),
            "title": getattr(variant, "title", None),
            "sku": getattr(variant, "sku", None),
            "qty": int(getattr(variant, "qty", 0) or 0),
            "image": getattr(variant, "image", None),
            "product_id": getattr(variant, "product_id", None),
            "product_title": getattr(variant, "product_title", None),
            "status": getattr(variant, "status", None),
            "unfulfilled_qty": getattr(variant, "unfulfilled_qty", None),
        })
    return {
        "id": getattr(order, "id", None),
        "created_at": getattr(order, "created_at", None),
        "number": getattr(order, "number", None),
        "financial_status": getattr(order, "financial_status", None),
        "shipping_phone": getattr(order, "shipping_phone", None),
        "shipping_name": getattr(order, "shipping_name", None),
        "customer": getattr(order, "customer", None),
        "shipping_city": getattr(order, "shipping_city", None),
        "shipping_zip": getattr(order, "shipping_zip", None),
        "shipping_address1": getattr(order, "shipping_address1", None),
        "shipping_address2": getattr(order, "shipping_address2", None),
        "shipping_province": getattr(order, "shipping_province", None),
        "shipping_country": getattr(order, "shipping_country", None),
        "note": getattr(order, "note", None),
        "tags": list(getattr(order, "tags", None) or []),
        "totalPrice": float(getattr(order, "total_price", 0.0) or 0.0),
        "itemCount": _order_item_count(order),
        "variants": variants,
    }

def _cod_tag_sort_key(order: Any, collect_prefix: Optional[str]) -> str:
    import re

    prefix = str((collect_prefix or "cod")).strip().lower() or "cod"
    cod_regex = re.compile(rf"^{re.escape(prefix)}\s+(\d{{2}})/(\d{{2}})/(\d{{2}})$", re.IGNORECASE)
    best = ""
    tags = (order.get("tags") if isinstance(order, dict) else getattr(order, "tags", None)) or []
    for tag in tags:
        try:
            match = cod_regex.match(str(tag or "").strip())
            if not match:
                continue
            dd, mm, yy = match.groups()
            sortable = f"20{yy}-{mm}-{dd}"
            if not best or sortable < best:
                best = sortable
        except Exception:
            continue
    return best

def _sort_orders_by_cod_tag_then_created(items: List["OrderDTO"], collect_prefix: Optional[str]) -> None:
    try:
        items.sort(key=lambda o: (
            _cod_tag_sort_key(o, collect_prefix) or "9999-12-31",
            getattr(o, "created_at", None) or "",
            getattr(o, "number", None) or "",
        ))
    except Exception:
        pass

def _aggregate_orders_by_product(orders: List["OrderDTO"], collect_prefix: Optional[str] = None) -> List[Dict[str, Any]]:
    product_map: Dict[str, Dict[str, Any]] = {}
    order_summary_by_id: Dict[str, Dict[str, Any]] = {}
    for order in orders:
        order_id = str(getattr(order, "id", "") or "").strip()
        if not order_id:
            continue
        summary = order_summary_by_id.setdefault(order_id, _order_summary_payload(order))
        for variant in (getattr(order, "variants", None) or []):
            variant_id = str(getattr(variant, "id", "") or "").strip()
            if not variant_id:
                continue
            status_val = str(getattr(variant, "status", "") or "").strip().lower()
            try:
                uq = int(variant.unfulfilled_qty) if getattr(variant, "unfulfilled_qty", None) is not None else None
            except Exception:
                uq = None
            is_unfulfilled = status_val == "unfulfilled" or (uq is not None and uq > 0)
            if not is_unfulfilled:
                continue

            product_id = str(getattr(variant, "product_id", "") or "").strip()
            product_key = product_id or "__unknown_product__"
            product_title = str(getattr(variant, "product_title", "") or "").strip()
            product_group = product_map.setdefault(product_key, {
                "key": product_key,
                "productId": product_id,
                "title": product_title or (f"Product {product_id.split('/')[-1]}" if product_id else "Unknown product"),
                "image": getattr(variant, "image", None),
                "order_ids": set(),
                "variants": {},
            })
            product_group["order_ids"].add(order_id)
            if not product_group.get("image") and getattr(variant, "image", None):
                product_group["image"] = getattr(variant, "image", None)
            if str(product_group.get("title") or "").startswith("Product ") and product_title:
                product_group["title"] = product_title

            variant_group = product_group["variants"].setdefault(variant_id, {
                "key": f"{product_key}::{variant_id}",
                "variantId": variant_id,
                "title": str(getattr(variant, "title", None) or getattr(variant, "sku", None) or "Variant").strip(),
                "sku": str(getattr(variant, "sku", None) or "").strip(),
                "image": getattr(variant, "image", None),
                "order_ids": set(),
            })
            variant_group["order_ids"].add(order_id)
            if not variant_group.get("image") and getattr(variant, "image", None):
                variant_group["image"] = getattr(variant, "image", None)
            if (not variant_group.get("title") or variant_group.get("title") == "Variant") and getattr(variant, "title", None):
                variant_group["title"] = str(getattr(variant, "title", None))
            if not variant_group.get("sku") and getattr(variant, "sku", None):
                variant_group["sku"] = str(getattr(variant, "sku", None))

    out: List[Dict[str, Any]] = []
    for product_group in product_map.values():
        variants_out: List[Dict[str, Any]] = []
        for variant_group in product_group["variants"].values():
            variant_orders = [
                order_summary_by_id[order_id]
                for order_id in variant_group["order_ids"]
                if order_id in order_summary_by_id
            ]
            variant_orders.sort(key=lambda order: (
                _cod_tag_sort_key(order, collect_prefix) or "9999-12-31",
                str(order.get("created_at") or ""),
                str(order.get("number") or ""),
            ))
            variants_out.append({
                "key": variant_group["key"],
                "variantId": variant_group["variantId"],
                "title": variant_group["title"],
                "sku": variant_group["sku"],
                "image": variant_group["image"],
                "count": len(variant_group["order_ids"]),
                "orders": variant_orders,
            })
        variants_out.sort(key=lambda variant: (-int(variant.get("count") or 0), str(variant.get("title") or "")))
        out.append({
            "key": product_group["key"],
            "productId": product_group["productId"],
            "title": product_group["title"],
            "image": product_group["image"],
            "count": len(product_group["order_ids"]),
            "variants": variants_out,
        })
    out.sort(key=lambda product: (-int(product.get("count") or 0), str(product.get("title") or "")))
    return out

def _aggregate_orders_by_cod_date(orders: List["OrderDTO"], collect_prefix: Optional[str]) -> List[Dict[str, Any]]:
    import re

    prefix = str((collect_prefix or "cod")).strip().lower() or "cod"
    cod_regex = re.compile(rf"^{re.escape(prefix)}\s+(\d{{2}}/\d{{2}}/\d{{2}})$", re.IGNORECASE)
    order_summary_by_id: Dict[str, Dict[str, Any]] = {}
    groups: Dict[str, Dict[str, Any]] = {}

    def parse_cod_date(tag: str) -> Optional[Tuple[str, str]]:
        try:
            match = cod_regex.match(str(tag or "").strip())
            if not match:
                return None
            dd, mm, yy = match.group(1).split("/")
            full_year = 2000 + int(yy)
            return f"{prefix} {match.group(1)}", f"{full_year}-{mm}-{dd}"
        except Exception:
            return None

    for order in orders:
        order_id = str(getattr(order, "id", "") or "").strip()
        if not order_id:
            continue
        summary = order_summary_by_id.setdefault(order_id, _order_summary_payload(order))
        seen_labels: set = set()
        for tag in (getattr(order, "tags", None) or []):
            parsed = parse_cod_date(str(tag or ""))
            if not parsed:
                continue
            label, sort_key = parsed
            if label in seen_labels:
                continue
            seen_labels.add(label)
            group = groups.setdefault(label, {
                "label": label,
                "sortKey": sort_key,
                "orders": [],
                "order_ids": set(),
                "totalItems": 0,
            })
            if order_id in group["order_ids"]:
                continue
            group["order_ids"].add(order_id)
            group["orders"].append(summary)
            group["totalItems"] += int(summary.get("itemCount") or 0)

    out = list(groups.values())
    out.sort(key=lambda group: str(group.get("sortKey") or ""))
    for group in out:
        group["orders"].sort(
            key=lambda order: (
                -float(order.get("totalPrice") or 0.0),
                -int(order.get("itemCount") or 0),
                str(order.get("created_at") or ""),
            )
        )
        group.pop("order_ids", None)
    return out

def _apply_cached_order_overrides(items: List["OrderDTO"], store: Optional[str]) -> None:
    if (store or "irrakids").strip().lower() != "irranova":
        return
    try:
        for order in items:
            key = (order.number or "").lstrip("#")
            override = ORDER_OVERRIDES.get(_override_cache_key("irranova", key)) or {}
            if (not order.customer) and ((override.get("customer") or {}).get("displayName")):
                order.customer = (override.get("customer") or {}).get("displayName")
            shipping = (override.get("shippingAddress") or {})
            if (not order.shipping_city) and shipping.get("city"):
                order.shipping_city = shipping.get("city")
            if (not order.shipping_name) and shipping.get("name"):
                order.shipping_name = shipping.get("name")
            if (not order.shipping_phone) and shipping.get("phone"):
                order.shipping_phone = shipping.get("phone")
            if (not order.shipping_address1) and shipping.get("address1"):
                order.shipping_address1 = shipping.get("address1")
            if (not order.shipping_address2) and shipping.get("address2"):
                order.shipping_address2 = shipping.get("address2")
            if (not order.shipping_zip) and shipping.get("zip"):
                order.shipping_zip = shipping.get("zip")
            if (not order.shipping_province) and shipping.get("province"):
                order.shipping_province = shipping.get("province")
            if (not order.shipping_country) and shipping.get("country"):
                order.shipping_country = shipping.get("country")
    except Exception:
        pass

# ---------- Routes ----------
@app.get("/api/health")
async def health():
    # `ok` stays True whenever the process is serving HTTP: that is what the
    # existing callers check, and changing it would be a behaviour change.
    # The database verdict is a separate field because startup deliberately
    # swallows database failures (`_init_db_tables` catches everything), so a
    # container that cannot reach its database still boots and still answers
    # 200. The container healthcheck therefore reads db.ok, not the status
    # code — otherwise `up -d --wait` would gate on nothing.
    db: Dict[str, Any] = {"configured": SessionLocal is not None, "ok": False}
    if SessionLocal is not None:
        try:
            from sqlalchemy import text as _sql_text
            async with SessionLocal() as session:  # type: ignore[misc]
                await session.execute(_sql_text("SELECT 1"))
            db["ok"] = True
        except Exception as e:
            db["error"] = f"{type(e).__name__}: {e}"
    else:
        # No database configured at all — there is nothing to gate on.
        db["ok"] = True
    return {"ok": True, "db": db, "worker_loops": WORKER_LOOPS}

ORDER_NODE_FIELDS = """
id
name
createdAt
updatedAt
app { name }
channelInformation {
  channelDefinition {
    subChannelName
    channelName
    handle
  }
}
sourceName
tags
note
fulfillments { createdAt status }
shippingAddress { name city phone address1 address2 zip province country }
billingAddress { name city phone address1 address2 zip province country }
customer { displayName }
currentTotalPriceSet { shopMoney { amount currencyCode } }
totalPriceSet { shopMoney { amount currencyCode } }
totalShippingPriceSet { shopMoney { amount currencyCode } }
totalDiscountsSet { shopMoney { amount currencyCode } }
displayFinancialStatus
displayFulfillmentStatus
returnStatus
cancelledAt
lineItems(first: 50) {
  edges {
      node {
        quantity
        currentQuantity
        unfulfilledQuantity
        sku
        originalUnitPriceSet { shopMoney { amount currencyCode } }
        variant {
        id
        title
        sku
        barcode
        selectedOptions { name value }
        inventoryQuantity
        inventoryItem { id }
        image { url }
        product { id title featuredImage { url } }
      }
    }
  }
}
"""


_CUSTOMER_RECENT_ORDERS_GQL = """
query CustomerRecentOrdersCrossStore($custQuery: String!, $orderQuery: String!, $first: Int!) {
  customers(first: 5, query: $custQuery, sortKey: UPDATED_AT, reverse: true) {
    nodes {
      id
      displayName
      phone
      orders(first: $first, sortKey: CREATED_AT, reverse: true) {
        nodes {
          id
          name
          createdAt
          cancelledAt
          displayFulfillmentStatus
          displayFinancialStatus
          tags
          totalPriceSet { shopMoney { amount currencyCode } }
          customer { displayName phone }
          shippingAddress { name phone city }
          billingAddress { name phone city }
          lineItems(first: 6) {
            nodes { title quantity variantTitle }
          }
        }
      }
    }
  }
  orders(first: $first, query: $orderQuery, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      name
      createdAt
      cancelledAt
      displayFulfillmentStatus
      displayFinancialStatus
      tags
      totalPriceSet { shopMoney { amount currencyCode } }
      customer { displayName phone }
      shippingAddress { name phone city }
      billingAddress { name phone city }
      lineItems(first: 6) {
        nodes { title quantity variantTitle }
      }
    }
  }
}
"""


def _recent_order_phone_last9(raw: Optional[str]) -> str:
    digits = re.sub(r"\D+", "", str(raw or ""))
    if not digits:
        return ""
    return digits[-9:] if len(digits) > 9 else digits


def _node_matches_phone_last9(node: Dict[str, Any], target_last9: str) -> bool:
    if not target_last9:
        return True
    shipping = node.get("shippingAddress") or {}
    billing = node.get("billingAddress") or {}
    customer = node.get("customer") or {}
    candidates = [
        shipping.get("phone"),
        billing.get("phone"),
        customer.get("phone"),
    ]
    for cand in candidates:
        if _recent_order_phone_last9(cand) == target_last9:
            return True
    return False


def _format_recent_customer_order(node: Dict[str, Any], store_key: str) -> Dict[str, Any]:
    name = str(node.get("name") or "").strip()
    number = name.lstrip("#")
    total_money = ((node.get("totalPriceSet") or {}).get("shopMoney") or {})
    shipping = node.get("shippingAddress") or {}
    billing = node.get("billingAddress") or {}
    customer = node.get("customer") or {}
    item_nodes = ((node.get("lineItems") or {}).get("nodes") or [])
    parts: List[str] = []
    for li in item_nodes:
        if not isinstance(li, dict):
            continue
        title = str(li.get("title") or "").strip()
        vtitle = str(li.get("variantTitle") or "").strip()
        qty = int(li.get("quantity") or 1)
        label = title
        if vtitle and vtitle.lower() != "default title":
            label = f"{title} ({vtitle})" if title else vtitle
        if label:
            parts.append(f"{label} x{qty}" if qty > 1 else label)
    item_summary = ", ".join(parts)
    if len(item_summary) > 140:
        item_summary = item_summary[:139] + "…"
    return {
        "store": store_key,
        "id": str(node.get("id") or ""),
        "number": number,
        "name": name or (f"#{number}" if number else ""),
        "created_at": node.get("createdAt") or "",
        "cancelled_at": node.get("cancelledAt"),
        "fulfillment_status": node.get("displayFulfillmentStatus") or "",
        "financial_status": node.get("displayFinancialStatus") or "",
        "total_price": total_money.get("amount") or "0",
        "currency_code": total_money.get("currencyCode") or "",
        "customer": (shipping.get("name") or customer.get("displayName") or billing.get("name") or "").strip(),
        "shipping_city": (shipping.get("city") or billing.get("city") or "").strip(),
        "phone": (shipping.get("phone") or customer.get("phone") or billing.get("phone") or "").strip(),
        "tags": list(node.get("tags") or []),
        "item_summary": item_summary,
    }


@app.get("/api/orders/customer-recent")
async def customer_recent_orders_cross_store(
    phone: Optional[str] = Query(None, description="Customer phone number"),
    customer_name: Optional[str] = Query(None, description="Fallback customer name if phone matches nothing"),
    exclude_order_number: Optional[str] = Query(None, description="Current order number to exclude"),
    exclude_store: Optional[str] = Query(None, description="Current order store to exclude"),
    exclude_order_gid: Optional[str] = Query(None, description="Current order Shopify GID to exclude"),
    limit_per_store: int = Query(10, ge=1, le=20),
    _user: User = Depends(get_current_user),  # type: ignore
):
    """Return a customer's recent orders across both Irrakids and Irranova (newest first),
    excluding the current exchange order being processed."""
    from .confirmation_routes import _confirmation_phone_variants

    raw_phone = (phone or "").strip()
    raw_name = (customer_name or "").strip()
    ex_num = str(exclude_order_number or "").strip().lstrip("#")
    ex_store = str(exclude_store or "").strip().lower()
    ex_gid = str(exclude_order_gid or "").strip()

    phone_info = _confirmation_phone_variants(raw_phone) if raw_phone else {"normalized_phone": "", "variants": []}
    normalized_phone = str(phone_info.get("normalized_phone") or "").strip()
    variants: List[str] = [str(v).strip() for v in (phone_info.get("variants") or []) if str(v).strip()]
    target_last9 = _recent_order_phone_last9(normalized_phone or raw_phone)

    if not variants and len(raw_name) < 3:
        return {"ok": True, "normalized_phone": normalized_phone, "orders": []}

    def _safe_q(val: str) -> str:
        return val.replace("\\", "").replace('"', "").strip()

    if variants:
        cust_terms = [f'phone:"{_safe_q(v)}"' for v in variants[:4]]
        order_terms = [f'phone:"{_safe_q(v)}"' for v in variants[:4]] + [f'"{_safe_q(v)}"' for v in variants[:2]]
        cust_query = " OR ".join(cust_terms)
        order_query = f"status:any ({' OR '.join(order_terms)})"
    else:
        safe_name = _safe_q(raw_name)
        cust_query = f'"{safe_name}"'
        order_query = f'status:any "{safe_name}"'

    async def _fetch_store(sk: str) -> List[Dict[str, Any]]:
        domain, token, _ = await resolve_store_settings_effective(sk)
        if not domain or not token:
            return []
        try:
            data = await shopify_graphql(
                _CUSTOMER_RECENT_ORDERS_GQL,
                {"custQuery": cust_query, "orderQuery": order_query, "first": int(limit_per_store)},
                store=sk,
            )
        except Exception:
            return []
        seen_ids: set[str] = set()
        raw_nodes: List[Dict[str, Any]] = []
        for cust in (((data or {}).get("customers") or {}).get("nodes") or []):
            if not isinstance(cust, dict):
                continue
            # If searching by phone, verify customer phone matches when present
            cust_phone_last9 = _recent_order_phone_last9(cust.get("phone"))
            if target_last9 and cust_phone_last9 and cust_phone_last9 != target_last9:
                continue
            for o_node in (((cust.get("orders") or {}).get("nodes") or [])):
                if not isinstance(o_node, dict):
                    continue
                oid = str(o_node.get("id") or "")
                if not oid or oid in seen_ids:
                    continue
                seen_ids.add(oid)
                raw_nodes.append(o_node)
        for o_node in (((data or {}).get("orders") or {}).get("nodes") or []):
            if not isinstance(o_node, dict):
                continue
            oid = str(o_node.get("id") or "")
            if not oid or oid in seen_ids:
                continue
            if target_last9 and not _node_matches_phone_last9(o_node, target_last9):
                continue
            seen_ids.add(oid)
            raw_nodes.append(o_node)

        # Fallback to customer name search if phone returned nothing
        if not raw_nodes and variants and len(raw_name) >= 3:
            safe_name = _safe_q(raw_name)
            try:
                fb = await shopify_graphql(
                    _CUSTOMER_RECENT_ORDERS_GQL,
                    {"custQuery": f'"{safe_name}"', "orderQuery": f'status:any "{safe_name}"', "first": int(limit_per_store)},
                    store=sk,
                )
                for cust in (((fb or {}).get("customers") or {}).get("nodes") or []):
                    if not isinstance(cust, dict):
                        continue
                    for o_node in (((cust.get("orders") or {}).get("nodes") or [])):
                        if not isinstance(o_node, dict):
                            continue
                        oid = str(o_node.get("id") or "")
                        if oid and oid not in seen_ids:
                            seen_ids.add(oid)
                            raw_nodes.append(o_node)
            except Exception:
                pass

        out: List[Dict[str, Any]] = []
        for node in raw_nodes:
            formatted = _format_recent_customer_order(node, sk)
            if ex_gid and formatted["id"] == ex_gid:
                continue
            if ex_num and formatted["number"] == ex_num and (not ex_store or sk == ex_store):
                continue
            out.append(formatted)
        return out

    per_store = await asyncio.gather(_fetch_store("irrakids"), _fetch_store("irranova"))
    combined: List[Dict[str, Any]] = [item for batch in per_store for item in batch]
    combined.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {
        "ok": True,
        "normalized_phone": normalized_phone,
        "orders": combined[:20],
    }


@app.get("/api/orders")
async def list_orders(
    limit: int = Query(25, ge=1, le=250),
    cursor: Optional[str] = None,
    status_filter: Optional[str] = Query(None, pattern="^(all|collect|verification|urgent|m3tla|wrong_items|out)$"),
    tag_filter: Optional[str] = None,
    search: Optional[str] = None,
    cod_date: Optional[str] = Query(None, description="Date for COD tag in format DD/MM/YY"),
    cod_dates: Optional[str] = Query(None, description="Comma-separated dates (DD/MM/YY) for OR-matching COD tags"),
    collect_prefix: Optional[str] = Query(None, description="Prefix for COD tag, e.g. 'cod'"),
    collect_exclude_tag: Optional[str] = Query(None, description="Exclude tag for collect filter, e.g. 'pc'"),
    verification_include_tag: Optional[str] = Query(None, description="Include tag for verification filter, e.g. 'pc'"),
    exclude_out: bool = Query(False, description="Exclude orders tagged with 'out'"),
    base_query: Optional[str] = Query(None, description="Raw Shopify query prefix to start from"),
    store: Optional[str] = Query(None, description="Select store: 'irrakids' (default) or 'irranova'"),
    product_id: Optional[str] = Query(None, description="Filter orders that contain this product id (Shopify GID or numeric)"),
    disable_collect_ranking: bool = Query(False, description="If true, skip special collect ranking and return raw results"),
    fulfillment_from: Optional[str] = Query(None, description="ISO date (YYYY-MM-DD) inclusive start for fulfillment date"),
    fulfillment_to: Optional[str] = Query(None, description="ISO date (YYYY-MM-DD) inclusive end for fulfillment date"),
    financial_status: Optional[str] = Query(None, description="Filter by payment status: paid, pending, or paid_or_pending"),
    aggregate_by: Optional[str] = Query(None, pattern="^(products|cod_date)$", description="Optional server-side aggregation mode"),
    include_purchase_orders: bool = Query(True, description="Include pending purchase-order badges; lookup loads them separately"),
    debug: bool = Query(False, description="If true, include debug metadata (resolved Shopify query, scan stats)"),
    include_wrong_item_status: bool = False,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    _user: User = Depends(get_current_user),  # type: ignore  # returns customer PII: signed-in staff only
):
    if status_filter in ("wrong_items", "out"):
        return await _list_collection_queue(
            status_filter, _user, _normalize_store(store), limit, cursor, search, date_from, date_to
        )
    domain, access_token, _ = await resolve_store_settings_effective(store)
    if not domain or not access_token:
        return JSONResponse({"orders": [], "pageInfo": {"hasNextPage": False}, "error": "Shopify env not configured"}, status_code=200)

    # Preserve original fulfillment date filters. We may choose between:
    # - Fast server-side filtering (fulfillment_date:* query) when supported by Shopify search
    # - Fallback scan + post-filter using fulfillments/updatedAt if the fast query returns 0
    orig_fulfillment_from = (fulfillment_from or "").strip() or None
    orig_fulfillment_to = (fulfillment_to or "").strip() or None

    q = build_query_string(
        (base_query or ""),
        status_filter,
        tag_filter,
        search,
        cod_date,
        cod_dates,
        collect_prefix,
        collect_exclude_tag,
        verification_include_tag,
        exclude_out,
        product_id,
        financial_status,
    )
    # Fulfillment date filter strategy:
    # Prefer fast server-side query using fulfillment_date if possible; fallback to scan+post-filter.
    want_fulfillment_date = bool(orig_fulfillment_from or orig_fulfillment_to)
    q_fallback: Optional[str] = None
    do_post_filter = False
    if want_fulfillment_date:
        # Shopify order search defaults to open orders unless status:any is provided.
        # For fulfillment-date browsing we want to match Shopify Admin's "All orders" view,
        # including archived/closed fulfilled orders.
        try:
            import re
            if not re.search(r"(^|\s)status:", q):
                q = f"{q} status:any".strip()
        except Exception:
            pass
        # Ensure we only query fulfilled orders (idempotent)
        if "fulfillment_status:" not in q:
            q = f"{q} fulfillment_status:fulfilled".strip()

        # Fast path: let Shopify search filter by fulfillment date (if supported)
        fast_terms: List[str] = []
        if orig_fulfillment_from and orig_fulfillment_to and orig_fulfillment_from == orig_fulfillment_to:
            fast_terms.append(f"fulfillment_date:{orig_fulfillment_from}")
        else:
            if orig_fulfillment_from:
                fast_terms.append(f"fulfillment_date:>={orig_fulfillment_from}")
            if orig_fulfillment_to:
                fast_terms.append(f"fulfillment_date:<={orig_fulfillment_to}")
        q_fast = f"{q} {' '.join(fast_terms)}".strip()

        # Fallback path: constrain by updated_at window and then post-filter by fulfillments/updatedAt.
        q_fallback = q
        try:
            if orig_fulfillment_from:
                q_fallback = f"{q_fallback} updated_at:>={orig_fulfillment_from}".strip()
            if orig_fulfillment_to:
                # Allow a drift for updates that happen after fulfillment, but never cap earlier than "now"
                to_dt = datetime.fromisoformat(orig_fulfillment_to).replace(tzinfo=timezone.utc)
                drift_cap = (to_dt + timedelta(days=8)).date()
                now_cap = (datetime.now(timezone.utc).date() + timedelta(days=1))
                cap = (now_cap if drift_cap < now_cap else drift_cap).isoformat()
                q_fallback = f"{q_fallback} updated_at:<{cap}".strip()
        except Exception:
            pass

        # Start with fast query; we may fallback after the first fetch if it returns 0.
        q = q_fast

    # Build GraphQL query based on store capabilities

    # Cache key (includes resolved query) so repeated loads within a short window are instant
    cache_key = _orders_cache_key({
        "path": "/api/orders",
        "include_purchase_orders": bool(include_purchase_orders),
        "q": q,
        "limit": limit,
        "cursor": cursor,
        "status_filter": status_filter,
        "tag_filter": tag_filter,
        "search": search,
        "cod_date": cod_date,
        "cod_dates": cod_dates,
        "collect_prefix": collect_prefix,
        "collect_exclude_tag": collect_exclude_tag,
        "verification_include_tag": verification_include_tag,
        "exclude_out": exclude_out,
        "store": (store or "").strip().lower(),
        "product_id": product_id,
        "disable_collect_ranking": bool(disable_collect_ranking),
        "financial_status": (financial_status or "").strip().lower(),
        "fulfillment_from": (fulfillment_from or "").strip(),
        "fulfillment_to": (fulfillment_to or "").strip(),
        "aggregate_by": (aggregate_by or "").strip().lower(),
    })
    cached = _orders_cache_get(cache_key)
    # If we are using the fast fulfillment-date query and it cached an empty response,
    # ignore it so we can attempt the slower fallback (otherwise we can get "stuck" at 0).
    if cached is not None:
        try:
            if want_fulfillment_date and int(cached.get("totalCount") or 0) == 0 and q_fallback:
                cached = None
        except Exception:
            pass
    if cached is not None:
        if status_filter == "verification" or include_wrong_item_status:
            return await _with_pending_wrong_items(cached, _normalize_store(store))
        return cached
    query = """
    query Orders($first: Int!, $after: String, $query: String, $reverse: Boolean!) {
      orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: $reverse) {
        edges {
          cursor
          node {
            ORDER_NODE_FIELDS
          }
        }
        pageInfo { hasNextPage }
      }
      ordersCount(query: $query) { count }
    }
    """.replace("ORDER_NODE_FIELDS", ORDER_NODE_FIELDS)
    # Default ordering for normal browsing is newest first. For fulfillment-date fallback scanning
    # we will switch to oldest-first to reach the target day quickly.
    variables = {"first": limit, "after": cursor, "query": q or None, "reverse": True}
    try:
        data = await shopify_graphql(query, variables, store=store)
    except HTTPException as he:
        # If throttled, try progressively smaller page sizes with short delays
        async def _retry_smaller():
            for sz, wait in ((10, 0.6), (5, 1.0)):
                try:
                    await asyncio.sleep(wait)
                    data_small = await shopify_graphql(query, {**variables, "first": sz}, store=store)
                    return data_small
                except HTTPException as he2:
                    # Continue if still throttled or transient
                    if he2.status_code in (429, 502, 503) or "THROTTLED" in str(getattr(he2, "detail", "")).upper():
                        continue
                    raise
            return None
        if he.status_code in (429, 502, 503) or "THROTTLED" in str(getattr(he, "detail", "")).upper():
            data = await _retry_smaller()
            if data is None:
                resp = {"orders": [], "pageInfo": {"hasNextPage": False}, "tags": [], "totalCount": 0, "nextCursor": None, "error": he.detail}
                _orders_cache_set(cache_key, resp)
                return resp
        else:
            raise
    # If fast fulfillment_date query returned no rows OR appears to be ignored by Shopify search,
    # fallback to the slower scan+post-filter strategy.
    try:
        if want_fulfillment_date and q_fallback:
            edges0 = ((data.get("orders") or {}).get("edges")) or []
            cnt0 = int((data.get("ordersCount") or {}).get("count") or 0)
            should_fallback = (not edges0) and cnt0 == 0

            # Validation: if we used a fast query (q != q_fallback) but the returned orders
            # are not actually in the requested date range, assume Shopify ignored fulfillment_date:*.
            if (not should_fallback) and edges0 and (q != q_fallback):
                try:
                    # Build date window
                    start_dt = None
                    end_dt = None
                    if orig_fulfillment_from:
                        start_dt = datetime.fromisoformat(orig_fulfillment_from).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc)
                    if orig_fulfillment_to:
                        end_dt = datetime.fromisoformat(orig_fulfillment_to).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc) + timedelta(days=1)

                    def _in_range_ts(ts: Optional[str]) -> bool:
                        if not ts:
                            return False
                        dt = _parse_iso8601(ts)
                        if not dt:
                            return False
                        if not dt.tzinfo:
                            dt = dt.replace(tzinfo=timezone.utc)
                        if start_dt and dt < start_dt:
                            return False
                        if end_dt and dt >= end_dt:
                            return False
                        return True

                    def _any_ts_in_range(o: "OrderDTO") -> bool:
                        try:
                            ts_list = getattr(o, "fulfillment_times", None) or []
                            if ts_list:
                                return any(_in_range_ts(t) for t in ts_list)
                            if _in_range_ts(getattr(o, "fulfilled_at", None)):
                                return True
                            return _in_range_ts(getattr(o, "updated_at", None))
                        except Exception:
                            return False

                    # Validate first page only (cheap) to detect ignored search term.
                    page0_items: List[OrderDTO] = [map_order_node(e["node"]) for e in edges0 if (e or {}).get("node")]
                    mismatches = 0
                    for o in page0_items:
                        if not _any_ts_in_range(o):
                            mismatches += 1
                            # One mismatch is enough to suspect the fast filter is not applied.
                            break
                    if mismatches > 0:
                        should_fallback = True
                except Exception:
                    # If validation fails, do not force fallback; keep fast path.
                    pass

            if should_fallback:
                q = q_fallback
                do_post_filter = True
                # IMPORTANT: scan oldest->newest within updated_at window to reach the target day quickly
                scan_first = max(25, min(250, int(limit or 25)))
                variables = {"first": scan_first, "after": cursor, "query": q or None, "reverse": False}
                # Recompute cache for fallback query
                cache_key_fb = _orders_cache_key({
                    "path": "/api/orders",
                    "include_purchase_orders": bool(include_purchase_orders),
                    "q": q,
                    "limit": limit,
                    "cursor": cursor,
                    "status_filter": status_filter,
                    "tag_filter": tag_filter,
                    "search": search,
                    "cod_date": cod_date,
                    "cod_dates": cod_dates,
                    "collect_prefix": collect_prefix,
                    "collect_exclude_tag": collect_exclude_tag,
                    "verification_include_tag": verification_include_tag,
                    "exclude_out": exclude_out,
                    "store": (store or "").strip().lower(),
                    "product_id": product_id,
                    "disable_collect_ranking": bool(disable_collect_ranking),
                    "financial_status": (financial_status or "").strip().lower(),
                    "fulfillment_from": (orig_fulfillment_from or ""),
                    "fulfillment_to": (orig_fulfillment_to or ""),
                    "aggregate_by": (aggregate_by or "").strip().lower(),
                })
                cached_fb = _orders_cache_get(cache_key_fb)
                if cached_fb is not None:
                    return cached_fb
                data = await shopify_graphql(query, variables, store=store)
                # Update cache_key variable so we cache the fallback response at the correct key
                cache_key = cache_key_fb
    except Exception:
        # If anything goes wrong, keep the fast path results
        do_post_filter = False

    ords = data["orders"]
    edges = ords.get("edges") or []
    items: List[OrderDTO] = [map_order_node(e["node"]) for e in edges]
    # Optional post-filter by fulfillment date range (inclusive)
    if want_fulfillment_date and do_post_filter:
        def _compute_range():
            try:
                sdt = None
                edt = None
                if orig_fulfillment_from:
                    sdt = datetime.fromisoformat(orig_fulfillment_from).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc)
                if orig_fulfillment_to:
                    edt = datetime.fromisoformat(orig_fulfillment_to).replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=timezone.utc)
                    edt = edt + timedelta(days=1)
                return sdt, edt
            except Exception:
                return None, None
        start_dt, end_dt = _compute_range()
        def _in_range(ts: Optional[str]) -> bool:
            if not ts:
                return False
            try:
                dt = _parse_iso8601(ts)
                if not dt:
                    return False
                if not dt.tzinfo:
                    dt = dt.replace(tzinfo=timezone.utc)
                if start_dt and dt < start_dt:
                    return False
                if end_dt and dt >= end_dt:
                    return False
                return True
            except Exception:
                return False
        def _any_fulfillment_in_range(o: "OrderDTO") -> bool:
            try:
                ts_list = getattr(o, "fulfillment_times", None) or []
                if ts_list:
                    return any(_in_range(t) for t in ts_list)
                # Fallback to last fulfillment timestamp if list missing
                if _in_range(getattr(o, "fulfilled_at", None)):
                    return True
                # Final fallback: use updatedAt (approx) if fulfillments are unavailable
                return _in_range(getattr(o, "updated_at", None))
            except Exception:
                return False
        # Accumulate across pages to avoid missing results due to updated_at sorting
        matches: List[OrderDTO] = [o for o in items if _any_fulfillment_in_range(o)]
        local_next = None
        try:
            if edges:
                local_next = edges[-1].get("cursor")
        except Exception:
            local_next = None
        has_more = (ords.get("pageInfo") or {}).get("hasNextPage") or False
        pages = 1
        MAX_PAGES = 40  # safety cap
        while has_more and local_next and pages < MAX_PAGES:
            try:
                scan_first = max(25, min(250, int(limit or 25)))
                page = await shopify_graphql(query, {"first": scan_first, "after": local_next, "query": q or None, "reverse": False}, store=store)
            except HTTPException as he:
                if he.status_code in (429, 502, 503):
                    break
                raise
            ords2 = page["orders"]
            edges2 = ords2.get("edges") or []
            page_items: List[OrderDTO] = [map_order_node(e["node"]) for e in edges2]
            matches.extend([o for o in page_items if _any_fulfillment_in_range(o)])
            has_more = (ords2.get("pageInfo") or {}).get("hasNextPage") or False
            try:
                local_next = edges2[-1].get("cursor") if edges2 else None
            except Exception:
                local_next = None
            pages += 1
        unique_tags = sorted({t for o in matches for t in (o.tags or [])})
        try:
            await _enrich_orders_with_inventory(matches, store=store, include_purchase_orders=include_purchase_orders)
        except Exception:
            pass
        resp: Dict[str, Any] = {
            "orders": [json.loads(o.json()) for o in matches],
            "pageInfo": {"hasNextPage": False},
            "tags": unique_tags,
            "totalCount": len(matches),
            "nextCursor": None,
        }
        if debug:
            try:
                sample = []
                for o in (matches[:5] if matches else items[:5]):
                    sample.append({
                        "number": getattr(o, "number", None),
                        "updated_at": getattr(o, "updated_at", None),
                        "fulfilled_at": getattr(o, "fulfilled_at", None),
                        "fulfillment_times_len": len(getattr(o, "fulfillment_times", None) or []),
                    })
                resp["debug"] = {
                    "resolved_query": q,
                    "first_page_edges": len(edges or []),
                    "matched_count": len(matches),
                    "sample": sample,
                }
            except Exception:
                resp["debug"] = {"resolved_query": q}
        _orders_cache_set(cache_key, resp)
        return resp

    _apply_cached_order_overrides(items, store)

    if aggregate_by:
        all_items: List[OrderDTO] = list(items)
        local_next = None
        try:
            if edges:
                local_next = edges[-1].get("cursor")
        except Exception:
            local_next = None
        has_more = (ords.get("pageInfo") or {}).get("hasNextPage") or False
        pages = 1
        max_pages = 60
        while has_more and local_next and pages < max_pages:
            page = await shopify_graphql(query, {"first": 250, "after": local_next, "query": q or None, "reverse": variables["reverse"]}, store=store)
            ords_page = page["orders"]
            edges_page = ords_page.get("edges") or []
            if not edges_page:
                break
            page_items: List[OrderDTO] = [map_order_node(edge["node"]) for edge in edges_page if (edge or {}).get("node")]
            _apply_cached_order_overrides(page_items, store)
            all_items.extend(page_items)
            has_more = (ords_page.get("pageInfo") or {}).get("hasNextPage") or False
            try:
                local_next = edges_page[-1].get("cursor")
            except Exception:
                local_next = None
            pages += 1

        if search and not search.strip().lstrip("#").isdigit():
            search_lower = search.lower().strip()
            all_items = [
                order for order in all_items
                if any((variant.sku or "").lower().find(search_lower) >= 0 for variant in order.variants) or search_lower in order.number.lower()
            ]

        groups = _aggregate_orders_by_product(all_items, collect_prefix) if aggregate_by == "products" else _aggregate_orders_by_cod_date(all_items, collect_prefix)
        unique_tags = sorted({tag for order in all_items for tag in (order.tags or [])})
        resp = {
            "groups": groups,
            "pageInfo": {"hasNextPage": False},
            "tags": unique_tags,
            "totalCount": len(all_items),
            "nextCursor": None,
            "aggregateBy": aggregate_by,
        }
        _orders_cache_set(cache_key, resp)
        return resp

    # Optional client-side SKU filter if search is non-numeric
    if search and not search.strip().lstrip("#").isdigit():
        ss = search.lower().strip()
        items = [o for o in items if any((v.sku or "").lower().find(ss) >= 0 for v in o.variants) or ss in o.number.lower()]

    # Product mode: present oldest COD tag first within current page window.
    if (product_id or "").strip():
        _sort_orders_by_cod_tag_then_created(items, collect_prefix)

    # Collect: compute ranking globally across a larger window of orders
    if status_filter == "collect" and not disable_collect_ranking:
        # Use a smaller window to reduce latency while maintaining good grouping quality
        target_window = 250
        chunk = 50
        accumulated_edges = []
        after_cursor = None
        # Always try to use a wider window irrespective of incoming limit
        while len(accumulated_edges) < target_window:
            variables2 = {"first": min(chunk, target_window - len(accumulated_edges)), "after": after_cursor, "query": q or None, "reverse": True}
            try:
                page = await shopify_graphql(query, variables2, store=store)
            except HTTPException as he:
                # Stop widening window on throttling, use what we have
                break
            ords2 = page["orders"]
            edges2 = ords2.get("edges") or []
            if not edges2:
                break
            accumulated_edges.extend(edges2)
            if not (ords2.get("pageInfo") or {}).get("hasNextPage"):
                break
            after_cursor = edges2[-1].get("cursor")

        all_items: List[OrderDTO] = [map_order_node(e["node"]) for e in accumulated_edges] or items

        # Optional client-side SKU filter if search is non-numeric
        if search and not search.strip().lstrip("#").isdigit():
            ss = search.lower().strip()
            all_items = [o for o in all_items if any((v.sku or "").lower().find(ss) >= 0 for v in o.variants) or ss in o.number.lower()]

        # Build frequency of products across orders (prefer product_id)
        def product_keys_for_order(o: OrderDTO) -> List[str]:
            keys = []
            for v in o.variants:
                # Strictly prefer product_id; fallback to variant title only if product_id missing
                key = (getattr(v, "product_id", None) or "").strip() or (v.title or "").strip()
                if key:
                    keys.append(key)
            return list({k for k in keys})

        product_freq: Dict[str, int] = {}
        for o in all_items:
            for k in product_keys_for_order(o):
                product_freq[k] = product_freq.get(k, 0) + 1

        def representative_key_for_order(o: OrderDTO) -> str:
            ks = product_keys_for_order(o)
            if not ks:
                return "__misc__"
            # choose the product key with highest global frequency, tie-break by key
            return sorted(ks, key=lambda k: (-product_freq.get(k, 0), k))[0]

        # Group orders by chosen product key
        groups: Dict[str, List[OrderDTO]] = {}
        for o in all_items:
            rk = representative_key_for_order(o)
            groups.setdefault(rk, []).append(o)

        # Sort groups by frequency desc (misc last), then flatten each group by price desc
        sorted_group_keys = sorted([k for k in groups.keys() if k != "__misc__"], key=lambda k: (-product_freq.get(k, 0), k))
        if "__misc__" in groups:
            sorted_group_keys.append("__misc__")

        flattened: List[OrderDTO] = []
        for k in sorted_group_keys:
            grp = groups[k]
            grp.sort(key=lambda o: -float(o.total_price or 0.0))
            flattened.extend(grp)

        items = flattened[:limit]
        try:
            await _enrich_orders_with_inventory(items, store=store, include_purchase_orders=include_purchase_orders)
        except Exception:
            pass
        # Gather unique tags for chips and return with computed page info
        unique_tags = sorted({t for o in items for t in (o.tags or [])})
        total_count_val = 0
        try:
            total_count_val = int((data.get("ordersCount") or {}).get("count") or 0)
        except Exception:
            total_count_val = len(all_items)
        resp = {
            "orders": [json.loads(o.json()) for o in items],
            "pageInfo": {"hasNextPage": len(all_items) > limit},
            "tags": unique_tags,
            "totalCount": total_count_val,
            # Collect ranking does not support true cursor pagination; omit nextCursor
            "nextCursor": None,
        }
        _orders_cache_set(cache_key, resp)
        return resp

    # Gather unique tags for chips
    unique_tags = sorted({t for o in items for t in (o.tags or [])})

    try:
        await _enrich_orders_with_inventory(items, store=store, include_purchase_orders=include_purchase_orders)
    except Exception:
        pass

    total_count_val = 0
    try:
        total_count_val = int((data.get("ordersCount") or {}).get("count") or 0)
    except Exception:
        total_count_val = len(items)
    next_cursor = None
    try:
        if edges:
            next_cursor = edges[-1].get("cursor")
    except Exception:
        next_cursor = None

    resp = {
        "orders": [json.loads(o.json()) for o in items],
        "pageInfo": ords["pageInfo"],
        "tags": unique_tags,
        "totalCount": total_count_val,
        "nextCursor": next_cursor,
    }
    _orders_cache_set(cache_key, resp)
    if status_filter == "verification" or include_wrong_item_status:
        return await _with_pending_wrong_items(resp, _normalize_store(store))
    return resp

class TagPayload(BaseModel):
    tag: str
    # Only the confirmation page sets this marker.  The tag endpoints are shared
    # with Collector, Order Tagger, and offline retry flows, so the tag value alone
    # is not enough to decide which team's analytics should receive credit.
    source: Optional[str] = None

class ReplaceTagPayload(BaseModel):
    old_tag: str = Field(min_length=1, max_length=40)
    new_tag: str = Field(min_length=1, max_length=40)
    source: Optional[str] = None

class OrderActionBody(BaseModel):
    order_number: Optional[str] = None
    store: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None
    wrong_item_id: Optional[int] = Field(None, gt=0)
    out_event_id: Optional[int] = Field(None, gt=0)
    client_action_id: Optional[str] = Field(None, min_length=1, max_length=128)
    source: Optional[str] = None


# ---------- Shared Shopify helpers for tags/notes ----------
async def _shopify_get_order_state(order_gid: str, store: Optional[str]) -> Dict[str, Any]:
    data = await shopify_graphql(
        "query CollectorOrderTags($id: ID!) { node(id: $id) { ... on Order { id tags cancelledAt displayFulfillmentStatus } } }",
        {"id": order_gid}, store=store,
    )
    node = data.get("node")
    if not node or not node.get("id"):
        raise HTTPException(status_code=404, detail="Order not found")
    return node


async def _shopify_get_order_tags(order_gid: str, store: Optional[str]) -> List[str]:
    node = await _shopify_get_order_state(order_gid, store)
    return list(node.get("tags") or [])


async def _shopify_add_tag(order_gid: str, tag: str, store: Optional[str]):
    mutation = """
    mutation AddTag($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) {
        node { ... on Order { tags } }
        userErrors { field message }
      }
    }
    """
    data = await shopify_graphql(mutation, {"id": order_gid, "tags": [tag]}, store=store)
    errs = (((data or {}).get("tagsAdd") or {}).get("userErrors")) or []
    if errs:
        raise HTTPException(status_code=400, detail=f"Shopify tag add failed: {errs}")
    return data


async def _shopify_remove_tag(order_gid: str, tag: str, store: Optional[str]):
    mutation = """
    mutation RemoveTag($id: ID!, $tags: [String!]!) {
      tagsRemove(id: $id, tags: $tags) {
        userErrors { field message }
      }
    }
    """
    data = await shopify_graphql(mutation, {"id": order_gid, "tags": [tag]}, store=store)
    errs = (((data or {}).get("tagsRemove") or {}).get("userErrors")) or []
    if errs:
        raise HTTPException(status_code=400, detail=f"Shopify tag remove failed: {errs}")
    return data


async def _shopify_append_note(order_gid: str, append_text: str, store: Optional[str], *, once: bool = False):
    q = """
    query One($id: ID!) {
      node(id: $id) {
        ... on Order { id note }
      }
    }
    """
    data = await shopify_graphql(q, {"id": order_gid}, store=store)
    node = data["node"]
    current_note = (node or {}).get("note") or ""
    if once and f"\n{append_text}\n" in f"\n{current_note}\n":
        return data
    new_note = (current_note + ("\n" if current_note and not current_note.endswith("\n") else "") + append_text).strip()

    mutation = """
    mutation UpdateOrder($input: OrderInput!) {
      orderUpdate(input: $input) {
        order { id note }
        userErrors { field message }
      }
    }
    """
    data2 = await shopify_graphql(mutation, {"input": {"id": order_gid, "note": new_note}}, store=store)
    errs = (((data2 or {}).get("orderUpdate") or {}).get("userErrors")) or []
    if errs:
        raise HTTPException(status_code=400, detail=f"Shopify note update failed: {errs}")
    return data2


# ---------- Audit/event helpers ----------
def _normalize_store(store: Optional[str]) -> str:
    val = (store or "irrakids").strip().lower()
    return val if val else "irrakids"


async def _record_user_action(
    session: AsyncSession,
    *,
    user_id: str,
    order_number: Optional[str],
    order_gid: Optional[str],
    store_key: str,
    action: str,
    metadata: Optional[Dict[str, Any]] = None,
    client_action_id: Optional[str] = None,
):
    ev = OrderEvent(
        order_number=(order_number or "").lstrip("#") or (order_gid or ""),
        order_gid=order_gid,
        store_key=_normalize_store(store_key),
        user_id=user_id,
        action=action,
        client_action_id=(client_action_id or "").strip() or None,
        event_metadata=metadata or {},
    )
    session.add(ev)
    await session.flush()
    # Keep analytics source-of-truth in order_events so action tracking does not depend
    # on daily_user_stats schema migrations.
    return ev


async def _bump_daily_stats(session: AsyncSession, *, user_id: str, store_key: str, action: str):
    day = datetime.now(timezone.utc).date()
    key = (user_id, day, _normalize_store(store_key))
    row = await session.get(DailyUserStats, key)
    if not row:
        row = DailyUserStats(
            user_id=key[0],
            day=key[1],
            store_key=key[2],
            collected_count=1 if action == "collected" else 0,
            out_count=1 if action == "out" else 0,
            fulfilled_count=1 if action == "fulfilled" else 0,
        )
        session.add(row)
        await session.flush()
        return

    if action == "collected":
        row.collected_count = (row.collected_count or 0) + 1
    elif action == "out":
        row.out_count = (row.out_count or 0) + 1
    elif action == "fulfilled":
        row.fulfilled_count = (row.fulfilled_count or 0) + 1
    row.updated_at = datetime.now(timezone.utc)
    await session.flush()


def _parse_date(date_str: Optional[str]) -> Optional[datetime]:
    if not date_str:
        return None
    try:
        return datetime.fromisoformat(date_str).replace(tzinfo=timezone.utc)
    except Exception:
        return None

async def _with_pending_wrong_items(response, store):
    orders = response.get("orders") or []
    if not HAVE_AUTH_DB or not orders:
        return response
    async with SessionLocal() as session:
        result = await session.execute(
            tracking.pending_wrong_items().with_only_columns(OrderEvent.order_gid, OrderEvent.id, OrderEvent.action)
            .where(OrderEvent.store_key == store, OrderEvent.order_gid.in_([order["id"] for order in orders]))
        )
        pending = {
            order_gid: {"wrong_item_id": report_id, "wrong_item_unassigned": action == "wrong_item_unassigned"}
            for order_gid, report_id, action in result.all()
        }
    return {
        **response,
        "orders": [
            {**order, **pending.get(order["id"], {})}
            for order in orders
        ],
    }


COLLECTION_QUEUE_ORDERS = """
query CollectionQueueOrders($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      ORDER_NODE_FIELDS
    }
  }
}
""".replace("ORDER_NODE_FIELDS", ORDER_NODE_FIELDS)


async def _list_collection_queue(status_filter, user, store, limit, cursor, search, date_from, date_to):
    if not HAVE_AUTH_DB:
        raise HTTPException(status_code=503, detail="auth/db not configured")
    try:
        after = int(cursor) if cursor else None
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid queue cursor")
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=422, detail="Start date must be before or equal to end date")

    is_out = status_filter == "out"
    statement = tracking.active_out_events() if is_out else tracking.user_wrong_items(user)
    statement = statement.where(OrderEvent.store_key == store)
    if search and search.strip().lstrip("#"):
        statement = statement.where(OrderEvent.order_number.contains(search.strip().lstrip("#"), autoescape=True))
    if is_out and date_from:
        statement = statement.where(OrderEvent.created_at >= _parse_date(date_from.isoformat()))
    if is_out and date_to and date_to != date.max:
        statement = statement.where(OrderEvent.created_at < _parse_date(date_to.isoformat()) + timedelta(days=1))
    page = tracking.with_event_user(statement)
    if after is not None:
        page = page.where(OrderEvent.id < after)
    async with SessionLocal() as session:
        total = await session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = (await session.execute(page.order_by(OrderEvent.id.desc()).limit(limit + 1))).all()

    items = []
    metadata = {}
    for start in range(0, min(limit, len(rows)), 10):
        chunk = rows[start:min(start + 10, limit)]
        ids = [event.order_gid for event, *_ in chunk]
        data = await shopify_graphql(COLLECTION_QUEUE_ORDERS, {"ids": ids}, store=store)
        nodes = {node["id"]: node for node in data.get("nodes") or [] if node and "id" in node}
        for event, actor_id, name, email in chunk:
            node = nodes.get(event.order_gid)
            if is_out:
                if not node or not any(tag.lower() == "out" for tag in node.get("tags") or []):
                    continue
                metadata[event.order_gid] = {
                    "out_event_id": event.id,
                    "out_by": name or email,
                    "out_by_user_id": actor_id,
                    "out_at": tracking.utc_iso(event.created_at),
                }
            else:
                metadata[event.order_gid] = {"wrong_item_id": event.id}
            items.append(map_order_node(node) if node else OrderDTO(id=event.order_gid, number=event.order_number))

    _apply_cached_order_overrides(items, store)
    if items:
        await _enrich_orders_with_inventory(items, store=store)
    has_next = len(rows) > limit
    return {
        "orders": [{**order.model_dump(), **metadata[order.id]} for order in items],
        "pageInfo": {"hasNextPage": has_next},
        "tags": sorted({tag for order in items for tag in order.tags}),
        "totalCount": total or 0,
        "nextCursor": str(rows[limit - 1][0].id) if has_next else None,
    }


def _classify_agent_tag_action(tag: str) -> Optional[str]:
    """Map a tag write to a richer audit-log action name for agent users."""
    t = (tag or "").strip().lower()
    if t in ("n1", "n2", "n3", "n4"):
        return f"confirmation_phone_{t}"
    if t in ("nowtp1", "nowtp2", "nowtp3", "nowtp4"):
        return f"confirmation_{t}"
    if t in ("enatt1", "enatt2", "enatt3", "enatt4"):
        return f"confirmation_{t}"
    if t.startswith("cod "):
        return "confirmation_confirmed"
    return None


def _tag_write_audit_action(
    *,
    tag: str,
    op: str,
    source: Optional[str],
    user_role: Optional[str],
) -> str:
    """Choose the audit action without confusing shared tag writes with confirmations."""
    source_norm = (source or "").strip().lower()
    is_confirmation_action = (
        source_norm == "confirmation"
        and op == "add"
        and user_role == "agent"
    )
    return (
        _classify_agent_tag_action(tag)
        if is_confirmation_action
        else None
    ) or f"confirmation_tag_{op}"


def _local_day_bounds_utc() -> Tuple[datetime, datetime]:
    """Today's [start, end) in the app timezone, converted to UTC."""
    try:
        from .confirmation_routes import _tz as _conf_tz  # type: ignore
        tz = _conf_tz()
    except Exception:
        tz = timezone.utc
    today_local = datetime.now(tz).replace(hour=0, minute=0, second=0, microsecond=0)
    tomorrow_local = today_local + timedelta(days=1)
    return today_local.astimezone(timezone.utc), tomorrow_local.astimezone(timezone.utc)


async def _already_logged_today(
    session: AsyncSession,
    *,
    user_id: str,
    order_gid: str,
    store_key: str,
    action: str,
) -> bool:
    """Return True if the same user already has this action on this order today."""
    today_utc, tomorrow_utc = _local_day_bounds_utc()
    try:
        existing = await session.scalar(
            select(OrderEvent.id).where(
                OrderEvent.user_id == user_id,
                OrderEvent.order_gid == order_gid,
                OrderEvent.store_key == store_key,
                OrderEvent.action == action,
                OrderEvent.created_at >= today_utc,
                OrderEvent.created_at < tomorrow_utc,
            )
        )
    except Exception:
        # If the dedupe query itself fails, fall through and let the insert try —
        # losing dedupe is better than losing the audit row.
        return False
    return existing is not None


async def _maybe_log_agent_tag_action(
    user: Optional["User"],
    session: Optional[AsyncSession],
    *,
    order_gid: str,
    tag: str,
    op: str,
    store: Optional[str],
    source: Optional[str] = None,
):
    """Audit-log a tag write.

    - Classifies a write as a confirmation metric only when it is an add operation
      explicitly marked as coming from the Confirmation page and the actor currently
      has the confirmation-agent role. Other shared tag writes stay in the audit log
      as generic add/remove events.
    - Dedupes per (user, order, action, local day): an agent re-attempting the
      same call later that day or the worker retrying a single click won't inflate
      counts, but a different agent or a different day will count separately.
    - Surfaces failures via logger.exception so we can diagnose drops in prod
      instead of silently swallowing every error.
    """
    if session is None:
        return
    if user is None:
        # Worker replayed a queued tag write with a stale/missing token. Tag still
        # reaches Shopify (this endpoint allows optional auth), but we lose
        # attribution. Log it so frequency is visible.
        logger.warning(
            "tag audit skipped: no authenticated user (order=%s tag=%s op=%s)",
            order_gid, tag, op,
        )
        return
    source_norm = (source or "").strip().lower()
    action_name = _tag_write_audit_action(
        tag=tag,
        op=op,
        source=source_norm,
        user_role=getattr(user, "role", None),
    )
    store_key = _normalize_store(store)
    try:
        if await _already_logged_today(
            session,
            user_id=user.id,
            order_gid=order_gid,
            store_key=store_key,
            action=action_name,
        ):
            return
        await _record_user_action(
            session,
            user_id=user.id,
            order_number=None,
            order_gid=order_gid,
            store_key=store_key,
            action=action_name,
            metadata={
                "tag": tag,
                "op": op,
                "role": getattr(user, "role", None),
                "source": source_norm or None,
            },
        )
        await session.commit()
    except IntegrityError:
        # Another concurrent request wrote the same (user, order, action) today.
        # Benign — dedupe already covers this; just roll back and move on.
        try:
            await session.rollback()
        except Exception:
            pass
    except Exception:
        logger.exception(
            "tag audit failed (order=%s tag=%s op=%s user=%s store=%s)",
            order_gid, tag, op, getattr(user, "id", None), store_key,
        )
        try:
            await session.rollback()
        except Exception:
            pass


if HAVE_AUTH_DB:
    def _bust_confirmation_caches():
        """After any tag mutation we clear the confirmation breakdown cache so the
        N1/N2/N3/N4/Nowtp/Enatt/New pills can't drift out of sync with what the
        filtered queue actually returns."""
        try:
            from .confirmation_routes import invalidate_all_breakdown_caches  # type: ignore
            invalidate_all_breakdown_caches()
        except Exception:
            pass

    @app.post("/api/orders/{order_gid:path}/add-tag")
    async def add_tag(
        order_gid: str,
        payload: TagPayload,
        store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
        user: User = Depends(get_current_user),  # type: ignore  # was optional: anyone could tag any order
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        data = await _shopify_add_tag(order_gid, payload.tag, store)
        _bust_confirmation_caches()
        await manager.broadcast({"type": "order.tag_added", "id": order_gid, "tag": payload.tag})
        await _maybe_log_agent_tag_action(
            user,
            session,
            order_gid=order_gid,
            tag=payload.tag,
            op="add",
            store=store,
            source=payload.source,
        )
        return {"ok": True, "result": data}

    @app.post("/api/orders/{order_gid:path}/remove-tag")
    async def remove_tag(
        order_gid: str,
        payload: TagPayload,
        store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
        user: User = Depends(get_current_user),  # type: ignore  # was optional: anyone could untag any order
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        data = await _shopify_remove_tag(order_gid, payload.tag, store)
        _bust_confirmation_caches()
        await manager.broadcast({"type": "order.tag_removed", "id": order_gid, "tag": payload.tag})
        await _maybe_log_agent_tag_action(
            user,
            session,
            order_gid=order_gid,
            tag=payload.tag,
            op="remove",
            store=store,
            source=payload.source,
        )
        return {"ok": True, "result": data}
else:
    @app.post("/api/orders/{order_gid:path}/add-tag")
    async def add_tag(order_gid: str, payload: TagPayload, store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'")):
        data = await _shopify_add_tag(order_gid, payload.tag, store)
        await manager.broadcast({"type": "order.tag_added", "id": order_gid, "tag": payload.tag})
        return {"ok": True, "result": data}

    @app.post("/api/orders/{order_gid:path}/remove-tag")
    async def remove_tag(order_gid: str, payload: TagPayload, store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'")):
        data = await _shopify_remove_tag(order_gid, payload.tag, store)
        await manager.broadcast({"type": "order.tag_removed", "id": order_gid, "tag": payload.tag})
        return {"ok": True, "result": data}

@app.post("/api/orders/{order_gid:path}/replace-tag")
async def replace_tag(
    order_gid: str,
    payload: ReplaceTagPayload,
    store: Optional[str] = Query(None),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    old_tag, new_tag = payload.old_tag.strip(), payload.new_tag.strip()
    if not old_tag or not new_tag:
        raise HTTPException(status_code=400, detail="Enter a non-empty tag")
    store_key = normalize_store_label(store)
    tags = await _shopify_get_order_tags(order_gid, store_key)
    existing_by_key = {tag.casefold(): tag for tag in tags}
    original = existing_by_key.get(old_tag.casefold())
    if original is None:
        return JSONResponse(status_code=409, content={
            "ok": False, "detail": "The original tag has changed. Refresh the order before editing it.",
            "tags": tags,
        })
    if old_tag.casefold() == new_tag.casefold():
        # Shopify considers these the same tag; removing either spelling would
        # delete the original after the supposedly harmless casing edit.
        return {"ok": True, "old_tag": original, "new_tag": original, "tags": tags}
    old_tag = original
    already_present = new_tag.casefold() in existing_by_key
    if already_present:
        new_tag = existing_by_key[new_tag.casefold()]
    # Add first: a failed add must never remove the existing workflow tag.
    # Separate additive mutations also preserve unrelated concurrent tags.
    if not already_present:
        await _shopify_add_tag(order_gid, new_tag, store_key)
        tags.append(new_tag)
    try:
        await _shopify_remove_tag(order_gid, old_tag, store_key)
    except Exception:
        ORDERS_CACHE.clear()
        if HAVE_AUTH_DB:
            _bust_confirmation_caches()
        # A timeout can happen after Shopify accepted the removal. Re-read when
        # possible so the response distinguishes known partial state from an
        # unconfirmed result instead of falsely claiming that both tags remain.
        verified = False
        try:
            tags = await _shopify_get_order_tags(order_gid, store_key)
            verified = True
        except Exception:
            pass
        removed = verified and not any(tag.casefold() == old_tag.casefold() for tag in tags)
        replacement_present = any(tag.casefold() == new_tag.casefold() for tag in tags)
        await manager.broadcast({"type": "order.tag_added", "id": order_gid, "tag": new_tag, "store": store_key})
        if removed and replacement_present:
            return {"ok": True, "old_tag": old_tag, "new_tag": new_tag, "tags": tags}
        return JSONResponse(status_code=409, content={
            "ok": False,
            "detail": (
                f'The tag "{new_tag}" is present, but "{old_tag}" could not be removed. Both tags remain; refresh and retry.'
                if verified and replacement_present else
                "The tag replacement could not be confirmed. Refresh the order before retrying."
            ),
            "tags": tags if verified else None,
            "partial": True, "state_verified": verified,
        })
    tags = [tag for tag in tags if tag.casefold() != old_tag.casefold()]
    ORDERS_CACHE.clear()
    if HAVE_AUTH_DB:
        _bust_confirmation_caches()
        if not already_present:
            await _maybe_log_agent_tag_action(user, session, order_gid=order_gid, tag=new_tag, op="add", store=store_key, source=payload.source)
        await _maybe_log_agent_tag_action(user, session, order_gid=order_gid, tag=old_tag, op="remove", store=store_key, source=payload.source)
    await manager.broadcast({"type": "order.tag_replaced", "id": order_gid, "old_tag": old_tag, "new_tag": new_tag, "store": store_key})
    return {"ok": True, "old_tag": old_tag, "new_tag": new_tag, "tags": tags}


class AppendNotePayload(BaseModel):
    append: str

@app.post("/api/orders/{order_gid:path}/append-note")
async def append_note(
    order_gid: str,
    payload: AppendNotePayload,
    store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
    _user: User = Depends(get_current_user),  # type: ignore
):
    data2 = await _shopify_append_note(order_gid, payload.append, store)
    await manager.broadcast({"type": "order.note_updated", "id": order_gid, "note": payload.append})
    return {"ok": True, "result": data2}


# ---------- Collector actions with audit logging ----------
@asynccontextmanager
async def _collection_shopify_write(session, store, order_gid):
    # Resolve OAuth before taking a DB lock so concurrent writes don't hold
    # every pooled connection while waiting for a second credential lookup.
    settings = await resolve_store_settings_effective(store)
    token = _COLLECTION_SHOPIFY_SETTINGS.set((store, settings))
    try:
        async with tracking.collection_write(session, store, order_gid):
            yield
    finally:
        _COLLECTION_SHOPIFY_SETTINGS.reset(token)


async def _collection_changed(action, store, order_gid=None, user_id=None):
    ORDERS_CACHE.clear()
    event = {"type": f"order.{action}", "store": store}
    if action in ("collected", "out"):
        event.update(id=order_gid, user_id=user_id)
    await manager.broadcast(event)


async def _record_out_found(session, user, store_key, order_gid, out_event):
    event_data = {
        "order_number": out_event.order_number,
        "order_gid": order_gid,
        "store_key": store_key,
        "metadata": {
            "out_event_id": out_event.id, "finder_id": user.id,
            "finder_name": user.name or user.email, "finder_role": user.role,
        },
    }
    await _record_user_action(
        session, user_id=user.id, action="found", client_action_id=f"collection-found:{out_event.id}", **event_data
    )
    if user.role == "verificateur" and user.id != out_event.user_id:
        original_role = await session.scalar(select(User.role).where(User.id == out_event.user_id))
        if original_role == "collector":
            await _record_user_action(session, user_id=out_event.user_id, action="out_found", **event_data)


async def _wrong_item_for_resolution(session, user, store, order_gid, report_id, status):
    report = await session.scalar(
        tracking.for_order(tracking.wrong_items(), store, order_gid).where(OrderEvent.id == report_id)
    )
    if not report:
        raise HTTPException(status_code=404, detail="Wrong item report not found")
    assigned_to_user = report.action == "wrong_item" and report.user_id == user.id
    if not assigned_to_user and not (report.action == "wrong_item_unassigned" and user.role == "admin"):
        raise HTTPException(status_code=403, detail="This wrong item report is assigned to another collector")
    previous_status = (report.event_metadata or {}).get("status", "open")
    if previous_status not in ("open", status):
        raise HTTPException(status_code=409, detail="This wrong item report has already been resolved")
    return report, previous_status == status


async def _resolve_wrong_item_as_corrected(session, user, store_key, order_gid, report):
    tracking.resolve_wrong_item(report, "corrected", user)
    await _record_user_action(
        session, user_id=user.id, order_number=report.order_number, order_gid=order_gid,
        store_key=store_key, action="corrected", metadata={"wrong_item_id": report.id},
    )


if HAVE_AUTH_DB:
    @app.get("/api/collector/wrong-items/count")
    async def wrong_item_count(
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        statement = tracking.user_wrong_items(user).with_only_columns(OrderEvent.store_key, func.count())
        stores = dict((await session.execute(statement.group_by(OrderEvent.store_key))).all())
        return {"count": sum(stores.values()), "stores": stores}


    @app.post("/api/orders/{order_gid:path}/collected")
    async def mark_collected(
        order_gid: str,
        body: OrderActionBody,
        store: Optional[str] = None,
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        store_key = _normalize_store(store or body.store)
        async with _collection_shopify_write(session, store_key, order_gid):
            existing = await session.scalar(
                tracking.for_order(select(OrderEvent), store_key, order_gid)
                .where(OrderEvent.action == "collected").order_by(OrderEvent.id.desc()).limit(1)
            )
            active_out = await session.scalar(tracking.for_order(tracking.active_out_events(), store_key, order_gid))
            tag_result = await _shopify_add_tag(order_gid, "pc", store_key)
            order_node = ((tag_result or {}).get("tagsAdd") or {}).get("node") or {}
            out_tag = next((tag for tag in (order_node.get("tags") or []) if tag.lower() == "out"), None)
            if out_tag or active_out:
                await _shopify_remove_tag(order_gid, out_tag or "out", store_key)
            if active_out:
                await _record_out_found(session, user, store_key, order_gid, active_out)
            if not existing:
                await _record_user_action(
                    session, user_id=user.id, order_number=body.order_number, order_gid=order_gid,
                    store_key=store_key, action="collected", metadata=body.metadata,
                )
            elif not (active_out or out_tag):
                return {"ok": True, "deduped": True}
        if active_out or out_tag:
            await _collection_changed("found", store_key)
        else:
            await _collection_changed("collected", store_key, order_gid, user.id)
        return {"ok": True}


    @app.post("/api/orders/{order_gid:path}/wrong-item")
    async def report_wrong_item(
        order_gid: str,
        body: OrderActionBody,
        store: Optional[str] = None,
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        in_order_lookup = body.source == "order_lookup"
        if user.role not in ("admin", "agent", "verificateur") and not (in_order_lookup and user.role == "collector"):
            raise HTTPException(status_code=403, detail="Verification access required")
        store_key = _normalize_store(store or body.store)
        async with _collection_shopify_write(session, store_key, order_gid):
            existing = await session.scalar(tracking.for_order(tracking.pending_wrong_items(), store_key, order_gid))
            if existing:
                return {"ok": True, "deduped": True, "wrong_item_id": existing.id,
                        "collector_attributed": existing.action == "wrong_item"}
            order_state = await _shopify_get_order_state(order_gid, store_key)
            tags = {tag.lower() for tag in order_state.get("tags") or []}
            if order_state.get("cancelledAt") or order_state.get("displayFulfillmentStatus") == "FULFILLED":
                raise HTTPException(status_code=409, detail="This order is already fulfilled or cancelled")
            if not in_order_lookup and ("pc" not in tags or "out" in tags):
                raise HTTPException(status_code=409, detail="Only collected orders awaiting verification can be reported")
            collected = await session.scalar(
                tracking.for_order(select(OrderEvent), store_key, order_gid)
                .where(OrderEvent.action == "collected").order_by(OrderEvent.id.desc()).limit(1)
            )
            report = await _record_user_action(
                session, user_id=collected.user_id if collected else user.id,
                order_number=collected.order_number if collected else body.order_number,
                order_gid=order_gid, store_key=store_key,
                action="wrong_item" if collected else "wrong_item_unassigned",
                metadata={"status": "open", "reporter_id": user.id, "reporter_name": user.name or user.email},
            )
        await _collection_changed("wrong_item", store_key)
        return {"ok": True, "wrong_item_id": report.id, "collector_attributed": collected is not None}


    @app.post("/api/orders/{order_gid:path}/corrected")
    async def mark_corrected(
        order_gid: str,
        body: OrderActionBody,
        store: Optional[str] = None,
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        if not body.wrong_item_id:
            raise HTTPException(status_code=422, detail="Wrong item report ID is required")
        store_key = _normalize_store(store or body.store)
        async with tracking.collection_write(session, store_key, order_gid):
            report, deduped = await _wrong_item_for_resolution(
                session, user, store_key, order_gid, body.wrong_item_id, "corrected"
            )
            if deduped:
                return {"ok": True, "deduped": True}
            await _resolve_wrong_item_as_corrected(session, user, store_key, order_gid, report)
        await _collection_changed("corrected", store_key)
        return {"ok": True}


    @app.post("/api/orders/{order_gid:path}/out")
    async def mark_out(
        order_gid: str,
        body: OrderActionBody,
        store: Optional[str] = None,
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        store_key = _normalize_store(store or body.store)
        retry_key = None
        if body.client_action_id:
            identity = json.dumps([store_key, order_gid, user.id, body.client_action_id])
            retry_key = f"collection-out:{hashlib.sha256(identity.encode()).hexdigest()}"
        async with _collection_shopify_write(session, store_key, order_gid):
            if retry_key and await session.scalar(select(OrderEvent.id).where(OrderEvent.client_action_id == retry_key)):
                return {"ok": True, "deduped": True}
            report = None
            if body.wrong_item_id:
                report, deduped = await _wrong_item_for_resolution(
                    session, user, store_key, order_gid, body.wrong_item_id, "out"
                )
                if deduped:
                    return {"ok": True, "deduped": True}
            elif await session.scalar(tracking.for_order(tracking.pending_wrong_items(), store_key, order_gid)):
                raise HTTPException(status_code=409, detail="Resolve this order through the Wrong items list")

            existing = await session.scalar(tracking.for_order(tracking.active_out_events(), store_key, order_gid))
            if existing:
                tags = await _shopify_get_order_tags(order_gid, store_key)
                if not any(tag.lower() == "out" for tag in tags):
                    existing = None
            if existing and retry_key and existing.client_action_id:
                raise HTTPException(status_code=409, detail="This order is already marked Out")
            note_text = (body.metadata or {}).get("note") or (body.metadata or {}).get("titles")
            if note_text and not existing:
                await _shopify_append_note(order_gid, f"OUT: {note_text}", store_key, once=True)
            await _shopify_add_tag(order_gid, "out", store_key)
            await _shopify_remove_tag(order_gid, "pc", store_key)
            if not existing:
                await _record_user_action(
                    session, user_id=user.id, order_number=report.order_number if report else body.order_number,
                    order_gid=order_gid, store_key=store_key, action="out", metadata=body.metadata,
                    client_action_id=retry_key,
                )
            elif retry_key:
                existing.client_action_id = retry_key
            if report:
                tracking.resolve_wrong_item(report, "out", user)
        await _collection_changed("out", store_key, order_gid, user.id)
        return {"ok": True, "deduped": existing is not None}


    @app.post("/api/orders/{order_gid:path}/found")
    async def mark_found(
        order_gid: str,
        body: OrderActionBody,
        store: Optional[str] = None,
        user: User = Depends(get_current_user),
        session: AsyncSession = Depends(get_session),
    ):
        if not body.out_event_id:
            raise HTTPException(status_code=422, detail="Out event ID is required")
        store_key = _normalize_store(store or body.store)
        async with _collection_shopify_write(session, store_key, order_gid):
            out_event = await session.scalar(
                tracking.for_order(select(OrderEvent), store_key, order_gid)
                .where(OrderEvent.action == "out", OrderEvent.id == body.out_event_id)
            )
            if not out_event:
                raise HTTPException(status_code=404, detail="Out event not found")
            if user.id != out_event.user_id and user.role not in ("collector", "verificateur"):
                raise HTTPException(status_code=403, detail="Only the original user, a collector, or a Vérificateur can mark Found")
            retry_key = f"collection-found:{out_event.id}"
            if await session.scalar(select(OrderEvent.id).where(OrderEvent.client_action_id == retry_key)):
                return {"ok": True, "deduped": True}
            active_out = await session.scalar(tracking.for_order(tracking.active_out_events(), store_key, order_gid))
            if not active_out or active_out.id != out_event.id:
                raise HTTPException(status_code=409, detail="This Out event is no longer current")
            await _shopify_add_tag(order_gid, "pc", store_key)
            await _shopify_remove_tag(order_gid, "out", store_key)
            await _record_out_found(session, user, store_key, order_gid, out_event)
        await _collection_changed("found", store_key)
        return {"ok": True}
else:
    @app.post("/api/orders/{order_gid:path}/collected")
    @app.post("/api/orders/{order_gid:path}/out")
    async def collection_actions_unavailable(order_gid: str):
        raise HTTPException(status_code=503, detail="auth/db not configured")


class StatsRow(BaseModel):
    user_id: str
    email: Optional[str] = None
    name: Optional[str] = None
    day: str
    store: str
    collected: int
    out: int
    fulfilled: int = 0
    wrong_item: int = 0
    out_found: int = 0
    total: int


def _collection_stat_columns():
    return [
        func.sum(case((OrderEvent.action == action, 1), else_=0)).label(action)
        for action in tracking.COLLECTION_ACTIONS
    ]


if HAVE_AUTH_DB:
    @app.get("/api/admin/users/stats", response_model=Dict[str, Any])
    async def admin_user_stats(
        from_date: Optional[str] = Query(None, description="Inclusive start date (YYYY-MM-DD)"),
        to_date: Optional[str] = Query(None, description="Inclusive end date (YYYY-MM-DD)"),
        store: Optional[str] = Query(None, description="Optional store filter"),
        admin: User = Depends(require_admin),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        start_dt = _parse_date(from_date) or (datetime.now(timezone.utc) - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_dt = _parse_date(to_date) or datetime.now(timezone.utc)
        # make end inclusive by adding 1 day
        end_dt_inclusive = end_dt + timedelta(days=1)
        store_key = _normalize_store(store) if store else None

        stmt = (
            select(
                User.id,
                User.email,
                User.name,
                func.date(OrderEvent.created_at).label("day"),
                OrderEvent.store_key,
                *_collection_stat_columns(),
            )
            .join(OrderEvent, User.id == OrderEvent.user_id)
            .where(
                User.role == "collector",
                OrderEvent.action.in_(tracking.COLLECTION_ACTIONS),
                OrderEvent.created_at >= start_dt,
                OrderEvent.created_at < end_dt_inclusive,
            )
            .group_by(User.id, User.email, User.name, func.date(OrderEvent.created_at), OrderEvent.store_key)
            .order_by(func.date(OrderEvent.created_at).desc())
        )
        if store_key:
            stmt = stmt.where(OrderEvent.store_key == store_key)

        result = await session.execute(stmt)
        rows = []
        for uid, email, name, day_val, store_val, *counts in result.fetchall():
            day_str = day_val.isoformat() if hasattr(day_val, "isoformat") else str(day_val)
            metrics = dict(zip(tracking.COLLECTION_ACTIONS, map(int, counts)))
            rows.append(
                StatsRow(
                    user_id=uid,
                    email=email,
                    name=name,
                    day=day_str,
                    store=store_val,
                    **metrics,
                    total=sum(metrics[action] for action in ("collected", "out", "fulfilled")),
                ).model_dump()
            )

        summary = {}
        fields = (*tracking.COLLECTION_ACTIONS, "total")
        for r in rows:
            user_key = r["user_id"]
            if user_key not in summary:
                summary[user_key] = {"email": r["email"], "name": r["name"], **dict.fromkeys(fields, 0)}
            for field in fields:
                summary[user_key][field] += r[field]

        return {
            "ok": True,
            "rows": rows,
            "summary": summary,
            "from": start_dt.date().isoformat(),
            "to": end_dt.date().isoformat(),
            "store": store_key or "all",
        }
else:
    @app.get("/api/admin/users/stats", response_model=Dict[str, Any])
    async def admin_user_stats_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")


if HAVE_AUTH_DB:
    @app.get("/api/agent/my-stats", response_model=Dict[str, Any])
    async def agent_my_stats(
        from_date: Optional[str] = Query(None, description="Inclusive start date (YYYY-MM-DD)"),
        to_date: Optional[str] = Query(None, description="Inclusive end date (YYYY-MM-DD)"),
        store: Optional[str] = Query(None, description="Optional store filter"),
        user: User = Depends(get_current_user),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        start_dt = _parse_date(from_date) or (datetime.now(timezone.utc) - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_dt = _parse_date(to_date) or datetime.now(timezone.utc)
        end_dt_inclusive = end_dt + timedelta(days=1)
        store_key = _normalize_store(store) if store else None

        stmt = (
            select(
                func.date(OrderEvent.created_at).label("day"),
                OrderEvent.store_key,
                *_collection_stat_columns(),
            )
            .where(
                OrderEvent.user_id == user.id,
                OrderEvent.created_at >= start_dt,
                OrderEvent.created_at < end_dt_inclusive,
            )
            .group_by(func.date(OrderEvent.created_at), OrderEvent.store_key)
            .order_by(func.date(OrderEvent.created_at).desc())
        )
        if store_key:
            stmt = stmt.where(OrderEvent.store_key == store_key)

        result = await session.execute(stmt)
        rows: List[Dict[str, Any]] = []
        summary = dict.fromkeys((*tracking.COLLECTION_ACTIONS, "total"), 0)
        for day_val, store_val, *counts in result.fetchall():
            metrics = dict(zip(tracking.COLLECTION_ACTIONS, map(int, counts)))
            metrics["total"] = sum(metrics[action] for action in ("collected", "out", "fulfilled"))
            rows.append({
                "day": day_val.isoformat() if hasattr(day_val, "isoformat") else str(day_val),
                "store": store_val,
                **metrics,
            })
            for field in summary:
                summary[field] += metrics[field]

        return {
            "ok": True,
            "user": {"id": user.id, "email": user.email, "name": user.name, "role": user.role},
            "rows": rows,
            "summary": summary,
            "from": start_dt.date().isoformat(),
            "to": end_dt.date().isoformat(),
            "store": store_key or "all",
        }
else:
    @app.get("/api/agent/my-stats", response_model=Dict[str, Any])
    async def agent_my_stats_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")


if HAVE_AUTH_DB:
    @app.get("/api/agent/today-summary", response_model=Dict[str, Any])
    async def agent_today_summary(
        store: Optional[str] = Query(None, description="Optional store filter"),
        user: User = Depends(get_current_user),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        now_utc = datetime.now(timezone.utc)
        day_start = now_utc.replace(hour=0, minute=0, second=0, microsecond=0)
        day_end = day_start + timedelta(days=1)
        store_key = _normalize_store(store) if store else None

        stmt = (
            select(func.count())
            .select_from(OrderEvent)
            .where(
                OrderEvent.user_id == user.id,
                OrderEvent.action == "fulfilled",
                OrderEvent.created_at >= day_start,
                OrderEvent.created_at < day_end,
            )
        )
        if store_key:
            stmt = stmt.where(OrderEvent.store_key == store_key)
        fulfilled_today = int((await session.scalar(stmt)) or 0)

        return {
            "ok": True,
            "user": {"id": user.id, "email": user.email, "name": user.name, "role": user.role},
            "store": store_key or "all",
            "day": day_start.date().isoformat(),
            "fulfilled_today": fulfilled_today,
        }
else:
    @app.get("/api/agent/today-summary", response_model=Dict[str, Any])
    async def agent_today_summary_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")


# ---------- Admin: OUT orders details ----------
if HAVE_AUTH_DB:
    @app.get("/api/admin/wrong-item-events")
    async def admin_wrong_item_events(
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
        store: Optional[str] = None,
        admin: User = Depends(require_admin),
        session: AsyncSession = Depends(get_session),
    ):
        now = datetime.now(timezone.utc)
        start = _parse_date(from_date) or (now - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end = _parse_date(to_date) or now
        statement = tracking.with_event_user(tracking.wrong_items()).where(
            OrderEvent.created_at >= start, OrderEvent.created_at < end + timedelta(days=1)
        )
        if store:
            statement = statement.where(OrderEvent.store_key == _normalize_store(store))
        result = await session.execute(statement.order_by(OrderEvent.created_at.desc(), OrderEvent.id.desc()))
        rows = []
        for report, uid, name, email in result.all():
            metadata = report.event_metadata or {}
            rows.append({
                "id": report.id,
                "order_number": report.order_number,
                "order_gid": report.order_gid,
                "store": report.store_key,
                "created_at": tracking.utc_iso(report.created_at),
                "status": metadata.get("status", "open"),
                "resolved_at": metadata.get("resolved_at"),
                "user": {"id": uid, "name": name, "email": email} if report.action == "wrong_item" else None,
            })
        return {"ok": True, "rows": rows}


    @app.get("/api/admin/out-events", response_model=Dict[str, Any])
    async def admin_out_events(
        from_date: Optional[str] = Query(None, description="Inclusive start date (YYYY-MM-DD)"),
        to_date: Optional[str] = Query(None, description="Inclusive end date (YYYY-MM-DD)"),
        store: Optional[str] = Query(None, description="Optional store filter"),
        admin: User = Depends(require_admin),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        start_dt = _parse_date(from_date) or (datetime.now(timezone.utc) - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_dt = _parse_date(to_date) or datetime.now(timezone.utc)
        end_dt_inclusive = end_dt + timedelta(days=1)
        store_key = _normalize_store(store) if store else None

        stmt = (
            select(
                OrderEvent.order_number,
                OrderEvent.order_gid,
                OrderEvent.store_key,
                OrderEvent.created_at,
                OrderEvent.event_metadata,
                User.email,
                User.name,
                User.id,
            )
            .join(User, User.id == OrderEvent.user_id)
            .where(
                User.role == "collector",
                OrderEvent.action == "out",
                OrderEvent.created_at >= start_dt,
                OrderEvent.created_at < end_dt_inclusive,
            )
            .order_by(OrderEvent.created_at.desc())
        )
        if store_key:
            stmt = stmt.where(OrderEvent.store_key == store_key)

        result = await session.execute(stmt)
        out_rows: List[Dict[str, Any]] = []
        for order_number, order_gid, store_val, created_at, meta, email, name, uid in result.fetchall():
            titles = None
            try:
                titles = (meta or {}).get("titles")
            except Exception:
                titles = None
            out_rows.append(
                {
                    "order_number": order_number,
                    "order_gid": order_gid,
                    "store": store_val,
                    "created_at": created_at.isoformat() if hasattr(created_at, "isoformat") else str(created_at),
                    "titles": titles,
                    "user": {"id": uid, "email": email, "name": name},
                }
            )

        return {"ok": True, "rows": out_rows, "from": start_dt.date().isoformat(), "to": end_dt.date().isoformat(), "store": store_key or "all"}

    @app.get("/api/admin/order-events", response_model=Dict[str, Any])
    async def admin_order_events(
        order_number: str = Query(..., description="Order number to search (e.g. 1001 or #1001)"),
        admin: User = Depends(require_admin),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        """Look up who collected or fulfilled an order by order number."""
        norm = (order_number or "").strip().lstrip("#")
        if not norm:
            return {"ok": True, "order_number": order_number, "rows": [], "message": "Enter an order number"}

        matching_order_gids = set()
        for store_key in await known_store_labels():
            gid = await _find_order_gid_by_number(norm, store_key)
            if gid:
                matching_order_gids.add(gid)

        match_clause = OrderEvent.order_number == norm
        if matching_order_gids:
            match_clause = or_(
                OrderEvent.order_number == norm,
                OrderEvent.order_gid.in_(matching_order_gids),
                OrderEvent.event_metadata["order_gid"].as_string().in_(matching_order_gids),
            )

        stmt = (
            select(
                OrderEvent.order_number,
                OrderEvent.order_gid,
                OrderEvent.store_key,
                OrderEvent.action,
                OrderEvent.event_metadata,
                OrderEvent.created_at,
                User.email,
                User.name,
                User.id,
            )
            .join(User, User.id == OrderEvent.user_id)
            .where(match_clause)
            .order_by(OrderEvent.created_at.desc())
        )
        result = await session.execute(stmt)
        rows: List[Dict[str, Any]] = []
        for ord_num, ord_gid, store_val, action_val, metadata, created_at, email, name, uid in result.fetchall():
            rows.append(
                {
                    "order_number": ord_num,
                    "order_gid": ord_gid,
                    "store": store_val,
                    "action": action_val,
                    "metadata": metadata or {},
                    "created_at": created_at.isoformat() if hasattr(created_at, "isoformat") else str(created_at),
                    "user": {"id": uid, "email": email, "name": name},
                }
            )
        return {"ok": True, "order_number": norm, "rows": rows}
else:
    @app.get("/api/admin/out-events", response_model=Dict[str, Any])
    async def admin_out_events_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")

    @app.get("/api/admin/order-events", response_model=Dict[str, Any])
    async def admin_order_events_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")


# ---------- Admin: Return Scan Analytics ----------
if HAVE_AUTH_DB:
    @app.get("/api/admin/return-scan-stats")
    async def admin_return_scan_stats(
        from_date: Optional[str] = Query(None, description="Inclusive start date (YYYY-MM-DD)"),
        to_date: Optional[str] = Query(None, description="Inclusive end date (YYYY-MM-DD)"),
        admin: User = Depends(require_admin),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        """Aggregated return scan counts per user."""
        start_dt = _parse_date(from_date) or (datetime.now(timezone.utc) - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_dt = _parse_date(to_date) or datetime.now(timezone.utc)
        end_dt_inclusive = end_dt + timedelta(days=1)

        from sqlalchemy.orm import selectinload  # local import to avoid top-level issues

        stmt = (
            select(
                User.id,
                User.email,
                User.name,
                func.date(ReturnScan.ts).label("day"),
                func.count(ReturnScan.id).label("scan_count"),
            )
            .join(ReturnScan, User.id == ReturnScan.user_id)
            .where(ReturnScan.ts >= start_dt, ReturnScan.ts < end_dt_inclusive)
            .group_by(User.id, User.email, User.name, func.date(ReturnScan.ts))
            .order_by(func.date(ReturnScan.ts).desc())
        )
        result = await session.execute(stmt)
        rows = []
        summary: Dict[str, Any] = {}
        for uid, email, name, day_val, scan_count in result.fetchall():
            day_str = day_val.isoformat() if hasattr(day_val, "isoformat") else str(day_val)
            count_int = int(scan_count or 0)
            rows.append({
                "user_id": uid,
                "email": email,
                "name": name,
                "day": day_str,
                "return_scans": count_int,
            })
            if uid not in summary:
                summary[uid] = {"email": email, "name": name, "return_scans": 0}
            summary[uid]["return_scans"] += count_int

        return {"ok": True, "rows": rows, "summary": summary}

    @app.get("/api/admin/return-scan-events")
    async def admin_return_scan_events(
        from_date: Optional[str] = Query(None, description="Inclusive start date (YYYY-MM-DD)"),
        to_date: Optional[str] = Query(None, description="Inclusive end date (YYYY-MM-DD)"),
        admin: User = Depends(require_admin),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        """Detailed return scan event list with user info."""
        start_dt = _parse_date(from_date) or (datetime.now(timezone.utc) - timedelta(days=6)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_dt = _parse_date(to_date) or datetime.now(timezone.utc)
        end_dt_inclusive = end_dt + timedelta(days=1)

        from sqlalchemy.orm import selectinload

        stmt = (
            select(ReturnScan)
            .options(selectinload(ReturnScan.user))
            .where(ReturnScan.ts >= start_dt, ReturnScan.ts < end_dt_inclusive)
            .order_by(ReturnScan.ts.desc())
            .limit(500)
        )
        result = await session.execute(stmt)
        scans = result.scalars().all()
        rows = []
        for s in scans:
            rows.append({
                "id": s.id,
                "ts": s.ts.isoformat() if s.ts else "",
                "order_name": s.order_name or "",
                "store": s.store or "",
                "fulfillment": s.fulfillment or "",
                "financial": s.financial or "",
                "status": s.status or "",
                "result": s.result or "",
                "user": {
                    "id": s.user.id if s.user else "",
                    "email": s.user.email if s.user else "",
                    "name": s.user.name if s.user else "",
                },
            })
        return {"ok": True, "rows": rows}
else:
    @app.get("/api/admin/return-scan-stats")
    async def admin_return_scan_stats_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")

    @app.get("/api/admin/return-scan-events")
    async def admin_return_scan_events_unavailable():
        raise HTTPException(status_code=503, detail="auth/db not configured")


# ---------- Fulfillment (fulfill all remaining quantities) ----------
class FulfillSelectionItem(BaseModel):
    id: str
    quantity: int

class FulfillSelectionGroup(BaseModel):
    fulfillmentOrderId: str
    fulfillmentOrderLineItems: List[FulfillSelectionItem]

class LinkedFulfillOrder(BaseModel):
    order_gid: str
    order_number: str
    store: str = "irranova"
    lineItemsByFulfillmentOrder: Optional[List[FulfillSelectionGroup]] = None
    cash_amount: Optional[float] = None
    description: Optional[str] = None

class ExchangeOrderLink(BaseModel):
    order_number: str = Field(min_length=1, max_length=64)
    store: Optional[str] = None
    order_gid: Optional[str] = None
    returned_items: Optional[str] = None


class FulfillRequest(BaseModel):
    lineItemsByFulfillmentOrder: Optional[List[FulfillSelectionGroup]] = None
    notifyCustomer: Optional[bool] = False
    order_number: Optional[str] = None
    linked_orders: Optional[List[LinkedFulfillOrder]] = None
    combined_cash_amount: Optional[float] = None
    exchange_order: Optional[ExchangeOrderLink] = None


class ExchangeLinkRequest(BaseModel):
    primary_store: str = "irrakids"
    primary_order_number: Optional[str] = None
    delivery_order_id: Optional[int] = None
    exchange_order_number: str = Field(min_length=1, max_length=64)
    exchange_store: Optional[str] = None
    returned_items: Optional[str] = None


class CrossStoreLinkRequest(BaseModel):
    primary_store: str = "irrakids"
    primary_order_number: str = Field(min_length=1, max_length=64)
    delivery_order_id: Optional[int] = None
    linked_orders: List[LinkedFulfillOrder] = Field(min_length=1)
    combined_cash_amount: Optional[float] = None
    fulfill_linked: bool = True
    price_reason: Optional[str] = None


def _build_delivery_linked_payloads(linked_items: List[LinkedFulfillOrder]) -> List[Dict[str, Any]]:
    from .delivery_sync import merchant_id_for_store

    out: List[Dict[str, Any]] = []
    for item in linked_items:
        l_store = _normalize_store(item.store or "irranova")
        shop_domain = ""
        try:
            domain, _tok, _key = resolve_store_settings(l_store)
            shop_domain = (domain or "").strip().lower()
        except Exception:
            shop_domain = ""
        num = str(item.order_number or "").strip().lstrip("#")
        if not num:
            continue
        entry: Dict[str, Any] = {
            "order_number": num,
            "order_gid": item.order_gid,
            "store": l_store,
            "linked_merchant_id": merchant_id_for_store(l_store),
            "shopify_shop_domain": shop_domain or None,
            "cash_amount": item.cash_amount,
            "description": item.description,
        }
        out.append(entry)
    return out

@app.post("/api/orders/{order_gid:path}/fulfill")
async def fulfill_order(
    order_gid: str,
    body: FulfillRequest,
    store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
    _user: User = Depends(get_current_user),  # type: ignore
):
    # 1) Build the fulfillment groups. If the client already sent exact
    # fulfillment-order line item selections, avoid a duplicate Shopify read.
    groups_payload: List[Dict[str, Any]] = []
    if body and body.lineItemsByFulfillmentOrder:
        for g in (body.lineItemsByFulfillmentOrder or []):
            try:
                groups_payload.append({
                    "fulfillmentOrderId": g.fulfillmentOrderId,
                    "fulfillmentOrderLineItems": [{"id": it.id, "quantity": int(it.quantity)} for it in (g.fulfillmentOrderLineItems or []) if int(it.quantity) > 0],
                })
            except Exception:
                continue
        groups_payload = [g for g in groups_payload if g.get("fulfillmentOrderLineItems")]
        if not groups_payload:
            return {"ok": False, "errors": [{"message": "No valid selections provided"}]}
    else:
        # No explicit selections: fetch fulfillment orders for the order and gather remaining quantities.
        q = """
        query GetFO($id: ID!) {
          order(id: $id) {
            id
            fulfillmentOrders(first: 50) {
              nodes {
                id
                status
                lineItems(first: 100) {
                  nodes {
                    id
                    remainingQuantity
                    lineItem {
                      id
                      sku
                      variant { id title }
                    }
                  }
                }
              }
            }
          }
        }
        """
        data = await shopify_graphql(q, {"id": order_gid}, store=store)
        order_node = data.get("order") or {}
        fo_nodes = ((order_node.get("fulfillmentOrders") or {}).get("nodes")) or []
        if not fo_nodes:
            try:
                sk = _normalize_store(store)
                if HAVE_AUTH_DB and SessionLocal is not None and (_oauth_all_stores_enabled() or sk in _oauth_enabled_stores()):
                    async with SessionLocal() as db:  # type: ignore[misc]
                        rec = await get_shopify_oauth_record(db, sk)  # type: ignore[arg-type]
                        scopes_raw = str((rec or {}).get("scopes") or "")
                        scopes = {s.strip() for s in scopes_raw.split(",") if s.strip()}
                        required_read_scopes = {
                            "read_assigned_fulfillment_orders",
                            "read_merchant_managed_fulfillment_orders",
                            "read_third_party_fulfillment_orders",
                        }
                        if scopes and not (scopes & required_read_scopes):
                            return {
                                "ok": True,
                                "fulfilled": False,
                                "reason": "missing_read_fulfillment_scope",
                                "missing_any_of": sorted(required_read_scopes),
                                "granted_scopes": sorted(scopes),
                            }
            except Exception:
                pass
            return {"ok": True, "fulfilled": False, "reason": "no_fulfillment_orders"}
        for fo in fo_nodes:
            try:
                fo_id = fo.get("id")
                items: List[Dict[str, Any]] = []
                for li in ((fo.get("lineItems") or {}).get("nodes") or []):
                    rem = int(li.get("remainingQuantity") or 0)
                    if rem > 0:
                        items.append({"id": li.get("id"), "quantity": rem})
                if items:
                    groups_payload.append({"fulfillmentOrderId": fo_id, "fulfillmentOrderLineItems": items})
            except Exception:
                continue
        if not groups_payload:
            return {"ok": True, "fulfilled": False, "reason": "no_remaining"}
    # 2) Create fulfillment for all remaining quantities
    mutation = """
    mutation Fulfill($fulfillment: FulfillmentV2Input!) {
      fulfillmentCreateV2(fulfillment: $fulfillment) {
        fulfillment { id status }
        userErrors { field message }
      }
    }
    """
    payload = {
        "lineItemsByFulfillmentOrder": groups_payload,
        "notifyCustomer": bool(getattr(body, "notifyCustomer", False) if body else False),
    }
    resp = await shopify_graphql(mutation, {"fulfillment": payload}, store=store)
    res = (resp.get("fulfillmentCreateV2") or {})
    ues = res.get("userErrors") or []
    if ues:
        # Return errors but 200 to surface in UI
        return {"ok": False, "errors": ues}
    # Notify clients best-effort
    try:
        await manager.broadcast({"type": "order.fulfilled", "id": order_gid})
    except Exception:
        pass
    return {"ok": True, "fulfilled": True, "result": res}

if HAVE_AUTH_DB:
    @app.post("/api/orders/{order_gid:path}/fulfill-tracked")
    async def fulfill_order_tracked(
        order_gid: str,
        body: FulfillRequest,
        response: Response,
        store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
        user: User = Depends(get_current_user),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        # Server-Timing makes each step visible in the browser's Network tab,
        # so a slow fulfill can be attributed without server log access.
        timings: List[tuple[str, float]] = []
        mark = _time_mod.perf_counter()

        def _lap(name: str) -> None:
            nonlocal mark
            now = _time_mod.perf_counter()
            timings.append((name, (now - mark) * 1000.0))
            mark = now
            response.headers["Server-Timing"] = ", ".join(f"{n};dur={d:.0f}" for n, d in timings)

        store_key = _normalize_store(store)
        linked_inputs = list(getattr(body, "linked_orders", None) or [])
        exchange_input = getattr(body, "exchange_order", None)
        combined_cash_amount = getattr(body, "combined_cash_amount", None)
        primary_order_num = (getattr(body, "order_number", None) or "").strip().lstrip("#") or None
        delivery_linked_payloads: List[Dict[str, Any]] = []
        prelink_res: Optional[Dict[str, Any]] = None

        if linked_inputs:
            if store_key != "irrakids":
                raise HTTPException(
                    status_code=400,
                    detail="Combined cross-store fulfillment must use Irrakids as the primary order.",
                )
            if not primary_order_num:
                raise HTTPException(
                    status_code=400,
                    detail="Primary Irrakids order_number is required for combined fulfillment.",
                )
            delivery_linked_payloads = _build_delivery_linked_payloads(linked_inputs)
            if not delivery_linked_payloads:
                raise HTTPException(status_code=400, detail="No valid linked orders provided.")
            from .delivery_sync import link_orders_in_delivery

            # Pre-link BEFORE fulfilling the secondary Shopify store so Delivery
            # immediately suppresses Irranova's webhook instead of creating a
            # duplicate queue row / second parcel.
            prelink_res = await link_orders_in_delivery(
                delivery_url=DELVERY_BACKEND_URL,
                admin_token=DELVERY_ADMIN_TOKEN,
                primary_store=store_key,
                primary_order_number=primary_order_num,
                linked_orders=delivery_linked_payloads,
                combined_cash_amount=combined_cash_amount,
                price_reason="Combined cross-store fulfillment from Order Lookup",
                client_factory=_shared_delivery_http_client,
            )
            _lap("prelink")
            if not prelink_res.get("ok"):
                err_msg = prelink_res.get("detail") or prelink_res.get("reason") or "Failed to link orders in Delivery"
                return {"ok": False, "errors": [{"message": str(err_msg)}], "link_result": prelink_res}

        async with _collection_shopify_write(session, store_key, order_gid):
            pending = await session.scalar(tracking.for_order(tracking.pending_wrong_items(), store_key, order_gid))
            result = await fulfill_order(order_gid=order_gid, body=body, store=store_key)
            if pending is not None and (result or {}).get("ok") and result.get("fulfilled") is not False:
                await _resolve_wrong_item_as_corrected(session, user, store_key, order_gid, pending)
        _lap("shopify")
        if not bool((result or {}).get("ok")):
            return result
        if (result or {}).get("fulfilled") is False:
            return result
        if pending is not None:
            await _collection_changed("corrected", store_key)

        # Fulfill each linked secondary-store order (e.g. Irranova) on Shopify
        # WITHOUT pushing it to Delivery intake (the primary Irrakids parcel carries both).
        linked_results: List[Dict[str, Any]] = []
        for l_item in linked_inputs:
            l_store = _normalize_store(l_item.store or "irranova")
            l_num = str(l_item.order_number or "").strip().lstrip("#")
            l_req = FulfillRequest(
                lineItemsByFulfillmentOrder=l_item.lineItemsByFulfillmentOrder,
                notifyCustomer=bool(getattr(body, "notifyCustomer", False)),
                order_number=l_num or None,
            )
            async with _collection_shopify_write(session, l_store, l_item.order_gid):
                l_pending = await session.scalar(
                    tracking.for_order(tracking.pending_wrong_items(), l_store, l_item.order_gid)
                )
                l_res = await fulfill_order(order_gid=l_item.order_gid, body=l_req, store=l_store)
                if l_pending is not None and (l_res or {}).get("ok") and l_res.get("fulfilled") is not False:
                    await _resolve_wrong_item_as_corrected(session, user, l_store, l_item.order_gid, l_pending)
            already_fulfilled = bool((l_res or {}).get("fulfilled") is False and (l_res or {}).get("reason") == "no_remaining")
            l_ok = bool((l_res or {}).get("ok")) and ((l_res or {}).get("fulfilled") is not False or already_fulfilled)
            if l_pending is not None and l_ok and not already_fulfilled:
                await _collection_changed("corrected", l_store)
            linked_results.append({
                "store": l_store,
                "order_number": l_num,
                "order_gid": l_item.order_gid,
                "ok": l_ok,
                "already_fulfilled": already_fulfilled,
                "reason": (l_res or {}).get("reason"),
                "errors": (l_res or {}).get("errors"),
            })
            if l_ok and not already_fulfilled:
                await _record_user_action(
                    session,
                    user_id=user.id,
                    order_number=l_num or None,
                    order_gid=None,
                    store_key=l_store,
                    action="fulfilled",
                    metadata={
                        "source": "order_lookup",
                        "order_gid": l_item.order_gid,
                        "combined_primary_store": store_key,
                        "combined_primary_order": primary_order_num,
                    },
                )
        if linked_inputs:
            _lap("shopify_linked")

        # Record fulfillment per agent.
        # We intentionally store order_gid as None for this action to avoid
        # collision with legacy global unique keys that are not per-user.
        primary_meta: Dict[str, Any] = {"source": "order_lookup", "order_gid": order_gid}
        if delivery_linked_payloads:
            primary_meta["linked_orders"] = [
                {"store": x["store"], "order_number": x["order_number"]}
                for x in delivery_linked_payloads
            ]
        if exchange_input is not None:
            ex_num_clean = str(exchange_input.order_number or "").strip().lstrip("#")
            if ex_num_clean:
                primary_meta["exchange_order"] = {
                    "order_number": ex_num_clean,
                    "store": _normalize_store(exchange_input.store or store_key),
                    "returned_items": (exchange_input.returned_items or "").strip() or None,
                }
        await _record_user_action(
            session,
            user_id=user.id,
            order_number=primary_order_num,
            order_gid=None,
            store_key=store_key,
            action="fulfilled",
            metadata=primary_meta,
        )
        try:
            await session.commit()
        except IntegrityError:
            try:
                await session.rollback()
            except Exception:
                pass
            return {"ok": False, "errors": [{"message": "Failed to persist fulfillment analytics"}], "result": (result or {}).get("result")}
        _lap("analytics")

        # Do not wait for Shopify's webhook delivery, which can take minutes.
        # Delivery's backfill path is idempotent and reads the authoritative
        # Shopify order, so overlapping webhooks remain safe.
        delivery_sync = None
        delivery_label = None
        final_link_res = prelink_res
        exchange_res = None
        try:
            from .delivery_sync import (
                link_orders_in_delivery,
                prepare_delivery_label,
                set_exchange_order_in_delivery,
                sync_fulfilled_order_to_delivery,
            )

            delivery_sync = await sync_fulfilled_order_to_delivery(
                delivery_url=DELVERY_BACKEND_URL,
                admin_token=DELVERY_ADMIN_TOKEN,
                store_key=store_key,
                order_number=getattr(body, "order_number", None),
                client_factory=_shared_delivery_http_client,
            )
            _lap("delivery")
            # Create the delivery order and attach its envoy note here, next to
            # Delivery, instead of from the browser one round trip at a time.
            if (delivery_sync or {}).get("ok"):
                delivery_label = await prepare_delivery_label(
                    delivery_url=DELVERY_BACKEND_URL,
                    admin_token=DELVERY_ADMIN_TOKEN,
                    store_key=store_key,
                    order_number=getattr(body, "order_number", None),
                    client_factory=_shared_delivery_http_client,
                )
                _lap("label")
                if delivery_linked_payloads and (delivery_label or {}).get("deliveryOrderId"):
                    final_link_res = await link_orders_in_delivery(
                        delivery_url=DELVERY_BACKEND_URL,
                        admin_token=DELVERY_ADMIN_TOKEN,
                        primary_store=store_key,
                        primary_order_number=primary_order_num or "",
                        delivery_order_id=int(delivery_label["deliveryOrderId"]),
                        linked_orders=delivery_linked_payloads,
                        combined_cash_amount=combined_cash_amount,
                        price_reason="Combined cross-store fulfillment from Order Lookup",
                        client_factory=_shared_delivery_http_client,
                    )
                    if final_link_res.get("ok"):
                        delivery_label["displayOrderName"] = final_link_res.get("displayOrderName")
                        delivery_label["linkedOrders"] = final_link_res.get("linkedOrders")
                        delivery_label["linkedOrderNames"] = final_link_res.get("linkedOrderNames")
                        delivery_label["cashAmount"] = final_link_res.get("cashAmount")
                    _lap("link_attach")
                if exchange_input is not None:
                    ex_num_clean = str(exchange_input.order_number or "").strip().lstrip("#")
                    if ex_num_clean:
                        ex_store_clean = _normalize_store(exchange_input.store or store_key)
                        exchange_res = await set_exchange_order_in_delivery(
                            delivery_url=DELVERY_BACKEND_URL,
                            admin_token=DELVERY_ADMIN_TOKEN,
                            primary_store=store_key,
                            primary_order_number=primary_order_num,
                            delivery_order_id=(
                                int(delivery_label["deliveryOrderId"])
                                if (delivery_label or {}).get("deliveryOrderId")
                                else None
                            ),
                            exchange_order_number=ex_num_clean,
                            exchange_store=ex_store_clean,
                            returned_items=exchange_input.returned_items,
                            actor_name=getattr(user, "name", None) or getattr(user, "email", None) or "order_lookup",
                            client_factory=_shared_delivery_http_client,
                        )
                        if exchange_res.get("ok") and isinstance(delivery_label, dict):
                            delivery_label["exchangeForOrderName"] = exchange_res.get("exchangeForOrderName") or f"#{ex_num_clean}"
                            delivery_label["exchangeForStore"] = exchange_res.get("exchangeForStore") or ex_store_clean
                        _lap("exchange_attach")
        except Exception as exc:
            logger.warning(
                "Immediate Delivery intake failed after Shopify fulfillment",
                extra={"store": store_key, "error_type": type(exc).__name__},
            )
        if not (delivery_sync or {}).get("ok"):
            # Shopify's own webhook may still deliver it. If it never does, this
            # keeps the order on the "not sent to Delivery" list, instead of only
            # in a side-queue card that a reload discards.
            try:
                await _record_user_action(
                    session,
                    user_id=user.id,
                    order_number=primary_order_num,
                    order_gid=None,
                    store_key=store_key,
                    action="delivery_intake_failed",
                    metadata={"order_gid": order_gid, "reason": (delivery_sync or {}).get("reason") or "exception"},
                )
                await session.commit()
            except Exception:
                try:
                    await session.rollback()
                except Exception:
                    pass
                logger.exception("Failed to record Delivery intake failure")
        print(
            "[FULFILL] timings order=%s store=%s %s delivery_ok=%s label=%s linked=%d"
            % (
                primary_order_num or "-",
                store_key,
                " ".join(f"{n}={d:.0f}ms" for n, d in timings),
                bool((delivery_sync or {}).get("ok")),
                "ok" if (delivery_label or {}).get("ok") else ((delivery_label or {}).get("reason") or "skipped"),
                len(delivery_linked_payloads),
            )
        )

        payload_out: Dict[str, Any] = {
            "ok": True,
            "result": (result or {}).get("result"),
            "delivery_sync": delivery_sync,
            "delivery_label": delivery_label,
        }
        if linked_inputs:
            payload_out["linked_results"] = linked_results
            payload_out["link_result"] = final_link_res
        if exchange_input is not None:
            payload_out["exchange_result"] = exchange_res
        return payload_out


    @app.post("/api/delivery-cross-store/link")
    async def delivery_cross_store_link(
        body: CrossStoreLinkRequest,
        user: User = Depends(get_current_user),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        """Link secondary store order(s) onto a primary Irrakids order (and optionally fulfill them)."""
        primary_store = _normalize_store(body.primary_store or "irrakids")
        if primary_store != "irrakids":
            raise HTTPException(
                status_code=400,
                detail="Combined cross-store fulfillment must use Irrakids as the primary order.",
            )
        primary_num = str(body.primary_order_number or "").strip().lstrip("#")
        if not primary_num:
            raise HTTPException(status_code=400, detail="primary_order_number is required")

        delivery_linked_payloads = _build_delivery_linked_payloads(body.linked_orders)
        if not delivery_linked_payloads:
            raise HTTPException(status_code=400, detail="No valid linked orders provided.")

        from .delivery_sync import link_orders_in_delivery

        link_res = await link_orders_in_delivery(
            delivery_url=DELVERY_BACKEND_URL,
            admin_token=DELVERY_ADMIN_TOKEN,
            primary_store=primary_store,
            primary_order_number=primary_num,
            delivery_order_id=body.delivery_order_id,
            linked_orders=delivery_linked_payloads,
            combined_cash_amount=body.combined_cash_amount,
            price_reason=body.price_reason or "Combined cross-store link from Order Lookup",
            client_factory=_shared_delivery_http_client,
        )
        if not link_res.get("ok"):
            status_code = int(link_res.get("status") or 502)
            raise HTTPException(
                status_code=status_code if 400 <= status_code < 600 else 502,
                detail=str(link_res.get("detail") or link_res.get("reason") or "Failed to link orders in Delivery"),
            )

        linked_results: List[Dict[str, Any]] = []
        if body.fulfill_linked:
            for l_item in body.linked_orders:
                l_store = _normalize_store(l_item.store or "irranova")
                l_num = str(l_item.order_number or "").strip().lstrip("#")
                l_req = FulfillRequest(
                    lineItemsByFulfillmentOrder=l_item.lineItemsByFulfillmentOrder,
                    notifyCustomer=False,
                    order_number=l_num or None,
                )
                async with _collection_shopify_write(session, l_store, l_item.order_gid):
                    l_pending = await session.scalar(
                        tracking.for_order(tracking.pending_wrong_items(), l_store, l_item.order_gid)
                    )
                    l_res = await fulfill_order(order_gid=l_item.order_gid, body=l_req, store=l_store)
                    if l_pending is not None and (l_res or {}).get("ok") and l_res.get("fulfilled") is not False:
                        await _resolve_wrong_item_as_corrected(session, user, l_store, l_item.order_gid, l_pending)
                already_fulfilled = bool((l_res or {}).get("fulfilled") is False and (l_res or {}).get("reason") == "no_remaining")
                l_ok = bool((l_res or {}).get("ok")) and ((l_res or {}).get("fulfilled") is not False or already_fulfilled)
                if l_pending is not None and l_ok and not already_fulfilled:
                    await _collection_changed("corrected", l_store)
                linked_results.append({
                    "store": l_store,
                    "order_number": l_num,
                    "order_gid": l_item.order_gid,
                    "ok": l_ok,
                    "already_fulfilled": already_fulfilled,
                    "reason": (l_res or {}).get("reason"),
                    "errors": (l_res or {}).get("errors"),
                })
                if l_ok and not already_fulfilled:
                    await _record_user_action(
                        session,
                        user_id=user.id,
                        order_number=l_num or None,
                        order_gid=None,
                        store_key=l_store,
                        action="fulfilled",
                        metadata={
                            "source": "order_lookup",
                            "order_gid": l_item.order_gid,
                            "combined_primary_store": primary_store,
                            "combined_primary_order": primary_num,
                        },
                    )
            try:
                await session.commit()
            except Exception:
                try:
                    await session.rollback()
                except Exception:
                    pass

        return {
            "ok": True,
            "link": link_res,
            "linked_results": linked_results,
        }

    @app.post("/api/delivery-exchange/link")
    async def delivery_exchange_link(
        body: ExchangeLinkRequest,
        user: User = Depends(get_current_user),  # type: ignore
    ):
        """Attach an exchanged old order number onto an order (or queue row) in Delivery."""
        primary_store = _normalize_store(body.primary_store or "irrakids")
        ex_num = str(body.exchange_order_number or "").strip().lstrip("#")
        if not ex_num:
            raise HTTPException(status_code=400, detail="exchange_order_number is required")
        ex_store = _normalize_store(body.exchange_store or primary_store) if body.exchange_store else None
        from .delivery_sync import set_exchange_order_in_delivery

        res = await set_exchange_order_in_delivery(
            delivery_url=DELVERY_BACKEND_URL,
            admin_token=DELVERY_ADMIN_TOKEN,
            primary_store=primary_store,
            primary_order_number=body.primary_order_number,
            delivery_order_id=body.delivery_order_id,
            exchange_order_number=ex_num,
            exchange_store=ex_store,
            returned_items=body.returned_items,
            actor_name=getattr(user, "name", None) or getattr(user, "email", None) or "order_lookup",
            client_factory=_shared_delivery_http_client,
        )
        if not res.get("ok"):
            status_code = int(res.get("status") or 502)
            raise HTTPException(
                status_code=status_code if 400 <= status_code < 600 else 502,
                detail=str(res.get("detail") or res.get("reason") or "Failed to link exchange order in Delivery"),
            )
        return {"ok": True, "exchange": res}

@app.get("/api/orders/{order_gid:path}/fulfillment-orders")
async def get_fulfillment_orders(
    order_gid: str,
    store: Optional[str] = Query(None, description="Select store: 'irrakids' or 'irranova'"),
    _user: User = Depends(get_current_user),  # type: ignore
):
    q = """
    query GetFO($id: ID!) {
      order(id: $id) {
        id
        fulfillmentOrders(first: 50) {
          nodes {
            id
            status
            lineItems(first: 100) {
              nodes {
                id
                remainingQuantity
                lineItem {
                  id
                  sku
                  variant { id title }
                }
              }
            }
          }
        }
      }
    }
    """
    data = await shopify_graphql(q, {"id": order_gid}, store=store)
    order_node = data.get("order") or {}
    fo_nodes = ((order_node.get("fulfillmentOrders") or {}).get("nodes")) or []
    out: List[Dict[str, Any]] = []
    for fo in fo_nodes:
        items = []
        for li in ((fo.get("lineItems") or {}).get("nodes") or []):
            try:
                itm = {
                    "id": li.get("id"),
                    "remainingQuantity": int(li.get("remainingQuantity") or 0),
                    "sku": (((li.get("lineItem") or {}) or {}).get("sku")),
                    "variantId": ((((li.get("lineItem") or {}) or {}).get("variant") or {}) or {}).get("id"),
                    "title": ((((li.get("lineItem") or {}) or {}).get("variant") or {}) or {}).get("title"),
                }
                items.append(itm)
            except Exception:
                continue
        out.append({"id": fo.get("id"), "status": fo.get("status"), "lineItems": items})
    return {"ok": True, "fulfillmentOrders": out}


# ---------- Invoice file parsing ----------
from .invoice_parser import extract_pages_text, parse_invoice_from_pages, parse_invoice_spreadsheet, validate_invoice
from .invoice_routing import choose_shopify_candidate, merchant_code_prefix, resolve_row_store, sanitize_rules

@app.post("/api/invoices/parse-pdf", response_model=Dict[str, Any])
async def invoice_parse_pdf(
    files: List[UploadFile] = File(..., description="One or more PDF, HTML/XLS, or CSV invoice files"),
    include_lookup: bool = True,
    admin: User = Depends(require_admin),  # type: ignore
):
    """
    Upload one or more delivery-company invoice files.
    Known PDF layouts and spreadsheet exports are parsed deterministically;
    unknown PDF layouts use the LLM fallback.
    Then all extracted order numbers are looked up in Shopify.
    Returns combined parse + lookup results.
    """
    docs: List[Dict[str, Any]] = []

    for f in (files or []):
        if not f.filename:
            continue
        try:
            raw_bytes = await f.read()
            if not raw_bytes:
                docs.append({"fileName": f.filename, "error": "Empty file", "rows": []})
                continue

            try:
                suffix = os.path.splitext(f.filename)[1].lower()
                is_pdf = suffix == ".pdf" or raw_bytes.startswith(b"%PDF")
                if is_pdf:
                    pages = await asyncio.to_thread(extract_pages_text, raw_bytes)
                    if not pages:
                        raise ValueError("No text found in PDF")
                    parsed = await parse_invoice_from_pages(pages)
                elif suffix in {".xls", ".csv", ".tsv"}:
                    parsed = validate_invoice(await asyncio.to_thread(parse_invoice_spreadsheet, raw_bytes, f.filename))
                else:
                    raise ValueError("Unsupported invoice file type; use PDF, HTML .xls, CSV, or TSV")
            except Exception as e:
                docs.append({"fileName": f.filename, "error": f"Invoice parsing failed: {e}", "rows": []})
                continue

            doc = {
                "fileName": f.filename,
                "company": parsed.get("company", "Unknown"),
                "merchant": parsed.get("merchant"),
                "invoiceNumber": parsed.get("invoiceNumber"),
                "invoiceDate": parsed.get("invoiceDate"),
                "invoiceTotalBrut": parsed.get("totalBrut"),
                "invoiceTotalNet": parsed.get("totalNet"),
                "invoiceFeesTotal": parsed.get("totalFees"),
                "invoiceAdditionalFeesTotal": parsed.get("totalAdditionalFees"),
                "rows": parsed.get("rows", []),
                "validation": parsed.get("validation"),
            }
            docs.append(doc)

        except Exception as e:
            docs.append({"fileName": f.filename or "unknown", "error": str(e), "rows": []})

    lookup: Dict[str, Any] = {}
    if any(doc.get("rows") for doc in docs):
        try:
            all_store_keys = await known_store_labels()
            store_ready = {store_key: await _invoice_store_ready(store_key) for store_key in all_store_keys}
            rules: List[Dict[str, str]] = []
            if HAVE_AUTH_DB and SessionLocal is not None:
                try:
                    async with SessionLocal() as db:  # type: ignore[misc]
                        rules = await get_invoice_routing_rules(db)  # type: ignore[name-defined]
                except Exception:
                    rules = []

            sem = asyncio.Semaphore(8)
            tasks = []
            for doc_index, doc in enumerate(docs):
                company = doc.get("company")
                merchant = doc.get("merchant")
                for row_index, row in enumerate(doc.get("rows") or []):
                    order_number = str(row.get("orderNumber") or "").strip().lstrip("#")
                    if not order_number:
                        continue
                    lookup_key = f"{doc_index}:{row_index}:{order_number}"
                    row["lookupKey"] = lookup_key
                    row["merchantCode"] = merchant_code_prefix(row.get("sendCode")) or None
                    route = resolve_row_store(
                        company=company,
                        invoice_client=merchant,
                        send_code=row.get("sendCode"),
                        rules=rules,
                        known_stores=all_store_keys,
                    )
                    row["routingStore"] = route.get("store")
                    row["routingSource"] = route.get("source")
                    row["routingError"] = route.get("error")
                    row["invoiceOnly"] = route.get("source") == "unmapped_prefix"
                    if not include_lookup:
                        continue
                    tasks.append(
                        _lookup_invoice_row(
                            lookup_key=lookup_key,
                            order_number=order_number,
                            invoice_crbt=row.get("crbt"),
                            is_refused=str(row.get("status") or "").lower().startswith("refus"),
                            preferred_store=route.get("store"),
                            routing_source=route.get("source"),
                            route_error=route.get("error"),
                            all_store_keys=all_store_keys,
                            store_ready=store_ready,
                            sem=sem,
                        )
                    )

            results = await asyncio.gather(*tasks) if include_lookup else []
            for r in results:
                if r:
                    lookup[str(r.get("lookup_key") or "")] = r
        except Exception as e:
            # Non-fatal: parsing succeeded, lookup failed
            import traceback
            traceback.print_exc()

    return {"ok": True, "docs": docs, "lookup": lookup}


# ---------- Invoice verifier helpers ----------
async def _invoice_store_ready(store_key: str) -> bool:
    try:
        domain, token, _ = await resolve_store_settings_effective(store_key)
        return bool(domain and token)
    except Exception:
        return False


async def _lookup_invoice_row(
    *,
    lookup_key: str,
    order_number: str,
    invoice_crbt: Optional[float],
    is_refused: bool,
    preferred_store: Optional[str],
    routing_source: Optional[str],
    route_error: Optional[str],
    all_store_keys: List[str],
    store_ready: Dict[str, bool],
    sem: asyncio.Semaphore,
) -> Dict[str, Any]:
    base = {"lookup_key": lookup_key, "order_number": order_number}
    if routing_source == "unmapped_prefix":
        return {**base, "found": False, "skipped": True, "invoice_only": True,
                "message": "Invoice only — no Shopify store mapped; included in invoice totals"}
    if route_error:
        return {**base, "found": False, "ambiguous": routing_source == "conflicting_rules", "error": route_error}

    preferred = str(preferred_store or "").strip().lower() or None
    if preferred and preferred not in all_store_keys:
        return {**base, "store": preferred, "found": False, "error": f"Mapped Shopify store '{preferred}' is not registered"}
    if preferred and not store_ready.get(preferred):
        return {**base, "store": preferred, "found": False, "error": f"Mapped Shopify store '{preferred}' is not connected"}

    stores_to_try = [preferred] if preferred else [store for store in all_store_keys if store_ready.get(store)]
    async def _find_in_store(store: str) -> Dict[str, Any]:
        async with sem:
            try:
                found = await _shopify_find_order_by_number(order_number, store=store)
                if found:
                    return {
                        "match": {
                            "store": store,
                            "order_gid": found.get("id"),
                            "total_price": float(found.get("total_price") or 0),
                            "financial_status": found.get("financial_status"),
                        }
                    }
            except Exception as exc:
                return {"error": f"{store}: {str(getattr(exc, 'detail', None) or str(exc))}"}
        return {}

    store_results = await asyncio.gather(*[_find_in_store(store) for store in stores_to_try if store])
    matches = [result["match"] for result in store_results if result.get("match")]
    errors = [str(result["error"]) for result in store_results if result.get("error")]

    if preferred:
        if not matches:
            error = f"Order not found in mapped Shopify store '{preferred}'"
            if errors:
                error = errors[-1]
            return {**base, "store": preferred, "found": False, "routing_source": routing_source, "error": error}
        return {**base, **matches[0], "found": True, "routing_source": routing_source or "merchant_rule"}

    selected = choose_shopify_candidate(
        matches,
        invoice_crbt=invoice_crbt,
        is_refused=is_refused,
    )
    if errors:
        return {**base, "found": False, "error": "Shopify lookup incomplete; retry. " + "; ".join(errors)}
    return {**base, **selected}


class InvoiceLookupItem(BaseModel):
    lookup_key: Optional[str] = None
    order_number: str
    store: Optional[str] = None
    crbt: Optional[float] = None
    is_refused: bool = False
    routing_error: Optional[str] = None
    send_code: Optional[str] = None
    company: Optional[str] = None


async def _invoice_prefix_rules() -> List[Dict[str, str]]:
    if HAVE_AUTH_DB and SessionLocal is not None:
        async with SessionLocal() as db:
            return await get_invoice_routing_rules(db)
    return []


class InvoiceLookupRequest(BaseModel):
    order_numbers: List[str] = Field(default_factory=list)
    items: List[InvoiceLookupItem] = Field(default_factory=list)


class InvoiceRoutingRuleModel(BaseModel):
    match_type: str
    value: str
    store: str
    carrier: str = ""


class InvoiceSettingsUpdate(BaseModel):
    rules: List[InvoiceRoutingRuleModel] = Field(default_factory=list)


class InvoiceStoreRegisterRequest(BaseModel):
    store_key: str


@app.get("/api/invoices/settings", response_model=Dict[str, Any])
async def invoice_settings_get(
    admin: User = Depends(require_admin),  # type: ignore
    session: AsyncSession = Depends(get_session),  # type: ignore
):
    rules = await get_invoice_routing_rules(session)  # type: ignore[name-defined]
    stores = []
    for store_key in await known_store_labels():
        stores.append({"key": store_key, "connected": await _invoice_store_ready(store_key)})
    return {"ok": True, "rules": rules, "stores": stores}


@app.put("/api/invoices/settings", response_model=Dict[str, Any])
async def invoice_settings_update(
    body: InvoiceSettingsUpdate,
    admin: User = Depends(require_admin),  # type: ignore
    session: AsyncSession = Depends(get_session),  # type: ignore
):
    known = set(await known_store_labels())
    payload = sanitize_rules([rule.dict() for rule in body.rules])
    unknown = sorted({str(rule.get("store") or "").strip().lower() for rule in payload} - known)
    if unknown:
        raise HTTPException(status_code=400, detail=f"Register these Shopify stores first: {', '.join(unknown)}")
    rules = await set_invoice_routing_rules(session, payload)  # type: ignore[name-defined]
    return {"ok": True, "rules": rules}


@app.post("/api/invoices/stores/register", response_model=Dict[str, Any])
async def invoice_store_register(
    body: InvoiceStoreRegisterRequest,
    admin: User = Depends(require_admin),  # type: ignore
    session: AsyncSession = Depends(get_session),  # type: ignore
):
    raw_store_key = str(body.store_key or "").strip().lower()
    if not raw_store_key:
        raise HTTPException(status_code=400, detail="store key is required")
    store_key = normalize_store_label(raw_store_key)
    await register_shopify_store_label(session, store_key)  # type: ignore[name-defined]
    return {"ok": True, "store": store_key, "connected": await _invoice_store_ready(store_key)}


async def _shopify_find_order_by_number(order_number: str, *, store: str) -> Optional[Dict[str, Any]]:
    n = (order_number or "").strip().lstrip("#")
    if not n or not n.isdigit():
        return None
    # Ensure we can match archived/closed as well.
    q = f"status:any name:{n}"
    query = """
    query FindOrderByNumber($first: Int!, $query: String!) {
      orders(first: $first, query: $query) {
        edges {
          node {
            id
            name
            currentTotalPriceSet { shopMoney { amount currencyCode } }
            totalPriceSet { shopMoney { amount currencyCode } }
            displayFinancialStatus
          }
        }
      }
    }
    """
    data = await shopify_graphql(query, {"first": 5, "query": q}, store=store)
    edges = ((data.get("orders") or {}).get("edges")) or []
    if not edges:
        return None
    node: Dict[str, Any] = {}
    for edge in edges:
        candidate = (edge or {}).get("node") or {}
        candidate_number = str(candidate.get("name") or "").strip().lstrip("#")
        if candidate_number == n:
            node = candidate
            break
    if not node:
        return None
    # Price logic mirrors map_order_node()
    price = 0.0
    try:
        ctps = (node.get("currentTotalPriceSet") or {}).get("shopMoney") or {}
        tps = (node.get("totalPriceSet") or {}).get("shopMoney") or {}
        amt = ctps.get("amount") or tps.get("amount") or 0
        price = float(amt)
    except Exception:
        price = 0.0
    return {
        "id": node.get("id"),
        "name": node.get("name"),
        "total_price": price,
        "financial_status": node.get("displayFinancialStatus"),
    }


@app.post("/api/invoices/lookup-orders", response_model=Dict[str, Any])
async def invoice_lookup_orders(body: InvoiceLookupRequest, admin: User = Depends(require_admin)):  # type: ignore
    items: List[InvoiceLookupItem] = list(body.items or [])
    if not items:
        seen = set()
        for raw in body.order_numbers or []:
            number = str(raw or "").strip().lstrip("#")
            if not number or number in seen:
                continue
            seen.add(number)
            items.append(InvoiceLookupItem(order_number=number, lookup_key=number))

    all_store_keys = await known_store_labels()
    rules = await _invoice_prefix_rules()
    store_ready = {store_key: await _invoice_store_ready(store_key) for store_key in all_store_keys}
    sem = asyncio.Semaphore(8)
    tasks = []
    for index, item in enumerate(items):
        number = str(item.order_number or "").strip().lstrip("#")
        if not number:
            continue
        route = resolve_row_store(company=item.company, invoice_client=None, send_code=item.send_code,
                                  rules=rules, known_stores=all_store_keys)
        tasks.append(
            _lookup_invoice_row(
                lookup_key=str(item.lookup_key or f"refresh:{index}:{number}"),
                order_number=number,
                invoice_crbt=item.crbt,
                is_refused=bool(item.is_refused),
                preferred_store=route.get("store"),
                routing_source=route.get("source"),
                route_error=route.get("error"),
                all_store_keys=all_store_keys,
                store_ready=store_ready,
                sem=sem,
            )
        )
    return {"ok": True, "rows": await asyncio.gather(*tasks)}


class InvoiceMarkPaidOrder(BaseModel):
    order_gid: str
    store: str
    send_code: Optional[str] = None
    company: Optional[str] = None


class InvoiceMarkPaidRequest(BaseModel):
    orders: List[InvoiceMarkPaidOrder]


@app.post("/api/invoices/mark-paid", response_model=Dict[str, Any])
async def invoice_mark_paid(body: InvoiceMarkPaidRequest, admin: User = Depends(require_admin)):  # type: ignore
    items = body.orders or []
    known_stores = set(await known_store_labels())
    rules = await _invoice_prefix_rules()
    # Validate the entire batch before any Shopify payment mutation. Older tabs
    # without merchant identity must reload rather than reuse a stale store.
    for item in items:
        route = resolve_row_store(company=item.company, invoice_client=None, send_code=item.send_code,
                                  rules=rules, known_stores=known_stores)
        if route.get("error") or route.get("store") != item.store.strip().lower():
            raise HTTPException(status_code=400, detail=route.get("error") or
                                "Invoice merchant and Shopify store disagree. Reload and reparse the invoice.")
    ready_stores = {store for store in known_stores if await _invoice_store_ready(store)}
    # Defensive dedupe
    dedup: List[InvoiceMarkPaidOrder] = []
    seen = set()
    for it in items:
        try:
            gid = (it.order_gid or "").strip()
            raw_store = str(it.store or "").strip().lower()
            if not raw_store:
                continue
            st = normalize_store_label(raw_store)
            if not gid or st not in ready_stores:
                continue
            key = f"{st}|{gid}"
            if key in seen:
                continue
            seen.add(key)
            dedup.append(InvoiceMarkPaidOrder(order_gid=gid, store=st))
        except Exception:
            continue

    mutation = """
    mutation MarkOrderPaid($input: OrderMarkAsPaidInput!) {
      orderMarkAsPaid(input: $input) {
        order { id displayFinancialStatus }
        userErrors { field message }
      }
    }
    """

    sem = asyncio.Semaphore(6)

    async def _mark_one(it: InvoiceMarkPaidOrder) -> Dict[str, Any]:
        async with sem:
            try:
                resp = await shopify_graphql(mutation, {"input": {"id": it.order_gid}}, store=it.store)
                payload = (resp.get("orderMarkAsPaid") or {})
                errs = payload.get("userErrors") or []
                if errs:
                    return {"ok": False, "store": it.store, "order_gid": it.order_gid, "errors": errs}
                return {
                    "ok": True,
                    "store": it.store,
                    "order_gid": it.order_gid,
                    "financial_status": ((payload.get("order") or {}) or {}).get("displayFinancialStatus"),
                }
            except Exception as e:
                return {"ok": False, "store": it.store, "order_gid": it.order_gid, "error": str(getattr(e, "detail", None) or str(e))}

    results = await asyncio.gather(*[_mark_one(it) for it in dedup])
    ok_count = sum(1 for r in results if r and r.get("ok"))
    return {"ok": True, "updated": ok_count, "results": results}

# ---------- Shopify Webhook (orders/update) ----------
def _secret_for_shop(shop_domain: str) -> str:
    sd = (shop_domain or "").strip().lower()
    # Exact domain match has priority
    if IRRANOVA_STORE_DOMAIN and sd == IRRANOVA_STORE_DOMAIN and SHOPIFY_WEBHOOK_SECRET_IRRANOVA:
        return SHOPIFY_WEBHOOK_SECRET_IRRANOVA
    if IRRAKIDS_STORE_DOMAIN and sd == IRRAKIDS_STORE_DOMAIN and SHOPIFY_WEBHOOK_SECRET_IRRAKIDS:
        return SHOPIFY_WEBHOOK_SECRET_IRRAKIDS
    # Fallback to substring match
    if "irranova" in sd and SHOPIFY_WEBHOOK_SECRET_IRRANOVA:
        return SHOPIFY_WEBHOOK_SECRET_IRRANOVA
    if "irrakids" in sd and SHOPIFY_WEBHOOK_SECRET_IRRAKIDS:
        return SHOPIFY_WEBHOOK_SECRET_IRRAKIDS
    return SHOPIFY_WEBHOOK_SECRET_DEFAULT

def _store_key_for_shop_domain(shop_domain: str) -> Optional[str]:
    sd = (shop_domain or "").strip().lower()
    # Prefer explicit domain mapping
    if IRRANOVA_STORE_DOMAIN and sd == IRRANOVA_STORE_DOMAIN:
        return "irranova"
    if IRRAKIDS_STORE_DOMAIN and sd == IRRAKIDS_STORE_DOMAIN:
        return "irrakids"
    # Fallback by substring
    if "irranova" in sd:
        return "irranova"
    if "irrakids" in sd:
        return "irrakids"
    return None

def _verify_shopify_hmac(raw_body: bytes, recv_hmac: str, secret: str) -> bool:
    if not secret:
        return True
    calc = base64.b64encode(hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).digest()).decode()
    return hmac.compare_digest((recv_hmac or "").strip(), calc)

def _is_auto_tagging_enabled_for_store(store_key: Optional[str]) -> bool:
    sk = (store_key or "").strip().lower()
    # Specific per-store override if explicitly set, else fall back to global flag
    if sk == "irrakids" and AUTO_TAGGING_ENABLED_IRRAKIDS:
        val = AUTO_TAGGING_ENABLED_IRRAKIDS
        return val in ("1", "true", "TRUE", "yes", "on")
    if sk == "irranova" and AUTO_TAGGING_ENABLED_IRRANOVA:
        val = AUTO_TAGGING_ENABLED_IRRANOVA
        return val in ("1", "true", "TRUE", "yes", "on")
    return bool(AUTO_TAGGING_ENABLED)

@lru_cache(maxsize=1)
def _load_address_aliases() -> Dict[str, str]:
    path = (ADDRESS_ALIAS_FILE or "").strip()
    if not path:
        return {}
    try:
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict):
                    # Normalize keys/values to strings
                    out = {}
                    for k, v in data.items():
                        try:
                            out[str(k)] = str(v)
                        except Exception:
                            continue
                    return out
    except Exception:
        pass
    return {}

def _parse_bounds() -> Optional[Tuple[Tuple[float, float], Tuple[float, float]]]:
    try:
        sw_parts = [float(x) for x in GEO_BOUNDS_SW.split(",")]
        ne_parts = [float(x) for x in GEO_BOUNDS_NE.split(",")]
        if len(sw_parts) == 2 and len(ne_parts) == 2:
            return ((sw_parts[0], sw_parts[1]), (ne_parts[0], ne_parts[1]))
    except Exception:
        return None
    return None

def _parse_iso8601(s: str) -> Optional[datetime]:
    try:
        st = s.strip()
        if st.endswith("Z"):
            st = st[:-1] + "+00:00"
        return datetime.fromisoformat(st)
    except Exception:
        return None

def _created_at_passes_cutoff(created_at_str: Optional[str]) -> bool:
    if not PC_TAG_MIN_CREATED_AT:
        return True
    try:
        cutoff = _parse_iso8601(PC_TAG_MIN_CREATED_AT)
        created = _parse_iso8601((created_at_str or "").strip())
        if not cutoff or not created:
            return True
        # Normalize to UTC for compare
        if not cutoff.tzinfo:
            cutoff = cutoff.replace(tzinfo=timezone.utc)
        if not created.tzinfo:
            created = created.replace(tzinfo=timezone.utc)
        return created >= cutoff
    except Exception:
        return True

@app.post("/api/shopify/webhooks/orders/update")
async def orders_update_webhook(
    request: Request,
    x_shopify_hmac_sha256: Optional[str] = Header(default=None),
    x_shopify_shop_domain: Optional[str] = Header(default=None),
):
    import time
    raw = await request.body()
    secret = _secret_for_shop(x_shopify_shop_domain or "")
    if not _verify_shopify_hmac(raw, x_shopify_hmac_sha256 or "", secret):
        raise HTTPException(status_code=401, detail="bad hmac")

    data = await request.json()
    # Only collect minimal customer info for overrides cache; do not enqueue here
    try:
        order_name = (data.get("name") or "").strip()
        if order_name:
            key = order_name.lstrip("#")
            customer = data.get("customer") or {}
            shipping = data.get("shipping_address") or {}
            store_key = _store_key_for_shop_domain(x_shopify_shop_domain or "")
            overrides = {
                "store": store_key,
                "customer": {
                    "displayName": ((customer.get("first_name") or "").strip() + (" " + (customer.get("last_name") or "").strip() if customer.get("last_name") else "")).strip(),
                    "email": customer.get("email") or data.get("email"),
                    "phone": (customer.get("phone") or data.get("phone")),
                },
                "shippingAddress": {
                    "name": (shipping.get("name") or (str(shipping.get("first_name") or "").strip() + " " + str(shipping.get("last_name") or "").strip()).strip()),
                    "address1": shipping.get("address1"),
                    "address2": shipping.get("address2"),
                    "city": shipping.get("city"),
                    "zip": shipping.get("zip") or shipping.get("postal_code"),
                    "province": shipping.get("province"),
                    "country": shipping.get("country"),
                    "phone": shipping.get("phone") or customer.get("phone") or data.get("phone"),
                },
                "email": data.get("email"),
                "phone": data.get("phone"),
                "tags": data.get("tags"),
            }
            if store_key:
                ORDER_OVERRIDES[_override_cache_key(store_key, key)] = overrides
            # keep dedupe timestamps minimal to avoid growth
            RECENT_ENQUEUED_ORDERS[key] = int(time.time())
    except Exception:
        pass
    return {"ok": True}

@app.get("/api/overrides")
async def get_overrides(
    request: Request,
    orders: str = Query(""),
    store: Optional[str] = Query(None),
    force_live: bool = Query(False, description="If true, attempt live fetch even if cached"),
    pc_id: Optional[str] = Query(None, description="Print agent id; send its secret as X-PC-Secret"),
    x_pc_secret: Optional[str] = Header(default=None, alias="X-PC-Secret"),
    user: Optional[User] = Depends(get_current_user_optional),  # type: ignore
):
    _print_route_gate(request, "overrides", user=user, pc_id=pc_id, pc_secret=x_pc_secret)
    keys = [o.strip().lstrip("#") for o in (orders or "").split(",") if o.strip()]

    def _override_is_complete(ov: Dict[str, Any]) -> bool:
        try:
            cust = (ov.get("customer") or {})
            shp = (ov.get("shippingAddress") or {})
            # Minimal completeness: name present (from customer or shipping) AND at least one contact (email/phone)
            name_ok = bool(((cust.get("displayName") or "").strip()) or ((shp.get("name") or "").strip()))
            contact_ok = bool(((cust.get("email") or ov.get("email") or "").strip()) or ((cust.get("phone") or ov.get("phone") or (shp.get("phone") or "")).strip()))
            return name_ok and contact_ok
        except Exception:
            return False

    async def _fetch_live_for_store(store_key: str, out: Dict[str, Any]):
        try:
            domain, access_token, api_key = await resolve_store_settings_effective(store_key)
            if not domain or not access_token:
                return
            timeout = httpx.Timeout(
                SHOPIFY_OVERRIDES_TIMEOUT_SECONDS,
                connect=min(3.0, SHOPIFY_OVERRIDES_TIMEOUT_SECONDS),
                read=SHOPIFY_OVERRIDES_TIMEOUT_SECONDS,
                write=min(3.0, SHOPIFY_OVERRIDES_TIMEOUT_SECONDS),
                pool=min(3.0, SHOPIFY_OVERRIDES_TIMEOUT_SECONDS),
            )
            headers = {"X-Shopify-Access-Token": access_token, "Accept": "application/json"}

            def _build_override(ord_full: Dict[str, Any]) -> Dict[str, Any]:
                cust = (ord_full.get("customer") or {})
                shp = (ord_full.get("shipping_address") or {})
                root_email = (ord_full.get("email") or "").strip()
                root_phone = (ord_full.get("phone") or "").strip()
                return {
                    "store": store_key,
                    "customer": {
                        "displayName": ((cust.get("first_name") or "").strip() + (" " + (cust.get("last_name") or "").strip() if cust.get("last_name") else "")).strip(),
                        "email": (cust.get("email") or root_email or None),
                        "phone": (cust.get("phone") or root_phone or None),
                    },
                    "shippingAddress": {
                        "name": (shp.get("name") or (str(shp.get("first_name") or "").strip() + " " + str(shp.get("last_name") or "").strip()).strip()),
                        "address1": shp.get("address1"),
                        "address2": shp.get("address2"),
                        "city": shp.get("city"),
                        "zip": shp.get("zip") or shp.get("postal_code"),
                        "province": shp.get("province"),
                        "country": shp.get("country"),
                        "phone": shp.get("phone") or cust.get("phone") or root_phone or None,
                    },
                    "email": (root_email or cust.get("email")),
                    "phone": (root_phone or cust.get("phone")),
                }

            async with httpx.AsyncClient(timeout=timeout) as client:
                for k in keys:
                    # Skip if we already have complete data and not forcing live.
                    if (k in out) and _override_is_complete(out[k]) and not force_live:
                        continue
                    try:
                        name = quote(f"#{k}")
                        fields = quote("id,name,email,phone,customer,shipping_address", safe=",")
                        url = f"https://{domain}/admin/api/{SHOPIFY_API_VERSION}/orders.json?name={name}&status=any&fields={fields}"
                        r = await client.get(url, headers=headers)
                        r.raise_for_status()
                        js = (r.json() or {}).get("orders", [])
                        # Only take the order whose name is exactly #k.
                        ord_full = next((o for o in js if str((o or {}).get("name") or "").lstrip("#") == k), None)
                        if not ord_full:
                            continue
                        ov = _build_override(ord_full)
                        if not _override_is_complete(ov) and ord_full.get("id"):
                            full_url = f"https://{domain}/admin/api/{SHOPIFY_API_VERSION}/orders/{ord_full['id']}.json?fields={fields}"
                            r2 = await client.get(full_url, headers=headers)
                            r2.raise_for_status()
                            ord_full = (r2.json() or {}).get("order") or ord_full
                            ov = _build_override(ord_full)
                        out[k] = ov
                        ORDER_OVERRIDES[_override_cache_key(store_key, k)] = ov
                    except Exception:
                        continue
        except Exception:
            return

    # Order numbers repeat across stores (irranova #103794 and irrakids #103794 are
    # different customers), so overrides are looked up per store. With no store
    # given, a number found in more than one store is ambiguous and left out.
    store_key = (store or "").strip().lower()
    stores = [store_key] if store_key else await known_store_labels()
    by_number: Dict[str, Dict[str, Any]] = {}
    for s in stores:
        found: Dict[str, Any] = {}
        for k in keys:
            cached = ORDER_OVERRIDES.get(_override_cache_key(s, k))
            if cached:
                found[k] = cached
        await _fetch_live_for_store(s, found)
        for k, ov in found.items():
            by_number.setdefault(k, {})[s] = ov
    out: Dict[str, Any] = {k: next(iter(per_store.values())) for k, per_store in by_number.items() if len(per_store) == 1}

    return {"ok": True, "overrides": out}

# Print-friendly data: only unfulfilled items and current total
@app.get("/api/print-data")
async def get_print_data(
    numbers: str = Query("", description="Comma-separated order names (e.g. #1234,#1235)"),
    store: Optional[str] = Query(None),
    _user: User = Depends(get_current_user),  # type: ignore
):
    # Normalize numbers
    nums = [n.strip().lstrip("#") for n in (numbers or "").split(",") if n.strip()]
    if not nums:
        return {"ok": True, "orders": []}

    # Query template: fetch minimal fields for mapping
    query = """
    query Orders($first: Int!, $after: String, $query: String) {
      orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
        edges {
          cursor
          node {
            id
            name
            tags
            note
            currentTotalPriceSet { shopMoney { amount currencyCode } }
            totalPriceSet { shopMoney { amount currencyCode } }
            lineItems(first: 50) {
              edges {
                node {
                  quantity
                  currentQuantity
                  unfulfilledQuantity
                  sku
                  variant { id title barcode image { url } product { id featuredImage { url } } }
                }
              }
            }
          }
        }
        pageInfo { hasNextPage }
      }
    }
    """

    out = []
    for n in nums:
        try:
            variables = {"first": 1, "after": None, "query": f"name:{n}"}
            data = await shopify_graphql(query, variables, store=store)
            edges = (data.get("orders") or {}).get("edges") or []
            if not edges:
                continue
            dto = map_order_node(edges[0]["node"])
            items = []
            for v in (dto.variants or []):
                st = (getattr(v, "status", None) or "").strip().lower()
                if st != "unfulfilled":
                    continue
                uq = getattr(v, "unfulfilled_qty", None)
                qv = int(uq) if (uq is not None and int(uq) > 0) else int(getattr(v, "qty", 0) or 0)
                if qv <= 0:
                    continue
                items.append({
                    "id": getattr(v, "id", None),
                    "sku": getattr(v, "sku", None),
                    "title": getattr(v, "title", None),
                    "qty": qv,
                    "image": getattr(v, "image", None),
                })
            out.append({
                "number": dto.number,
                "total_price": dto.total_price,
                "variants": items,
                # Include QR code data for reliable local rendering
                "qr_text": f"ORDER:{dto.number}",
                "qr_png_b64": _qr_png_b64(f"ORDER:{dto.number}"),
            })
        except Exception:
            continue

    return {"ok": True, "orders": out}

# ---------- GCS credentials for the image proxy ----------
# The agent screenshots live in a PRIVATE bucket, so fetching one needs a
# token. On Cloud Run that arrived free from the metadata server. Off it there
# is no metadata server at all, every fetch goes out anonymous, and GCS answers
# "Anonymous caller does not have storage.objects.get access" — which reaches
# the browser as a broken image with no clue why.
#
# So: metadata server when there is one, an explicit service-account key
# otherwise. Cached, because minting a token is a network round trip and a
# single order page proxies several screenshots.
_GCS_SA_CREDS: Any = None
_GCS_SA_LOADED = False
_GCS_TOKEN_LOCK = asyncio.Lock()
_GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_only"


def _gcs_service_account_credentials():
    """Service-account credentials from the environment, or None. Loaded once."""
    global _GCS_SA_CREDS, _GCS_SA_LOADED
    if _GCS_SA_LOADED:
        return _GCS_SA_CREDS
    _GCS_SA_LOADED = True

    raw = (os.environ.get("GCS_CREDENTIALS_JSON") or "").strip()
    if not raw:
        path = (
            os.environ.get("GCS_CREDENTIALS_FILE")
            or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS")
            or ""
        ).strip()
        if path and os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    raw = fh.read()
            except Exception as e:
                print(f"[GCS] cannot read {path}: {type(e).__name__}: {e}")
    if not raw:
        print("[GCS] no service-account key configured; the image proxy can only read public objects")
        return None

    try:
        from google.oauth2 import service_account  # type: ignore
        info = json.loads(raw)
        _GCS_SA_CREDS = service_account.Credentials.from_service_account_info(
            info, scopes=[_GCS_SCOPE]
        )
        print(f"[GCS] image proxy authenticating as {info.get('client_email')}")
    except Exception as e:
        print(f"[GCS] service-account key unusable: {type(e).__name__}: {e}")
        _GCS_SA_CREDS = None
    return _GCS_SA_CREDS


async def _gcs_access_token() -> Optional[str]:
    """A read-only GCS token, or None if this deployment has no credentials."""
    # 1. Metadata server — present on Cloud Run / GCE, absent anywhere else.
    #    Kept so a GCP deployment still works with no key configured.
    try:
        async with httpx.AsyncClient() as client:
            meta_res = await client.get(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
                headers={"Metadata-Flavor": "Google"},
                timeout=2.0,
            )
            if meta_res.status_code == 200:
                token = meta_res.json().get("access_token")
                if token:
                    return token
    except Exception:
        # No metadata server here. Expected off GCP; fall through to the key.
        pass

    # 2. Explicit service-account key.
    creds = _gcs_service_account_credentials()
    if creds is None:
        return None
    async with _GCS_TOKEN_LOCK:
        if not creds.valid:
            try:
                import google.auth.transport.requests as google_requests  # type: ignore
                # refresh() is blocking I/O; keep it off the event loop.
                await asyncio.to_thread(creds.refresh, google_requests.Request())
            except Exception as e:
                print(f"[GCS] token refresh failed: {type(e).__name__}: {e}")
                return None
        return creds.token


# Buckets /api/proxy-image may read. The proxy attaches this app's own GCS
# credentials, and it stays anonymous because the frontend uses it as an
# <img src>, which cannot carry a bearer token. Without an allowlist it would
# read ANY bucket the service account can reach, for anyone on the internet.
# 72h of production traffic used exactly one bucket: WhatsApp screenshots
# referenced from order notes.
PROXY_IMAGE_BUCKETS = frozenset(
    b.strip()
    for b in (os.environ.get("PROXY_IMAGE_BUCKETS") or "whatsappinbox").split(",")
    if b.strip()
)


def _proxy_image_url_allowed(url: str) -> bool:
    """True only for https://storage.googleapis.com/<allowed-bucket>/<object>.

    Parsed, not prefix-matched: a prefix check would let a crafted URL such as
    .../whatsappinbox/../other-bucket/x or .../whatsappinbox.evil/x through.
    """
    from urllib.parse import urlsplit, unquote

    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    if parts.scheme != "https" or parts.hostname != "storage.googleapis.com":
        return False
    if parts.port not in (None, 443) or parts.username or parts.password:
        return False
    segments = unquote(parts.path).split("/")
    # ["", bucket, object...]
    if len(segments) < 3 or segments[0] != "" or not segments[2]:
        return False
    if any(s in (".", "..") or "\\" in s for s in segments[1:]):
        return False
    return segments[1] in PROXY_IMAGE_BUCKETS


@app.get("/api/proxy-image")
async def proxy_image(url: str = Query(..., description="The GCS URL to proxy")):
    """
    Proxies an image from Google Cloud Storage, authenticating when it can.
    Only buckets in PROXY_IMAGE_BUCKETS; anything else is refused before any
    request is made.
    """
    if not _proxy_image_url_allowed(url):
        raise HTTPException(status_code=400, detail="URL not allowed")

    access_token = await _gcs_access_token()

    headers = {}
    if access_token:
        headers["Authorization"] = f"Bearer {access_token}"

    try:
        async with httpx.AsyncClient() as client:
            resp = await client.get(url, headers=headers, timeout=15.0)
            
        if resp.status_code != 200:
             # If failed with token, try without (public bucket?)
            if access_token:
                async with httpx.AsyncClient() as client:
                    resp = await client.get(url, timeout=15.0)
            
            if resp.status_code != 200:
                return JSONResponse(
                    status_code=resp.status_code, 
                    content={"detail": f"Upstream error: {resp.status_code}", "body": resp.text[:200]}
                )

        content_type = resp.headers.get("content-type", "image/jpeg")
        return Response(content=resp.content, media_type=content_type)

    except Exception as e:
        print(f"Proxy error: {e}")
        raise HTTPException(status_code=500, detail="Failed to fetch image")

# --------- Delivery app proxy ---------
_raw_dlv_url = os.environ.get("DELVERY_BACKEND_URL", "").strip().rstrip("/")
_raw_dlv_token = os.environ.get("DELVERY_ADMIN_TOKEN", "").strip()
DELVERY_BACKEND_URL = _raw_dlv_url.encode("ascii", "ignore").decode("ascii") if _raw_dlv_url else ""
DELVERY_ADMIN_TOKEN = _raw_dlv_token.encode("ascii", "ignore").decode("ascii") if _raw_dlv_token else ""

if DELVERY_BACKEND_URL:
    print(f"[DELIVERY] Proxy configured -> {DELVERY_BACKEND_URL}")
    if _raw_dlv_token != DELVERY_ADMIN_TOKEN:
        print(f"[DELIVERY] WARNING: admin token contained non-ASCII chars that were stripped (len {len(_raw_dlv_token)} -> {len(DELVERY_ADMIN_TOKEN)})")
else:
    print("[DELIVERY] DELVERY_BACKEND_URL not set -- delivery proxy disabled")

@app.api_route("/api/delivery/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def delivery_proxy(path: str, request: Request, _user: User = Depends(get_current_user)):  # type: ignore
    # This proxy attaches DELVERY_ADMIN_TOKEN to whatever it forwards, so an
    # anonymous caller here would hold the delivery app's admin API. Signed-in
    # collector staff only.
    if not DELVERY_BACKEND_URL:
        return JSONResponse(status_code=503, content={"detail": "Delivery backend not configured. Set DELVERY_BACKEND_URL env var."})
    target_url = f"{DELVERY_BACKEND_URL}/{path}"
    qs = str(request.query_params)
    if qs:
        target_url += f"?{qs}"
    headers = {}
    ct = request.headers.get("content-type")
    if ct:
        headers["Content-Type"] = ct
    if DELVERY_ADMIN_TOKEN:
        headers["X-Admin-Token"] = DELVERY_ADMIN_TOKEN
    body = await request.body()
    try:
        async with _shared_delivery_http_client() as client:
            resp = await client.request(method=request.method, url=target_url, content=body if body else None, headers=headers)
    except httpx.ConnectError as e:
        print(f"[DELIVERY] Connection error to {target_url}: {e}")
        return JSONResponse(status_code=502, content={"detail": f"Cannot reach delivery backend: {e}"})
    except httpx.TimeoutException as e:
        print(f"[DELIVERY] Timeout for {target_url}: {e}")
        return JSONResponse(status_code=504, content={"detail": f"Delivery backend timeout: {e}"})
    except Exception as e:
        print(f"[DELIVERY] Proxy error for {target_url}: {e}")
        return JSONResponse(status_code=502, content={"detail": f"Delivery proxy error: {e}"})
    resp_headers = {}
    for k in ("content-type", "content-disposition"):
        if k in resp.headers:
            resp_headers[k] = resp.headers[k]
    return Response(content=resp.content, status_code=resp.status_code, headers=resp_headers)

@app.get("/api/delivery-label-url/{order_id}")
async def delivery_label_signed_url(
    order_id: str,
    envoy_code: Optional[str] = Query(None),
    _user: User = Depends(get_current_user),  # type: ignore
):
    """A link to the label that a new browser tab can open without a token.

    window.open() cannot send the Authorization header, so signed-in staff get
    a URL signed over (order id, envoy code, expiry), valid for 10 minutes.
    """
    ready = await _require_label_ready(order_id, envoy_code)
    url = sign_delivery_label_url(order_id, ready.get("envoyCode") or envoy_code)
    if not url:
        raise HTTPException(status_code=503, detail="label signing is not configured")
    return {"url": url, "expires_in": LABEL_URL_TTL_SECONDS}


@app.get("/api/delivery-label/{order_id}")
async def delivery_label_proxy(
    request: Request,
    order_id: str,
    renderer: str = Query("html"),
    autoprint: bool = Query(True),
    format: Optional[str] = Query(None),
    envoy_code: Optional[str] = Query(None),
    pc_id: Optional[str] = Query(None, description="Print agent id; send its secret as X-PC-Secret"),
    x_pc_secret: Optional[str] = Header(default=None, alias="X-PC-Secret"),
    exp: Optional[str] = Query(None, include_in_schema=False),
    sig: Optional[str] = Query(None, include_in_schema=False),
    user: Optional[User] = Depends(get_current_user_optional),  # type: ignore
):
    _print_route_gate(
        request, "delivery-label", user=user, pc_id=pc_id, pc_secret=x_pc_secret,
        signed_ok=_label_signature_valid(order_id, envoy_code, exp, sig),
    )
    if not DELVERY_BACKEND_URL:
        return JSONResponse(status_code=503, content={"detail": "Delivery backend not configured."})
    # Delivery defaults to auto-printing. Forward false for the headless agent.
    autoprint_value = "true" if autoprint else "false"
    params = {"renderer": renderer, "autoprint": autoprint_value}
    if format:
        params["format"] = format
    headers = {}
    if DELVERY_ADMIN_TOKEN:
        headers["X-Admin-Token"] = DELVERY_ADMIN_TOKEN
    url = f"{DELVERY_BACKEND_URL}/admin/orders/{order_id}/label"
    try:
        async with _shared_delivery_http_client() as client:
            resp = await client.get(url, params=params, headers=headers)
    except httpx.ConnectError as e:
        return JSONResponse(status_code=502, content={"detail": f"Cannot reach delivery backend: {e}"})
    except httpx.TimeoutException as e:
        return JSONResponse(status_code=504, content={"detail": f"Delivery backend timeout: {e}"})
    except Exception as e:
        return JSONResponse(status_code=502, content={"detail": f"Delivery proxy error: {e}"})
    media_type = resp.headers.get("content-type", "text/html")

    # For existing orders reprinted from an Envoy note, proxy the actual
    # envoy-note labels HTML and keep only the selected order's page. This
    # preserves the same QR/image generation used by the delivery app.
    if resp.status_code == 200 and envoy_code and "text/html" in media_type.lower():
        try:
            async with _shared_delivery_http_client() as client:
                env_resp = await client.get(
                    f"{DELVERY_BACKEND_URL}/admin/envoy-notes/{envoy_code}",
                    headers=headers,
                )
                env_resp.raise_for_status()
                env = env_resp.json()
                items = env.get("items") or []
                target = None
                for item in items:
                    if str(item.get("orderId") or "") == str(order_id):
                        target = item
                        break
                order_name = str((target or {}).get("orderName") or "").strip()
                target_code = str((target or {}).get("code") or "").strip()
                target_tokens = [t for t in (order_name, target_code, str(order_id).strip()) if t]
                if target_tokens:
                    note_params = {"renderer": "html", "viewer": "false", "autoprint": autoprint_value}
                    if format:
                        note_params["format"] = format
                    note_resp = await client.get(
                        f"{DELVERY_BACKEND_URL}/admin/envoy-notes/{envoy_code}/labels",
                        params=note_params,
                        headers=headers,
                    )
                    note_resp.raise_for_status()
                    html = note_resp.text
                    page_marker = '<div class="label_page'
                    first_idx = html.find(page_marker)
                    if first_idx >= 0:
                        indices = []
                        pos = first_idx
                        while pos >= 0:
                            indices.append(pos)
                            pos = html.find(page_marker, pos + len(page_marker))
                        page_blocks: List[tuple[int, int]] = []
                        for i, start in enumerate(indices):
                            end = indices[i + 1] if i + 1 < len(indices) else len(html)
                            page_blocks.append((start, end))
                        selected = None
                        for start, end in page_blocks:
                            block = html[start:end]
                            if any(token in block for token in target_tokens):
                                selected = (start, end, block)
                                break
                        if selected:
                            start, end, block = selected
                            html = html[:first_idx] + block + html[page_blocks[-1][1]:]
                        else:
                            # Do not return a whole multi-order envoy note when the
                            # selected order cannot be identified; the direct single
                            # order label is safer than printing the wrong pages.
                            return Response(content=resp.content, status_code=resp.status_code, media_type=media_type)
                    return Response(content=html.encode("utf-8"), status_code=200, media_type=media_type)
        except Exception:
            pass

    return Response(content=resp.content, status_code=resp.status_code, media_type=media_type)

@app.get("/api/delivery-config")
async def delivery_config_check(_user: User = Depends(get_current_user)):  # type: ignore
    return {"configured": bool(DELVERY_BACKEND_URL), "hint": "Set DELVERY_BACKEND_URL and DELVERY_ADMIN_TOKEN env vars" if not DELVERY_BACKEND_URL else "ok"}


class UnsentRetryBody(BaseModel):
    store: str
    order_number: str = Field(min_length=1, max_length=64)


# At most this many failed-intake orders are looked up in Delivery per refresh;
# each costs one request, and the list refreshes every minute.
_UNSENT_MISSING_CHECK_LIMIT = 25

if HAVE_AUTH_DB:
    @app.get("/api/delivery-unsent")
    async def delivery_unsent_orders(
        days: int = Query(7, ge=1, le=30, description="How far back to look for failed Delivery intake"),
        _user: User = Depends(get_current_user),  # type: ignore
        session: AsyncSession = Depends(get_session),  # type: ignore
    ):
        """Fulfilled orders that have not become a Delivery order yet.

        Built on the server from Delivery's merchant queues (which keep every
        NEW and ERROR row until it is sent) plus fulfillments whose push to
        Delivery failed, so an order stays listed across reloads, devices and
        agents until someone actually sends it.
        """
        from .delivery_sync import delivery_store_keys, find_delivery_order, list_unsent_queue_rows

        stores = delivery_store_keys()
        listing = await list_unsent_queue_rows(
            delivery_url=DELVERY_BACKEND_URL,
            admin_token=DELVERY_ADMIN_TOKEN,
            store_keys=stores,
            client_factory=_shared_delivery_http_client,
        )
        items = list(listing.get("items") or [])
        errors = list(listing.get("errors") or [])
        queued = {(item["store"], item["orderNumber"]) for item in items}
        unreadable = {error.get("store") for error in errors}

        since = datetime.now(timezone.utc) - timedelta(days=days)
        failed = (await session.execute(
            select(OrderEvent)
            .where(OrderEvent.action == "delivery_intake_failed", OrderEvent.created_at >= since)
            .order_by(OrderEvent.created_at.desc())
        )).scalars().all()
        checked: set = set()
        for event in failed:
            key = (event.store_key, str(event.order_number or "").lstrip("#"))
            if not key[1] or key in checked or key in queued or event.store_key in unreadable:
                continue
            if len(checked) >= _UNSENT_MISSING_CHECK_LIMIT:
                errors.append({"store": None, "message": f"Only the latest {_UNSENT_MISSING_CHECK_LIMIT} failed intakes were checked"})
                break
            checked.add(key)
            found = await find_delivery_order(
                delivery_url=DELVERY_BACKEND_URL,
                admin_token=DELVERY_ADMIN_TOKEN,
                store_key=event.store_key,
                order_number=key[1],
                client_factory=_shared_delivery_http_client,
            )
            if not found.get("ok"):
                errors.append({"store": event.store_key, "message": f"Could not check #{key[1]} in Delivery"})
                continue
            if found.get("found"):
                continue
            items.append({
                "kind": "not_in_delivery",
                "store": event.store_key,
                "orderNumber": key[1],
                "status": "Not in Delivery",
                "hasError": True,
                "errorType": "intake",
                "reason": (event.event_metadata or {}).get("reason"),
                "createdAt": event.created_at.isoformat() if event.created_at else None,
            })

        numbers = sorted({item["orderNumber"] for item in items})
        if numbers:
            fulfilled = await session.execute(
                select(OrderEvent.order_number, OrderEvent.store_key, OrderEvent.created_at, User.name, User.email)
                .join(User, User.id == OrderEvent.user_id)
                .where(OrderEvent.action == "fulfilled", OrderEvent.order_number.in_(numbers))
                .order_by(OrderEvent.created_at.desc())
            )
            by_key: dict = {}
            for number, store_key, created_at, name, email in fulfilled.all():
                by_key.setdefault((store_key, number), (name or email, created_at))
            for item in items:
                who = by_key.get((item["store"], item["orderNumber"]))
                if who:
                    item["fulfilledBy"] = who[0]
                    item["fulfilledAt"] = who[1].isoformat() if who[1] else None

        # Oldest first: the order waiting longest is the one most likely forgotten.
        items.sort(key=lambda item: str(item.get("fulfilledAt") or item.get("createdAt") or ""))
        return {"items": items, "errors": errors, "checkedAt": datetime.now(timezone.utc).isoformat()}

    @app.post("/api/delivery-unsent/retry")
    async def delivery_unsent_retry(
        body: UnsentRetryBody,
        _user: User = Depends(get_current_user),  # type: ignore
    ):
        """Replay a fulfilled order into Delivery intake (idempotent backfill)."""
        from .delivery_sync import sync_fulfilled_order_to_delivery

        return await sync_fulfilled_order_to_delivery(
            delivery_url=DELVERY_BACKEND_URL,
            admin_token=DELVERY_ADMIN_TOKEN,
            store_key=_normalize_store(body.store),
            order_number=body.order_number,
            client_factory=_shared_delivery_http_client,
        )

# --------- SPA client-side routes (serve index.html) ---------
def _frontend_dist_dir() -> str:
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "frontend", "dist"))


def _frontend_index_path() -> str:
    return os.path.join(_frontend_dist_dir(), "index.html")


async def _serve_frontend_index_or_404():
    try:
        index_path = _frontend_index_path()
        if os.path.isfile(index_path):
            return FileResponse(index_path)
    except Exception:
        pass
    # Keep default-style response but include useful hint
    return JSONResponse(
        {"detail": "Not Found", "hint": "frontend build missing; expected frontend/dist/index.html in container"},
        status_code=404,
    )


# Small authenticated lookup auxiliaries avoid blocking order display on badges.
from .lookup_aux_routes import router as lookup_aux_router
app.include_router(lookup_aux_router)

@app.get("/order-lookup")
async def _spa_order_lookup():
    return await _serve_frontend_index_or_404()

@app.get("/order-tagger")
async def _spa_order_tagger():
    return await _serve_frontend_index_or_404()

@app.get("/order-browser")
async def _spa_order_browser():
    return await _serve_frontend_index_or_404()

@app.get("/admin")
async def _spa_admin():
    return await _serve_frontend_index_or_404()

@app.get("/confirmation")
async def _spa_confirmation():
    return await _serve_frontend_index_or_404()


@app.get("/shopify-connect")
async def _spa_shopify_connect():
    return await _serve_frontend_index_or_404()


@app.get("/{full_path:path}")
async def _spa_fallback(full_path: str):
    """
    SPA fallback:
    - Serve static assets if present in frontend/dist
    - Otherwise serve index.html for client-side routes (e.g. /shopify-connect)
    - Never intercept API/WebSocket paths
    """
    p = (full_path or "").lstrip("/")
    if p.startswith("api/") or p == "api" or p.startswith("ws") or p == "ws":
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    # With ENABLE_API_DOCS off these must be a plain 404, not the SPA shell,
    # so "are the docs exposed?" has an unambiguous answer.
    if p in ("docs", "redoc", "openapi.json") or p.startswith("docs/"):
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    try:
        base = _frontend_dist_dir()
        # Serve actual file if it exists (assets, index.css, etc.)
        candidate = os.path.abspath(os.path.join(base, p))
        if candidate.startswith(base) and os.path.isfile(candidate):
            return FileResponse(candidate)
    except Exception:
        pass
    return await _serve_frontend_index_or_404()

# --------- Static frontend (mounted last) ---------
STATIC_DIR = _frontend_dist_dir()
if os.path.isdir(STATIC_DIR):
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
else:
    print(f"[WARN] Static directory not found at {STATIC_DIR}. Build the frontend first.")

# Ensure database tables exist on startup (includes print_jobs for relay)
if init_db is not None:
    @app.on_event("startup")
    async def _init_db_tables():
        try:
            # Warn loudly if using local SQLite on Cloud Run (not durable, can split per instance).
            try:
                db_url = (os.environ.get("DATABASE_URL") or "sqlite+aiosqlite:///./local.db").strip()
                is_cloud_run = bool(os.environ.get("K_SERVICE") or os.environ.get("K_REVISION"))
                if is_cloud_run and ("sqlite" in db_url.lower()):
                    print("[DB][WARN] Using SQLite on Cloud Run is NOT durable and may cause missing analytics across instances/restarts.")
                    print("[DB][WARN] Configure DATABASE_URL to a persistent database (e.g. Cloud SQL Postgres) for reliable collector analytics.")
            except Exception:
                pass
            await init_db()  # type: ignore
        except Exception as e:
            print(f"[DB] Failed to init tables: {e}")

# Log routes on startup to verify ordering and presence
@app.on_event("startup")
async def _log_routes():
    try:
        print("[ROUTES] Registered routes in order:")
        for r in app.router.routes:
            path = getattr(r, "path", getattr(getattr(r, "router", None), "path", "?"))
            name = getattr(r, "name", getattr(getattr(r, "app", None), "name", ""))
            route_type = r.__class__.__name__
            print(f" - {route_type}: {path} ({name})")
    except Exception as e:
        print(f"[ROUTES] Failed to list routes: {e}")


# ---------- Optional default admin bootstrap (env-based) ----------
# Creates an admin user ONLY IF no admin exists. Useful for first deploy / recovery.
ADMIN_DEFAULT_EMAIL = (os.environ.get("ADMIN_DEFAULT_EMAIL") or "").strip().lower()
ADMIN_DEFAULT_PASSWORD = (os.environ.get("ADMIN_DEFAULT_PASSWORD") or "").strip()
ADMIN_DEFAULT_NAME = (os.environ.get("ADMIN_DEFAULT_NAME") or "").strip()

if HAVE_AUTH_DB:
    @app.on_event("startup")
    async def _ensure_default_admin():
        try:
            if not ADMIN_DEFAULT_EMAIL or not ADMIN_DEFAULT_PASSWORD:
                return
            if SessionLocal is None:
                return
            async with SessionLocal() as session:  # type: ignore
                admin_count = await session.scalar(select(func.count()).select_from(User).where(User.role == "admin"))
                if (admin_count or 0) > 0:
                    return
                email = ADMIN_DEFAULT_EMAIL
                user = await session.scalar(select(User).where(User.email == email))
                if not user:
                    user = User(
                        email=email,
                        name=(ADMIN_DEFAULT_NAME or None),
                        password_hash=hash_password(ADMIN_DEFAULT_PASSWORD),
                        role="admin",
                        is_active=True,
                    )
                    session.add(user)
                else:
                    user.email = email
                    user.name = (ADMIN_DEFAULT_NAME or user.name or "").strip() or None
                    user.password_hash = hash_password(ADMIN_DEFAULT_PASSWORD)
                    user.role = "admin"
                    user.is_active = True
                await session.commit()
                print(f"[AUTH] Default admin ensured: {email}")
        except Exception as e:
            # Never fail startup for this helper
            try:
                print(f"[AUTH] Default admin bootstrap skipped/failed: {e}")
            except Exception:
                pass
