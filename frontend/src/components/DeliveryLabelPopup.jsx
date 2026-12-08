import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authFetch, authHeaders } from "../lib/auth";
import { createPrintRequestId, enqueueDeliveryLabel } from "../lib/printSubmission.js";
import {
  companyStepActionLabel,
  confirmationOutdated,
  envoyNeedsNoPartnerSend,
  noPartnerApiSendState,
} from "../lib/directEnvoyPrint";
import { parseExplicitDeliveryOrderId } from "../lib/deliveryOrderReference";
import {
  findCreatedDeliveryOrderId,
  findDeliveryQueueRow,
  hasDeliveryUpdateErrors,
  normalizeDeliveryQueueRow,
  parseMerchantOrderReference,
} from "../lib/deliveryQueueRecovery";
import {
  calculateCombinedCashAmount,
  canDispatchWithPriceCheck,
  envoyItemMatchesOrderOrLinked,
  extractLinkedOrdersFromEnvoyItem,
  formatCombinedDisplayName,
  formatMoney,
  isCombinedPriceConfirmationRequired,
  roundMoney,
  summarizeOrderItemsDescription,
  toAmountNumber,
} from "../lib/crossStoreCombine";

const LS_MERCHANT = "dlvMerchantId";
const LS_ORDER_MAP = "dlvOrderIdMap";
let deliveryBootstrapPromise = null;

/* ── Store → Merchant mapping (hardcoded, stable IDs) ── */
const STORE_MERCHANT_MAP = {
  irrakids: 7,
  irranova: 9,
};

const LABEL_WINDOW_FEATURES = "width=450,height=600,scrollbars=yes";

/* The label route needs credentials, and a tab opened with window.open() cannot
   send the Authorization header. Ask the server (with the token) for a
   short-lived signed link instead; it stays valid for about 10 minutes. */
async function fetchSignedLabelUrl(orderId, envoyLabelCode) {
  const qs = envoyLabelCode ? `?envoy_code=${encodeURIComponent(envoyLabelCode)}` : "";
  const res = await authFetch(`/api/delivery-label-url/${encodeURIComponent(orderId)}${qs}`, {
    headers: authHeaders({ Accept: "application/json" }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json())?.detail || ""; } catch {}
    const err = new Error(typeof detail === "string" && detail ? detail : `Could not get a label link (${res.status})`);
    err.status = res.status;
    throw err;
  }
  const js = await res.json();
  if (!js?.url) throw new Error("Could not get a label link");
  return js.url;
}

/* Open the label in a new window. Pass a window opened synchronously in the
   click handler (window.open("", ...)) so the popup blocker sees a user
   gesture; the signed URL is filled in once it arrives. */
async function openLabelWindow(orderId, envoyLabelCode, preopened = null) {
  try {
    const url = await fetchSignedLabelUrl(orderId, envoyLabelCode);
    if (preopened && !preopened.closed) {
      preopened.location.href = url;
    } else {
      window.open(url, "_blank", LABEL_WINDOW_FEATURES);
    }
  } catch (e) {
    try { if (preopened && !preopened.closed) preopened.close(); } catch {}
    throw e;
  }
}

async function dlvApi(path, { method = "GET", body, query, _retries = 3 } = {}) {
  let url = `/api/delivery/${path.replace(/^\/+/, "")}`;
  if (query && typeof query === "object") {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }
  const opts = { method, headers: authHeaders({ "Content-Type": "application/json" }) };
  if (body) opts.body = JSON.stringify(body);

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      // A 401 here belongs to the proxied Delivery service, not necessarily to
      // the operator's Order Collector session. Keep the user signed in and
      // surface the Delivery error in this popup instead.
      res = await authFetch(url, { ...opts, clearAuthOn401: false });
    } catch (netErr) {
      // Network error (offline, DNS, etc.) — retry if attempts remain
      if (attempt < _retries) { await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); continue; }
      throw netErr;
    }
    // Retry on 503 Service Unavailable / 504 Gateway Timeout (Cloud Run cold-start or overload)
    if ((res.status === 503 || res.status === 504) && attempt < _retries) {
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      let detail = text;
      try { const j = JSON.parse(text); detail = j.detail || j.message || text; } catch {}
      const err = new Error(String(detail || `Request failed (${res.status})`));
      err.status = res.status;
      throw err;
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) return res.json();
    return { raw: await res.text() };
  }
}

function savedMerchant(store) {
  try {
    const storeKey = String(store || "").trim().toLowerCase();
    if (storeKey) {
      const perStore = Number(localStorage.getItem(LS_MERCHANT + "_" + storeKey));
      if (perStore) return perStore;
    }
    return Number(localStorage.getItem(LS_MERCHANT)) || null;
  } catch { return null; }
}
function saveMerchant(id, store) {
  try {
    const storeKey = String(store || "").trim().toLowerCase();
    localStorage.setItem(LS_MERCHANT, String(id));
    if (storeKey) localStorage.setItem(LS_MERCHANT + "_" + storeKey, String(id));
  } catch {}
}
function merchantForStore(store) {
  const key = String(store || "").trim().toLowerCase();
  return STORE_MERCHANT_MAP[key] || null;
}
function getOrderMap() { try { return JSON.parse(localStorage.getItem(LS_ORDER_MAP) || "{}"); } catch { return {}; } }
function orderMapKey(num, store, merchant) {
  const storeKey = String(store || "").trim().toLowerCase() || "store";
  const merchantKey = String(merchant || "").trim() || "merchant";
  const orderKey = normalizeLookupValue(num);
  return `${storeKey}:${merchantKey}:${orderKey}`;
}
function setOrderMap(num, id, store, merchant) {
  try {
    const key = orderMapKey(num, store, merchant);
    const m = getOrderMap();
    m[key] = id;
    localStorage.setItem(LS_ORDER_MAP, JSON.stringify(m));
  } catch {}
}
function getCachedOrderId(num, store, merchant) {
  try { return getOrderMap()[orderMapKey(num, store, merchant)] || null; } catch { return null; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function isDigitsOnly(value) { return /^\d+$/.test(String(value || "").trim()); }
function normalizeLookupValue(value) { return String(value || "").trim().replace(/^#/, ""); }
function normalizeCompanyName(value) { return String(value || "").trim().toLowerCase(); }
function normalizeCityName(value) { return String(value || "").trim().toLowerCase(); }
function normalizeTagValue(value) { return String(value || "").trim().toLowerCase(); }
function asArray(value) { return Array.isArray(value) ? value : []; }
function getCompanyCities(company) {
  const set = new Set();
  for (const city of (company?.cities || [])) {
    const text = String(city || "").trim();
    if (text) set.add(text);
  }
  for (const city of Object.values(company?.aliases || {})) {
    const text = String(city || "").trim();
    if (text) set.add(text);
  }
  return Array.from(set);
}

async function loadDeliveryBootstrap() {
  if (!deliveryBootstrapPromise) {
    deliveryBootstrapPromise = (async () => {
      const cfg = await authFetch("/api/delivery-config", { headers: authHeaders() });
      if (!cfg.ok) {
        deliveryBootstrapPromise = null;
        return { configured: false, merchants: [], companies: [], cities: [] };
      }
      const cfgJ = await cfg.json();
      if (!cfgJ.configured) {
        deliveryBootstrapPromise = null;
        return { configured: false, merchants: [], companies: [], cities: [] };
      }

      // Company metadata is the slowest request and is not needed to locate an
      // order. Load it in parallel without keeping queue search waiting.
      const merchantPromise = dlvApi("ext/admin/merchants");
      const extrasPromise = Promise.allSettled([
        dlvApi("admin/envoy-companies"),
        dlvApi("ext/admin/cities"),
      ]).then(([companyRes, cityRes]) => ({
        companies: companyRes.status === "fulfilled"
          ? (Array.isArray(companyRes.value) ? companyRes.value : asArray(companyRes.value?.items))
          : [],
        cities: cityRes.status === "fulfilled" ? asArray(cityRes.value?.items) : [],
      }));
      const [merchantRes] = await Promise.allSettled([merchantPromise]);

      return {
        configured: true,
        merchants: merchantRes.status === "fulfilled" ? asArray(merchantRes.value?.items) : [],
        companies: [],
        cities: [],
        extrasPromise,
      };
    })().catch((error) => {
      deliveryBootstrapPromise = null;
      throw error;
    });
  }
  return deliveryBootstrapPromise;
}

/* Warm the shared Delivery bootstrap (config + merchants + companies/cities)
   before the first fulfillment so the first queued order does not pay for it. */
export function prewarmDeliveryBootstrap() {
  return loadDeliveryBootstrap().catch(() => null);
}

/* Custom searchable city dropdown — only shows cities from the list, no browser autocomplete */
function CityDropdown({ value, onChange, options, placeholder = "City", className = "", inputClassName = "" }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const wrapRef = useRef(null);
  const inputRef = useRef(null);

  // Close on outside click
  useEffect(() => {
    function handleClick(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    }
    if (open) document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  // Reset filter when options change
  useEffect(() => { setFilter(""); }, [options]);

  const filtered = useMemo(() => {
    const q = (filter || "").trim().toLowerCase();
    if (!q) return options || [];
    return (options || []).filter(c => String(c).toLowerCase().includes(q));
  }, [options, filter]);

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      <input
        ref={inputRef}
        type="text"
        autoComplete="off"
        aria-autocomplete="none"
        value={open ? filter : (value || "")}
        placeholder={placeholder}
        onFocus={() => { setOpen(true); setFilter(value || ""); }}
        onChange={e => { setFilter(e.target.value); if (!open) setOpen(true); }}
        className={inputClassName || "w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5"}
      />
      {open && (
        <div className="absolute left-0 right-0 top-full mt-0.5 z-50 bg-white border border-gray-200 rounded-lg shadow-lg max-h-48 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-xs text-gray-400 italic">No matching cities</div>
          ) : filtered.map((city, i) => (
            <button
              key={i}
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                onChange(city);
                setFilter("");
                setOpen(false);
              }}
              className={`w-full text-left px-3 py-1.5 text-sm hover:bg-blue-50 hover:text-blue-800 ${
                String(city).toLowerCase() === String(value || "").toLowerCase()
                  ? "bg-blue-50 text-blue-700 font-semibold"
                  : "text-gray-700"
              }`}
            >
              {city}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DeliveryLabelPopup({ order, store, open = false, autoRunWhenHidden = false, prepared = null, combinedInfo = null, exchangeInfo = null, onClose, onQueued, onStateChange }) {
  const orderNum = String(order?.number || "").replace(/^#/, "").trim();
  const orderName = `#${orderNum}`;
  const shouldRunLiveFlow = open || autoRunWhenHidden;
  const warmOnly = !shouldRunLiveFlow;

  const initialLinkedOrders = useMemo(() => {
    const raw = Array.isArray(prepared?.linkedOrders) && prepared.linkedOrders.length
      ? prepared.linkedOrders
      : (Array.isArray(combinedInfo?.linkedOrders) ? combinedInfo.linkedOrders : []);
    return extractLinkedOrdersFromEnvoyItem(null, raw);
  }, []);

  const [phase, setPhase] = useState("init");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [log, setLog] = useState([]);
  const [merchants, setMerchants] = useState([]);
  const [merchantId, setMerchantId] = useState(() => savedMerchant(store));
  const [companies, setCompanies] = useState([]);
  const [cities, setCities] = useState([]);
  const [deliveryOrderId, setDeliveryOrderId] = useState(null);
  const [envoyCode, setEnvoyCode] = useState(null);
  const [companyId, setCompanyId] = useState("");
  const [partnerSendState, setPartnerSendState] = useState({ ok: null, message: "", sentAt: null, integrationFailure: false });
  const [cityName, setCityName] = useState(order?.shipping_city || "");
  const [manualId, setManualId] = useState("");
  const [notConfigured, setNotConfigured] = useState(false);
  const [queueRow, setQueueRow] = useState(null);
  const [showEdit, setShowEdit] = useState(false);
  const [printStatus, setPrintStatus] = useState(null);
  const [linkedOrders, setLinkedOrders] = useState(initialLinkedOrders);
  const [combinedCashInput, setCombinedCashInput] = useState(() => {
    const explicit = toAmountNumber(
      combinedInfo?.combinedCashAmount ?? prepared?.cashAmount
    );
    if (explicit !== null) return formatMoney(explicit);
    if (initialLinkedOrders.length > 0) {
      return formatMoney(calculateCombinedCashAmount(order, initialLinkedOrders));
    }
    return "";
  });
  const [priceConfirmed, setPriceConfirmed] = useState(false);
  const [confirmedPrice, setConfirmedPrice] = useState(null);
  const [priceSaving, setPriceSaving] = useState(false);
  const [priceError, setPriceError] = useState("");
  const priceTouchedRef = useRef(false);
  const [showLateLink, setShowLateLink] = useState(false);
  const [lateLinkQuery, setLateLinkQuery] = useState("");
  const [lateLinkLoading, setLateLinkLoading] = useState(false);
  const [lateLinkError, setLateLinkError] = useState("");
  const exchangeAttachedRef = useRef(false);
  const activeExchangeFor = String(
    prepared?.exchangeForOrderName ||
    (exchangeInfo?.orderNumber ? `#${String(exchangeInfo.orderNumber).replace(/^#/, "")}` : "")
  ).trim();
  const activeExchangeStore = String(prepared?.exchangeForStore || exchangeInfo?.store || "").trim();

  useEffect(() => {
    if (!deliveryOrderId || !exchangeInfo?.orderNumber || prepared?.exchangeForOrderName || exchangeAttachedRef.current) return;
    exchangeAttachedRef.current = true;
    const cleanEx = String(exchangeInfo.orderNumber).replace(/^#/, "").trim();
    if (!cleanEx) return;
    authFetch("/api/delivery-exchange/link", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        primary_store: store || "irrakids",
        primary_order_number: orderNum,
        delivery_order_id: Number(deliveryOrderId),
        exchange_order_number: cleanEx,
        exchange_store: exchangeInfo.store || store || "irrakids",
        returned_items: exchangeInfo.returnedItems || null,
      }),
    }).then((res) => {
      if (res.ok) addLog(`Exchange linked: #${cleanEx}`);
      else exchangeAttachedRef.current = false;
    }).catch(() => {
      exchangeAttachedRef.current = false;
    });
  }, [deliveryOrderId, exchangeInfo, prepared?.exchangeForOrderName, store, orderNum]);
  const [lateLinkCandidate, setLateLinkCandidate] = useState(null);
  const [lateLinkFulfill, setLateLinkFulfill] = useState(true);
  const logEndRef = useRef(null);
  const initRan = useRef(false);
  const printButtonRef = useRef(null);
  const printInFlight = useRef(false);
  const pendingPrint = useRef(null);
  const recoveryInFlightRef = useRef(false);
  // The fulfill request already created the delivery order and attached its
  // envoy note server-side. Use it once; Retry runs the full browser flow.
  const preparedRef = useRef(prepared);

  const [editFields, setEditFields] = useState({
    orderName: "",
    customerName: "",
    customerPhone: "",
    city: "",
    address: "",
    cashAmount: "",
    description: "",
    notes: "",
    allowOpen: "",
    isChange: "",
  });

  const setField = useCallback((k, v) => setEditFields(prev => ({ ...prev, [k]: v })), []);

  const addLog = useCallback((msg) => setLog(prev => [...prev, msg]), []);
  const refreshPartnerSendState = useCallback(async (envCode, orderId) => {
    const code = String(envCode || "").trim();
    const oid = Number(orderId || 0);
    if (!code || !oid) {
      setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
      return null;
    }
    const delays = [0, 600, 1200, 2000, 3000];
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (attempt > 0) await sleep(delays[attempt]);
      try {
        const env = await dlvApi(`admin/envoy-notes/${encodeURIComponent(code)}`);
        const items = Array.isArray(env?.items) ? env.items : [];
        const item = items.find(x => Number(x?.orderId || x?.order_id) === oid) || null;
        if (item) {
          const itemLinks = extractLinkedOrdersFromEnvoyItem(item);
          if (itemLinks.length > 0) {
            setLinkedOrders(itemLinks);
            if (!priceTouchedRef.current) {
              const serverPrice = toAmountNumber(item?.price);
              if (serverPrice !== null) {
                setCombinedCashInput((prev) => prev === "" ? formatMoney(serverPrice) : prev);
              }
            }
          }
        }
        const sentMessage = String(item?.sentMsg || "").trim();
        if (item && envoyNeedsNoPartnerSend(env)) {
          // Only the agent can confirm a no-API envoy, so a refresh that lands
          // after their confirmation of this same envoy must not undo it.
          const pending = noPartnerApiSendState(env);
          setPartnerSendState(prev => (
            prev?.noPartnerApi && prev.ok === true && prev.envoyCode === code ? prev : pending
          ));
          return pending;
        }
        const next = {
          ok: item?.sentOk === true ? true : (item?.sentOk === false ? false : null),
          message: sentMessage,
          sentAt: item?.sentAt || null,
          integrationFailure: item?.sentOk === false && Boolean(sentMessage),
        };
        setPartnerSendState(next);
        return next;
      } catch (e) {
        if (e?.status === 404 && attempt < delays.length - 1) continue;
        setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
        return null;
      }
    }
    setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
    return null;
  }, []);
  const applyResolvedCompany = useCallback((companyName) => {
    const wanted = normalizeCompanyName(companyName);
    if (!wanted) return false;
    const match = companies.find(c =>
      normalizeCompanyName(c?.name) === wanted ||
      normalizeCompanyName(c?.short) === wanted
    );
    if (!match?.id) return false;
    setCompanyId(String(match.id));
    return true;
  }, [companies]);
  const resolveCompanyFromOrderTags = useCallback((orderTags) => {
    const tags = Array.isArray(orderTags) ? orderTags : [];
    for (const rawTag of tags) {
      const wanted = normalizeTagValue(rawTag);
      if (!wanted) continue;
      const match = companies.find((company) => {
        const mappedTags = Array.isArray(company?.tags) ? company.tags : [];
        return (
          normalizeCompanyName(company?.name) === wanted ||
          normalizeCompanyName(company?.short) === wanted ||
          mappedTags.some((tag) => normalizeTagValue(tag) === wanted)
        );
      });
      if (match?.id) {
        return { company: match, tag: String(rawTag).trim() };
      }
    }
    return null;
  }, [companies]);
  const applyCompanyByOrderTags = useCallback((orderTags) => {
    const match = resolveCompanyFromOrderTags(orderTags);
    if (!match?.company?.id) return false;
    setCompanyId(String(match.company.id));
    return true;
  }, [resolveCompanyFromOrderTags]);
  const applyCompanyByCity = useCallback((city) => {
    const wanted = normalizeCityName(city);
    if (!wanted) return false;
    const match = companies.find(c =>
      getCompanyCities(c).some(name => normalizeCityName(name) === wanted)
    );
    if (!match?.id) return false;
    setCompanyId(String(match.id));
    return true;
  }, [companies]);
  useEffect(() => { try { logEndRef.current?.scrollIntoView({ behavior: "smooth" }); } catch {} }, [log]);

  useEffect(() => {
    if (initRan.current) return;
    initRan.current = true;
    init();
  }, []);

  useEffect(() => {
    if (!shouldRunLiveFlow || !queueRow || !merchantId) return;
    if (phase !== "queue_ready") return;
    createNote(merchantId, queueRow);
  }, [shouldRunLiveFlow, phase, queueRow, merchantId]);

  useEffect(() => {
    if (!shouldRunLiveFlow || !merchantId) return;
    if (phase !== "prefetched") return;
    setBusy(true);
    searchQueue(merchantId, { warmOnly: false }).finally(() => setBusy(false));
  }, [shouldRunLiveFlow, phase, merchantId]);

  useEffect(() => {
    if (phase !== "manual") return;
    setManualId(prev => {
      const current = String(prev || "").trim();
      if (current) return prev;
      if (merchantId && orderNum) return `${merchantId}-${orderNum}`;
      return orderNum || prev;
    });
  }, [phase, merchantId, orderNum]);

  // Fulfillment and the Delivery queue are eventually consistent. Resume as
  // soon as a late queue row appears instead of stranding the operator here.
  useEffect(() => {
    if (phase !== "manual" || !shouldRunLiveFlow || !merchantId || !orderNum) return;
    let cancelled = false;
    let attempts = 0;
    const recover = async () => {
      if (cancelled || recoveryInFlightRef.current || attempts >= 12) return;
      attempts += 1;
      recoveryInFlightRef.current = true;
      try {
        const row = await fetchQueueRow(merchantId, orderNum);
        if (!cancelled && row) {
          setError(null);
          addLog("Order appeared in the queue. Resuming automatically...");
          await resumeQueueRow(merchantId, row, { warmOnly: false });
        } else if (!cancelled && attempts % 3 === 0) {
          await recoverExistingDeliveryOrder(merchantId, orderNum);
        }
      } catch {
        // Keep manual controls usable during a transient recovery failure.
      } finally {
        recoveryInFlightRef.current = false;
      }
    };
    const first = setTimeout(recover, 2500);
    const timer = setInterval(recover, 5000);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [phase, shouldRunLiveFlow, merchantId, orderNum]);

  useEffect(() => {
    if (!companies.length) return;
    if (!companyId || companyId === "unassigned") return;
    const current = companies.find(c => String(c?.id) === String(companyId));
    if (!current?.id) setCompanyId("");
  }, [companies, companyId]);

  useEffect(() => {
    if (phase !== "company_select") return;
    if (!companies.length || companyId || !envoyCode) return;
    let cancelled = false;
    (async () => {
      const retryDelays = [0, 800, 1500, 2500, 4000];
      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (cancelled) return;
        if (attempt > 0) await sleep(retryDelays[attempt]);
        try {
          const env = await dlvApi(`admin/envoy-notes/${encodeURIComponent(envoyCode)}`);
          if (cancelled) return;
          const applied = applyResolvedCompany(env?.company || env?.companyShort || env?.partnerSlug);
          if (!applied && !applyCompanyByOrderTags(order?.tags || [])) {
            applyCompanyByCity(cityName || editFields.city || order?.shipping_city || "");
          }
          return;
        } catch (e) {
          if (e?.status === 404 && attempt < retryDelays.length - 1) continue;
          if (cancelled) return;
          if (!applyCompanyByOrderTags(order?.tags || [])) {
            applyCompanyByCity(cityName || editFields.city || order?.shipping_city || "");
          }
        }
      }
    })();
    return () => { cancelled = true; };
  }, [phase, companies, companyId, envoyCode, applyResolvedCompany, applyCompanyByOrderTags, applyCompanyByCity, cityName, editFields.city, order?.shipping_city, order?.tags]);

  useEffect(() => {
    if (phase !== "company_select") return;
    if (!companies.length || companyId) return;
    if (!applyCompanyByOrderTags(order?.tags || [])) {
      applyCompanyByCity(cityName || editFields.city || order?.shipping_city || "");
    }
  }, [phase, companies, companyId, cityName, editFields.city, order?.shipping_city, order?.tags, applyCompanyByOrderTags, applyCompanyByCity]);

  useEffect(() => {
    if (!envoyCode || !deliveryOrderId) {
      setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const next = await refreshPartnerSendState(envoyCode, deliveryOrderId);
        if (cancelled || !next) return;
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [envoyCode, deliveryOrderId, refreshPartnerSendState]);

  useEffect(() => {
    if (partnerSendState.ok === true && phase === "company_select") {
      setPhase("ready_print");
    }
  }, [partnerSendState.ok, phase]);

  // A confirmed company or city that the agent then changes (for example a
  // Marrakech-region parcel moved to a carrier) has not been applied yet:
  // reopen the step so the label cannot print with the old envoy.
  useEffect(() => {
    if (!confirmationOutdated(partnerSendState, { companyId, cityName })) return;
    setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
    setPrintStatus(null);
    if (phase === "ready_print" || phase === "done") setPhase("company_select");
  }, [companyId, cityName, partnerSendState, phase]);

  function populateEditFromRow(row) {
    setEditFields({
      orderName: row.orderName || orderName,
      customerName: row.customerName || order?.customer || "",
      customerPhone: row.customerPhone || order?.shipping_phone || "",
      city: row.city || order?.shipping_city || "",
      address: row.address || order?.shipping_address1 || "",
      cashAmount: row.cashAmount ?? order?.total_price ?? "",
      description: row.description || "",
      notes: row.specialNote || "",
      allowOpen: "",
      isChange: "",
    });
    setCityName(row.city || order?.shipping_city || "");
  }

  function populateEditFromOrder() {
    setEditFields({
      orderName: orderName,
      customerName: order?.customer || "",
      customerPhone: order?.shipping_phone || "",
      city: order?.shipping_city || "",
      address: order?.shipping_address1 || "",
      cashAmount: order?.total_price ?? "",
      description: "",
      notes: "",
      allowOpen: "",
      isChange: "",
    });
  }

  async function lookupExistingDeliveryOrder({ merchant, query }) {
    if (!merchant || !query) return null;
    const res = await dlvApi("admin/orders", {
      query: {
        merchant_id: Number(merchant),
        q: String(query),
        limit: 10,
        include_total: true,
      },
    });
    const rows = asArray(res?.rows);
    const wantedOrder = normalizeLookupValue(query);
    const matched = rows.find((row) => (
      normalizeLookupValue(row?.orderName) === wantedOrder ||
      asArray(row?.linkedOrderNames).some((name) => normalizeLookupValue(name) === wantedOrder)
    )) || null;
    if (!matched?.id) return null;
    const matchedLinks = extractLinkedOrdersFromEnvoyItem(matched);
    if (matchedLinks.length > 0) {
      setLinkedOrders(matchedLinks);
      if (!priceTouchedRef.current && toAmountNumber(matched?.cashAmount) !== null) {
        setCombinedCashInput((prev) => prev === "" ? formatMoney(matched.cashAmount) : prev);
      }
    }
    return {
      deliveryOrderId: Number(matched.id),
      envoyCode: String(matched.envoyCode || "").trim() || null,
      companyAssigned: Boolean(matched.envoyCompany),
      companyName: String(matched.envoyCompany || "").trim(),
    };
  }

  async function fetchQueueRow(mid, targetOrderNumber = orderNum) {
    if (!mid || !targetOrderNumber) return null;
    const q = await dlvApi(`ext/admin/merchant-queue/${mid}`, { query: { limit: 500 } });
    return findDeliveryQueueRow(q?.items, targetOrderNumber);
  }

  async function resumeQueueRow(mid, row, { warmOnly: rowWarmOnly = false } = {}) {
    const normalized = normalizeDeliveryQueueRow(row);
    if (!normalized) return false;
    addLog(`Found in queue (row #${normalized.id})${normalized.hasError ? ` — HAS ERROR: ${normalized.errorType || "unknown"}` : ""}`);
    setQueueRow(normalized);
    populateEditFromRow(normalized);
    if (normalized.hasError) {
      addLog("Fix the error fields below, then click Create.");
      setShowEdit(true);
      setPhase("fix_errors");
    } else if (rowWarmOnly) {
      addLog("Queue row is ready. Opening the popup will continue the label flow.");
      setPhase("queue_ready");
    } else {
      await createNote(mid, normalized);
    }
    return true;
  }

  async function recoverExistingDeliveryOrder(mid, targetOrderNumber = orderNum) {
    const existing = await lookupExistingDeliveryOrder({ merchant: mid, query: targetOrderNumber });
    if (!existing?.deliveryOrderId) return false;
    const id = Number(existing.deliveryOrderId);
    setDeliveryOrderId(id);
    setOrderMap(targetOrderNumber, id, store, mid);
    addLog(`Recovered existing delivery order ID: ${id}`);
    if (existing.envoyCode) {
      setEnvoyCode(existing.envoyCode);
      applyResolvedCompany(existing.companyName);
      addLog(`Envoy: ${existing.envoyCode}${existing.companyName ? ` (${existing.companyName})` : ""}`);
      setPhase("company_select");
      return true;
    }
    try {
      const env = await dlvApi(`ext/admin/envoy-notes/for-order/${id}`);
      if (env?.code) {
        setEnvoyCode(env.code);
        applyResolvedCompany(env.company);
        addLog(`Envoy: ${env.code}`);
        setPhase("company_select");
        return true;
      }
    } catch {}
    try {
      const env = await dlvApi(`ext/admin/envoy-notes/assign-order/${id}`, { method: "POST" });
      if (env?.code) {
        setEnvoyCode(env.code);
        applyResolvedCompany(env.company);
        addLog(`Envoy: ${env.code}`);
        setPhase("company_select");
        return true;
      }
    } catch {}
    return false;
  }

  async function recoverQueueReference(rawValue) {
    const value = String(rawValue || "").trim();
    const merchantOrderRef = parseMerchantOrderReference(value);
    const mid = merchantOrderRef?.merchantId || merchantId;
    const targetOrder = merchantOrderRef?.orderNumber || (isDigitsOnly(value) ? value : orderNum);
    if (!mid || !targetOrder) return false;
    const row = await fetchQueueRow(mid, targetOrder);
    if (!row) return false;
    if (Number(mid) !== Number(merchantId)) {
      setMerchantId(Number(mid));
      saveMerchant(Number(mid), store);
    }
    setError(null);
    addLog("Found the order in the live merchant queue. Resuming...");
    return resumeQueueRow(mid, row, { warmOnly: false });
  }

  function getEnvoyItemForOrder(envDet, oid = deliveryOrderId) {
    const wantedId = Number(oid || 0);
    const items = Array.isArray(envDet?.items) ? envDet.items : [];
    return items.find(x => Number(x?.orderId || x?.order_id) === wantedId) || null;
  }

  function assertEnvoyItemMatchesOrder(item) {
    if (!item) throw new Error("Order is not attached to the selected envoy note.");
    if (!envoyItemMatchesOrderOrLinked(item, orderNum)) {
      const itemOrderName = normalizeLookupValue(item?.orderName || item?.order_name || "");
      throw new Error(`Envoy item mismatch: expected #${orderNum}, found #${itemOrderName}.`);
    }
  }

  async function fetchAssignedEnvoyForOrder(oid = deliveryOrderId) {
    const id = Number(oid || 0);
    if (!id) throw new Error("Create the delivery order before assigning envoy.");
    const assigned = await dlvApi(`ext/admin/envoy-notes/for-order/${id}`);
    if (!assigned?.code) throw new Error("Order is not attached to an envoy note yet.");
    return assigned;
  }

  function assertSelectedCompanyMatchesEnvoy(assigned) {
    const assignedName = normalizeCompanyName(assigned?.company);
    const assignedShort = normalizeCompanyName(assigned?.companyShort);
    if (companyId === "unassigned") {
      if (assignedName !== "unassigned" && assignedShort !== "unas") {
        throw new Error(`Order landed in ${assigned?.company || "another company"} instead of Unassigned.`);
      }
      return;
    }
    const expected = companies.find(c => String(c?.id) === String(companyId)) || null;
    if (!expected?.id) throw new Error("Select a valid envoy company before sending.");
    const expectedName = normalizeCompanyName(expected.name);
    const expectedShort = normalizeCompanyName(expected.short);
    if (assignedName !== expectedName && assignedShort !== expectedShort) {
      throw new Error(`Order landed in ${assigned?.company || "another company"} instead of ${expected.name}.`);
    }
  }

  async function resolveManualReference(rawValue) {
    const value = String(rawValue || "").trim();
    if (!value) throw new Error("Enter a Shopify order number, delivery ID, or envoy code.");

    // A raw Shopify/display order number (for example 81381) is not the same
    // as the delivery database ID (for example 48768). Require an explicit
    // `id:` prefix when an operator really intends to enter an internal ID so
    // an unresolved Shopify order can never be sent to ID-only API routes.
    const explicitId = parseExplicitDeliveryOrderId(value);
    if (explicitId) {
      return {
        deliveryOrderId: explicitId,
        envoyCode: null,
        companyAssigned: false,
        companyName: "",
      };
    }

    const merchantOrderRef = parseMerchantOrderReference(value);
    if (merchantOrderRef) {
      const existing = await lookupExistingDeliveryOrder({
        merchant: merchantOrderRef.merchantId,
        query: merchantOrderRef.orderNumber,
      });
      if (existing) return existing;
      throw new Error(
        `Shopify order #${merchantOrderRef.orderNumber} has not been created in Delivery yet. ` +
        "Fix any queue/city error and create the delivery order first."
      );
    }

    if (isDigitsOnly(value) && merchantId) {
      const existing = await lookupExistingDeliveryOrder({
        merchant: merchantId,
        query: value,
      });
      if (existing) return existing;
      throw new Error(
        `Shopify order #${normalizeLookupValue(value)} has not been created in Delivery yet. ` +
        "Fix any queue/city error and create the delivery order first."
      );
    }

    if (isDigitsOnly(value)) {
      throw new Error("Select the matching merchant before resolving a Shopify order number.");
    }

    if (merchantId) {
      const existing = await lookupExistingDeliveryOrder({
        merchant: merchantId,
        query: orderNum,
      });
      if (existing) return existing;
    }

    try {
      const envDet = await dlvApi(`admin/envoy-notes/${encodeURIComponent(value)}`);
      const items = Array.isArray(envDet?.items) ? envDet.items : [];
      const wantedCode = normalizeLookupValue(value);
      const wantedOrder = normalizeLookupValue(orderNum);
      const matchedItem = items.find(item => {
        const itemCode = normalizeLookupValue(item?.code);
        const itemOrderName = normalizeLookupValue(item?.order_name || item?.orderName);
        return itemCode === wantedCode || itemOrderName === wantedOrder;
      }) || null;

      const deliveryOrderId = Number(matchedItem?.orderId || matchedItem?.order_id || 0);
      if (!deliveryOrderId) {
        throw new Error("Envoy note found, but it does not contain this order.");
      }

      return {
        deliveryOrderId,
        envoyCode: String(envDet?.code || value).trim(),
        companyAssigned: Boolean(envDet?.company),
        companyName: String(envDet?.company || "").trim(),
      };
    } catch (e) {
      if (e?.status === 404) {
        throw new Error("Order not found in delivery records.");
      }
      throw e;
    }
  }

  async function init() {
    setBusy(true);
    setError(null);
    try {
      if (autoRunWhenHidden) console.warn(`[DLP-BG] init() start — store=${store}, orderNum=${orderNum}`);
      addLog("Loading delivery settings...");
      const bootstrap = await loadDeliveryBootstrap();
      if (autoRunWhenHidden) console.warn(`[DLP-BG] bootstrap loaded — configured=${bootstrap.configured}, merchants=${(bootstrap.merchants||[]).length}`);
      if (!bootstrap.configured) { setNotConfigured(true); setBusy(false); return; }

      const list = bootstrap.merchants || [];
      setMerchants(list);

      // Resolve merchant: per-store saved → store map → global saved → first available
      let mid = savedMerchant(store);
      if (!mid || !list.some(x => Number(x.id) === Number(mid))) {
        mid = merchantForStore(store);
      }
      if (!mid || !list.some(x => Number(x.id) === Number(mid))) {
        mid = list.length ? Number(list[0].id) : null;
      }
      if (mid) { setMerchantId(mid); saveMerchant(mid, store); }
      if (autoRunWhenHidden) console.warn(`[DLP-BG] resolved merchant=${mid} for store=${store}`);

      addLog("Loading companies & cities...");
      setCompanies(bootstrap.companies || []);
      setCities(bootstrap.cities || []);
      bootstrap.extrasPromise?.then((extras) => {
        setCompanies(asArray(extras?.companies));
        setCities(asArray(extras?.cities));
      }).catch(() => {});

      if (!mid) { setPhase("merchant_select"); setBusy(false); return; }
      populateEditFromOrder();
      const ready = preparedRef.current;
      preparedRef.current = null;
      if (!warmOnly && ready?.reason === "queue_row_error" && Number(ready.merchantId) === Number(mid)) {
        const row = normalizeDeliveryQueueRow(ready.queueRow);
        if (row?.hasError) {
          await resumeQueueRow(mid, row, { warmOnly: false });
          return;
        }
      }
      if (
        !warmOnly && ready?.ok && ready.deliveryOrderId && ready.envoyCode &&
        (!ready.merchantId || Number(ready.merchantId) === Number(mid))
      ) {
        const row = normalizeDeliveryQueueRow(ready.queueRow);
        if (row) {
          setQueueRow(row);
          populateEditFromRow(row);
        }
        const oid = Number(ready.deliveryOrderId);
        setDeliveryOrderId(oid);
        setOrderMap(orderNum, oid, store, mid);
        setEnvoyCode(ready.envoyCode);
        applyResolvedCompany(ready.company);
        addLog(`Delivery order ${oid} created with the fulfillment. Envoy: ${ready.envoyCode} (${ready.company || "unassigned"})`);
        setPhase("company_select");
        return;
      }
      if (warmOnly) {
        addLog("Delivery refs are ready. The order lookup starts when the popup opens.");
        setPhase("prefetched");
        return;
      }

      const cached = getCachedOrderId(orderNum, store, mid);
      let cachedExact = null;
      if (cached) {
        try {
          cachedExact = await lookupExistingDeliveryOrder({ merchant: mid, query: orderNum });
        } catch {
          cachedExact = null;
        }
      }
      if (cached && cachedExact && Number(cachedExact.deliveryOrderId) === Number(cached)) {
        addLog(`Cached delivery ID: ${cached}`);
        setDeliveryOrderId(cached);
        populateEditFromOrder();
        try {
          const env = await dlvApi(`ext/admin/envoy-notes/for-order/${cached}`);
          if (env?.code) {
            setEnvoyCode(env.code);
            applyResolvedCompany(env.company);
            addLog(`Envoy: ${env.code} (${env.company || "no company"})`);
            setPhase("company_select");
            setBusy(false);
            return;
          }
        } catch {}
      }

      await searchQueue(mid, { warmOnly });
    } catch (e) {
      if (autoRunWhenHidden) console.warn(`[DLP-BG] init() FAILED:`, e?.message || e);
      if (e?.status === 503) { setNotConfigured(true); setBusy(false); return; }
      setError(e?.message || "Init failed");
      setPhase("error");
    } finally {
      setBusy(false);
    }
  }

  async function searchQueue(mid, options = {}) {
    const isWarmOnly = options?.warmOnly === true;
    const retryAttempt = options?._retryAttempt || 0;
    // Fulfill now replays the order into Delivery before it returns, so the row
    // is normally there on the first search. Poll tightly at first for the
    // rare late row instead of making the operator wait 3s, then 6s, then 10s.
    const RETRY_DELAYS = [700, 1000, 1500, 2000, 3000, 4000, 5000, 7000, 10000, 15000];
    const MAX_BG_RETRIES = RETRY_DELAYS.length;

    if (retryAttempt === 0) setPhase("searching");
    addLog(retryAttempt > 0 ? `Retry #${retryAttempt}: searching queue for ${orderName}...` : `Searching queue for ${orderName}...`);
    try {
      if (autoRunWhenHidden) console.warn(`[DLP-BG] searchQueue() merchant=${mid}, orderNum=${orderNum}, attempt=${retryAttempt}`);
      const q = await dlvApi(`ext/admin/merchant-queue/${mid}`, { query: { limit: 500 } });
      const items = asArray(q?.items);
      if (autoRunWhenHidden) console.warn(`[DLP-BG] queue returned ${items.length} items, looking for orderNum="${orderNum}"`);
      const row = findDeliveryQueueRow(items, orderNum);

      if (row) {
        if (autoRunWhenHidden) console.warn(`[DLP-BG] FOUND in queue! row.id=${row.id}, hasError=${row.hasError}`);
        await resumeQueueRow(mid, row, { warmOnly: isWarmOnly });
      } else {
        if (!isWarmOnly && (retryAttempt === 0 || retryAttempt >= MAX_BG_RETRIES)) {
          try { if (await recoverExistingDeliveryOrder(mid, orderNum)) return; } catch {}
        }
        // --- Auto-retry logic for sidebar background processing ---
        if (autoRunWhenHidden && retryAttempt < MAX_BG_RETRIES) {
          const delay = RETRY_DELAYS[retryAttempt] || 20000;
          if (autoRunWhenHidden) console.warn(`[DLP-BG] NOT FOUND in queue for merchant=${mid}. Will retry in ${delay/1000}s (attempt ${retryAttempt + 1}/${MAX_BG_RETRIES})`);
          addLog(`Order not in queue yet. Retrying in ${delay/1000}s... (${retryAttempt + 1}/${MAX_BG_RETRIES})`);
          setPhase("searching"); // keep showing "Preparing" during retries
          await sleep(delay);
          return searchQueue(mid, { ...options, _retryAttempt: retryAttempt + 1 });
        }

        addLog("Not found in queue.");
        if (autoRunWhenHidden) console.warn(`[DLP-BG] NOT FOUND after ${retryAttempt} retries for merchant=${mid}. Setting phase=manual`);
        populateEditFromOrder();
        setPhase("manual");
      }
    } catch (e) {
      setError(e?.message || "Queue search failed");
      setPhase("error");
    }
  }

  async function handleFixAndCreate() {
    if (!queueRow || !merchantId) return;
    setBusy(true);
    setError(null);
    addLog("Saving fixes...");
    try {
      const updated = {
        ...queueRow,
        orderName: editFields.orderName || queueRow.orderName,
        customerName: editFields.customerName || queueRow.customerName,
        customerPhone: editFields.customerPhone || queueRow.customerPhone,
        city: editFields.city || queueRow.city,
        address: editFields.address || queueRow.address,
        cashAmount: editFields.cashAmount !== "" ? editFields.cashAmount : queueRow.cashAmount,
        description: editFields.description || queueRow.description,
        specialNote: editFields.notes || queueRow.specialNote,
      };
      const fixRes = await dlvApi(`ext/admin/merchant-queue/${merchantId}/update`, {
        method: "POST",
        body: { rows: [{ id: queueRow.id, orderName: updated.orderName, customerName: updated.customerName, customerPhone: updated.customerPhone, address: updated.address, city: updated.city, cashAmount: updated.cashAmount, description: updated.description, specialNote: updated.specialNote }] },
      });
      if (hasDeliveryUpdateErrors(fixRes)) {
        setError("Order still has errors. Check the fields and try again.");
        setBusy(false);
        return;
      }
      addLog("Fixes saved.");
      const corrected = { ...updated, hasError: false, errorType: "" };
      setQueueRow(corrected);
      setCityName(corrected.city || cityName);
      await createNote(merchantId, corrected);
    } catch (e) {
      setError(e?.message || "Fix failed");
    } finally {
      setBusy(false);
    }
  }

  async function createNote(mid, row) {
    setPhase("creating");
    setBusy(true);
    addLog("Creating delivery note...");
    try {
      if (row.hasError) {
        await dlvApi(`ext/admin/merchant-queue/${mid}/update`, {
          method: "POST",
          body: { rows: [{ id: row.id, orderName: row.orderName, customerName: row.customerName, customerPhone: row.customerPhone, address: row.address, city: row.city, cashAmount: row.cashAmount }] },
        });
      }

      const note = await dlvApi("ext/admin/merchant-notes/create", { method: "POST", query: { merchant_id: mid, force_new: true } });
      addLog(`Note #${note.id} created`);

      const addRes = await dlvApi(`ext/admin/merchant-notes/${note.id}/items`, { method: "POST", query: { merchant_id: mid }, body: { ids: [row.id] } });
      const oid = findCreatedDeliveryOrderId(addRes, row.id);
      if (!oid) {
        addLog("Order was already processed. Recovering its existing delivery record...");
        if (await recoverExistingDeliveryOrder(mid, orderNum)) return;
        const recoverableRow = normalizeDeliveryQueueRow({
          ...row,
          hasError: true,
          errorType: row.errorType || (!row.cityId ? "city" : "delivery"),
        });
        setQueueRow(recoverableRow);
        populateEditFromRow(recoverableRow);
        setShowEdit(true);
        setPhase("fix_errors");
        addLog("The queue row still needs correction. Review the city and apply the fix.");
        return;
      }
      setDeliveryOrderId(oid);
      setOrderMap(orderNum, oid, store, mid);
      addLog(`Order ID: ${oid}`);

      addLog("Assigning envoy note...");
      let env = null;
      // Retry assign-order up to 3 times (can 404 if propagation is delayed)
      for (let assignAttempt = 0; assignAttempt < 3; assignAttempt++) {
        try {
          if (assignAttempt > 0) { addLog(`Retrying assign (attempt ${assignAttempt + 1})...`); await sleep(1000 * assignAttempt); }
          env = await dlvApi(`ext/admin/envoy-notes/assign-order/${oid}`, { method: "POST" });
          break;
        } catch (assignErr) {
          if (assignErr?.status === 404 && assignAttempt < 2) continue;
          if (assignAttempt >= 2) {
            try { await dlvApi(`ext/admin/merchant-notes/${note.id}/approve`, { method: "POST" }); } catch {}
            try { await dlvApi(`admin/merchant-notes/${note.id}/receive`, { method: "POST", body: { order_ids: [oid] } }); } catch {}
            for (let i = 0; i < 20; i++) {
              await sleep(1000);
              try { env = await dlvApi(`ext/admin/envoy-notes/for-order/${oid}`); if (env?.code) break; env = null; } catch { env = null; }
            }
          }
        }
      }

      if (env?.code) {
        setEnvoyCode(env.code);
        applyResolvedCompany(env.company);
        addLog(`Envoy: ${env.code} (${env.company || "unassigned"})`);
        setPhase("company_select");
      } else {
        throw new Error("Envoy note not ready. Try again.");
      }
    } catch (e) {
      setError(e?.message || "Failed to create note");
      setPhase("error");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEdit() {
    if (!deliveryOrderId) return;
    setBusy(true);
    setError(null);
    addLog("Saving order changes...");
    try {
      const payload = {};
      if (editFields.orderName) payload.order_name = editFields.orderName;
      if (editFields.customerName) payload.customer_name = editFields.customerName;
      if (editFields.customerPhone) payload.customer_phone = editFields.customerPhone;
      if (editFields.city) payload.city = editFields.city;
      if (editFields.address) payload.address = editFields.address;
      if (editFields.description) payload.description = editFields.description;
      if (editFields.notes) payload.notes = editFields.notes;
      if (editFields.cashAmount !== "") payload.cash_amount = editFields.cashAmount;
      if (editFields.allowOpen === "1") payload.allow_open = true;
      if (editFields.allowOpen === "0") payload.allow_open = false;
      if (editFields.isChange === "1") payload.is_change = true;
      if (editFields.isChange === "0") payload.is_change = false;

      await dlvApi(`admin/verify/${deliveryOrderId}`, { method: "PUT", body: payload });
      setCityName(editFields.city || cityName);
      addLog("Order updated.");
      setShowEdit(false);
    } catch (e) {
      setError(e?.message || "Save failed");
    } finally {
      setBusy(false);
    }
  }

  const displayOrderName = useMemo(
    () => formatCombinedDisplayName(orderNum, linkedOrders) || orderName,
    [orderNum, orderName, linkedOrders],
  );
  const suggestedCombinedCash = useMemo(() => {
    if (linkedOrders.length === 0) return toAmountNumber(order?.total_price);
    return calculateCombinedCashAmount(order, linkedOrders);
  }, [order, linkedOrders]);

  const handleCombinedCashInputChange = useCallback((rawValue) => {
    priceTouchedRef.current = true;
    const text = String(rawValue ?? "");
    setCombinedCashInput(text);
    setPriceError("");
    const parsed = toAmountNumber(text);
    if (confirmedPrice !== null && (parsed === null || roundMoney(parsed) !== roundMoney(confirmedPrice))) {
      setPriceConfirmed(false);
    }
  }, [confirmedPrice]);

  const handleConfirmCombinedPrice = useCallback(async (overrideValue) => {
    if (!deliveryOrderId) {
      setPriceError("Wait until the delivery order is created before confirming price.");
      return false;
    }
    const raw = overrideValue !== undefined ? overrideValue : combinedCashInput;
    const parsed = toAmountNumber(raw);
    if (parsed === null || parsed < 0) {
      setPriceError("Enter a valid combined COD amount (0 or greater).");
      return false;
    }
    const normalized = roundMoney(parsed);
    setPriceSaving(true);
    setPriceError("");
    try {
      await dlvApi(`ext/admin/orders/${deliveryOrderId}/price`, {
        method: "PUT",
        body: {
          cash_amount: normalized,
          reason: `Combined cross-store COD confirmed (${displayOrderName})`,
          source: "shopify_collector",
        },
      });
      setField("cashAmount", normalized);
      setCombinedCashInput(formatMoney(normalized));
      setConfirmedPrice(normalized);
      setPriceConfirmed(true);
      addLog(`Combined COD price confirmed: ${formatMoney(normalized)} DH`);
      return true;
    } catch (e) {
      const msg = e?.message || "Failed to update combined COD price";
      setPriceError(msg);
      return false;
    } finally {
      setPriceSaving(false);
    }
  }, [deliveryOrderId, combinedCashInput, displayOrderName, setField, addLog]);

  const handleSearchLateLink = useCallback(async () => {
    const num = String(lateLinkQuery || "").trim().replace(/^#/, "");
    if (!num) return;
    setLateLinkLoading(true);
    setLateLinkError("");
    setLateLinkCandidate(null);
    try {
      const params = new URLSearchParams({
        limit: "1",
        search: num,
        store: "irranova",
        include_wrong_item_status: "false",
        include_purchase_orders: "false",
      }).toString();
      const res = await authFetch(`/api/orders?${params}`, { headers: authHeaders() });
      if (!res.ok) throw new Error(`Failed to search Irranova (${res.status})`);
      const js = await res.json();
      const found = Array.isArray(js?.orders) && js.orders.length ? js.orders[0] : null;
      if (!found) {
        setLateLinkError(`Irranova order #${num} not found.`);
      } else {
        setLateLinkCandidate(found);
      }
    } catch (e) {
      setLateLinkError(e?.message || "Search failed");
    } finally {
      setLateLinkLoading(false);
    }
  }, [lateLinkQuery]);

  const handleAttachLateLink = useCallback(async () => {
    if (!lateLinkCandidate?.id || !lateLinkCandidate?.number) return;
    setLateLinkLoading(true);
    setLateLinkError("");
    try {
      const nextList = [
        ...linkedOrders,
        {
          orderName: `#${String(lateLinkCandidate.number).replace(/^#/, "")}`,
          store: "irranova",
          cashAmount: toAmountNumber(lateLinkCandidate.total_price),
        },
      ];
      const nextCombined = calculateCombinedCashAmount(order, nextList);
      const res = await authFetch("/api/delivery-cross-store/link", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          primary_store: "irrakids",
          primary_order_number: orderNum,
          delivery_order_id: deliveryOrderId || null,
          fulfill_linked: lateLinkFulfill,
          combined_cash_amount: nextCombined,
          linked_orders: [
            {
              order_gid: String(lateLinkCandidate.id),
              order_number: String(lateLinkCandidate.number).replace(/^#/, ""),
              store: "irranova",
              cash_amount: toAmountNumber(lateLinkCandidate.total_price),
              description: summarizeOrderItemsDescription(lateLinkCandidate) || null,
            },
          ],
        }),
      });
      const js = await res.json().catch(() => ({}));
      if (!res.ok || js?.ok === false) {
        throw new Error(js?.detail || js?.errors?.[0]?.message || `Could not link order (${res.status})`);
      }
      const returnedLinks = extractLinkedOrdersFromEnvoyItem(js?.link, nextList);
      setLinkedOrders(returnedLinks);
      const updatedCash = toAmountNumber(js?.link?.cashAmount) ?? nextCombined;
      priceTouchedRef.current = false;
      setCombinedCashInput(formatMoney(updatedCash));
      setField("cashAmount", updatedCash);
      setPriceConfirmed(false);
      setConfirmedPrice(null);
      setLateLinkCandidate(null);
      setLateLinkQuery("");
      setShowLateLink(false);
      addLog(`Linked Irranova #${String(lateLinkCandidate.number).replace(/^#/, "")}. Confirm combined COD price before sending.`);
    } catch (e) {
      setLateLinkError(e?.message || "Failed to link Irranova order");
    } finally {
      setLateLinkLoading(false);
    }
  }, [lateLinkCandidate, linkedOrders, order, orderNum, deliveryOrderId, lateLinkFulfill, setField, addLog]);

  async function handleSend() {
    if (!deliveryOrderId) {
      setError("Create the delivery order before sending to partner.");
      return;
    }
    if (!canDispatchWithPriceCheck({
      linkedOrders,
      partnerSendOk: partnerSendState.ok,
      priceConfirmed,
      confirmedPrice,
      draftPrice: combinedCashInput,
    })) {
      setError("Confirm the combined COD price before sending this cross-store order to the delivery partner.");
      return;
    }
    setBusy(true);
    setError(null);
    addLog("Sending to partner...");
    let partnerRequestStarted = false;
    try {
      if (!envoyCode) throw new Error("Assign an envoy note before sending to partner.");
      if (!companyId) throw new Error("Select the envoy company before sending to partner.");
      // Persist corrected city (and other editable fields) on the delivery order itself
      const verifyPayload = {};
      const effectiveCity = cityName || editFields.city || "";
      if (!String(effectiveCity || "").trim()) throw new Error("Select a destination city before sending to partner.");
      if (effectiveCity) verifyPayload.city = effectiveCity;
      if (editFields.customerName) verifyPayload.customer_name = editFields.customerName;
      if (editFields.customerPhone) verifyPayload.customer_phone = editFields.customerPhone;
      if (editFields.address) verifyPayload.address = editFields.address;
      const updateRequests = [];
      if (Object.keys(verifyPayload).length > 0) {
        updateRequests.push(
          dlvApi(`admin/verify/${deliveryOrderId}`, { method: "PUT", body: verifyPayload })
            .then(() => addLog("Order details updated"))
        );
      }

      if (companyId && companyId !== "unassigned") {
        updateRequests.push(
          dlvApi(`admin/envoy-notes/items/${deliveryOrderId}/company`, { method: "PUT", body: { company_id: Number(companyId) } })
            .then((companyRes) => {
              if (companyRes?.success === false) throw new Error("Company assignment was not accepted.");
              addLog("Company set");
            })
        );
      } else if (companyId === "unassigned") {
        updateRequests.push(
          dlvApi(`admin/envoy-notes/items/${deliveryOrderId}/company`, { method: "PUT", body: { unassigned: true } })
            .then((companyRes) => {
              if (companyRes?.success === false) throw new Error("Unassigned envoy assignment was not accepted.");
            })
        );
      }
      await Promise.all(updateRequests);

      const assigned = await fetchAssignedEnvoyForOrder(deliveryOrderId);
      assertSelectedCompanyMatchesEnvoy(assigned);
      if (assigned?.code && assigned.code !== envoyCode) {
        setEnvoyCode(assigned.code);
        addLog(`Envoy moved to ${assigned.code}`);
      }
      applyResolvedCompany(assigned.company);

      const activeEnvoyCode = assigned.code || envoyCode;
      const envDet = await dlvApi(`admin/envoy-notes/${encodeURIComponent(activeEnvoyCode)}`);
      const item = getEnvoyItemForOrder(envDet, deliveryOrderId);
      assertEnvoyItemMatchesOrder(item);
      if (envoyNeedsNoPartnerSend(envDet)) {
        addLog(`${envDet.company || "This company"} has no partner API; the envoy note is the hand-over. Ready to print.`);
        setPartnerSendState(noPartnerApiSendState(envDet, { confirmed: true, companyId, cityName }));
        setPhase("ready_print");
        return;
      }

      const effectivePrice = (priceConfirmed && confirmedPrice !== null)
        ? Number(confirmedPrice)
        : Number(item?.price || editFields.cashAmount || order?.total_price || 0);
      const payload = {
        order_name: editFields.orderName || orderName,
        code: (item?.code || "").trim() || orderNum,
        fullname: (item?.fullname || editFields.customerName || order?.customer || "").trim(),
        phone: (item?.phone || editFields.customerPhone || order?.shipping_phone || "").trim(),
        partner_id: envDet?.partnerId || undefined,
        city: cityName || editFields.city || order?.shipping_city || "",
        address: (editFields.address || order?.shipping_address1 || cityName || "").trim(),
        price: effectivePrice,
        product: (item?.product || editFields.description || `Order ${orderName}`).trim(),
        qty: Number(item?.qty || 1),
        note: (item?.note || editFields.notes || "").trim() || "no",
        change: Number(item?.change || 0),
        openpackage: item?.openpackage != null ? Number(item.openpackage) : 1,
      };

      partnerRequestStarted = true;
      const sendResult = await dlvApi(`admin/envoy-notes/items/${deliveryOrderId}/send`, { method: "POST", body: payload });
      const partnerResponse = sendResult?.response;
      if (!partnerResponse || partnerResponse.ok !== true) {
        throw new Error(partnerResponse?.message || partnerResponse?.detail || "Partner rejected the order.");
      }
      addLog("Sent! Ready to print.");
      const optimisticSentState = { ok: true, message: partnerResponse?.message || "Sent successfully", sentAt: new Date().toISOString(), integrationFailure: false };
      setPartnerSendState(optimisticSentState);
      setPhase("ready_print");
    } catch (e) {
      setPartnerSendState({ ok: false, message: e?.message || "Send failed", sentAt: null, integrationFailure: partnerRequestStarted });
      setError(e?.message || "Send failed");
    } finally {
      setBusy(false);
    }
  }

  async function handlePrint() {
    if (!deliveryOrderId || printInFlight.current) return;
    if (!envoyCode || !selectedCompany?.id) {
      setError("Assign an envoy note before printing.");
      setPhase("company_select");
      return;
    }
    if (partnerSendState.ok !== true || confirmationOutdated(partnerSendState, { companyId, cityName })) {
      setError("Send to partner must succeed before printing.");
      setPhase("company_select");
      return;
    }
    const request = {
      delivery_order_id: String(deliveryOrderId),
      store: store || null,
      envoy_code: envoyCode,
      order_number: orderNum || null,
      company: selectedCompany.short || selectedCompany.name,
    };
    const signature = JSON.stringify(request);
    if (pendingPrint.current?.signature !== signature) {
      pendingPrint.current = { signature, requestId: createPrintRequestId() };
    }
    const sourceRect = printButtonRef.current?.getBoundingClientRect() || null;

    printInFlight.current = true;
    setBusy(true);
    setError(null);
    setPrintStatus(null);
    let queuedPayload = null;
    try {
      addLog("Sending label to print relay...");
      const result = await enqueueDeliveryLabel(request, pendingPrint.current.requestId, authFetch);
      pendingPrint.current = null;
      addLog(`Print queue receipt: ${result.job_id}`);
      setPrintStatus("success");
      setPhase("done");
      queuedPayload = {
        orderNumber: orderNum,
        jobId: result.job_id,
        request,
        sourceRect,
      };
    } catch (e) {
      setError(e.message || "Could not queue the label.");
      if (e?.status === 400 || e?.status === 409) {
        pendingPrint.current = null;
        refreshPartnerSendState(envoyCode, deliveryOrderId).catch(() => {});
      }
    } finally {
      printInFlight.current = false;
      setBusy(false);
    }
    if (queuedPayload && typeof onQueued === "function") {
      onQueued(queuedPayload);
    }
  }

  async function handleManualContinue() {
    const raw = String(manualId).trim();
    if (!raw) return;
    populateEditFromOrder();
    setBusy(true);
    setError(null);
    try {
      if (await recoverQueueReference(raw)) return;
      const resolved = await resolveManualReference(raw);
      const id = String(resolved.deliveryOrderId);
      setDeliveryOrderId(resolved.deliveryOrderId);
      setOrderMap(orderNum, resolved.deliveryOrderId, store, merchantId);
      addLog(`Using order ID: ${id}`);

      if (resolved.envoyCode) {
        setEnvoyCode(resolved.envoyCode);
        applyResolvedCompany(resolved.companyName);
        addLog(`Envoy: ${resolved.envoyCode}${resolved.companyName ? ` (${resolved.companyName})` : ""}`);
        setPhase("company_select");
        return;
      }

      try {
        const env = await dlvApi(`ext/admin/envoy-notes/for-order/${id}`);
        if (env?.code) { setEnvoyCode(env.code); applyResolvedCompany(env.company); addLog(`Envoy: ${env.code}`); setPhase("company_select"); return; }
      } catch {}
      try {
        const env = await dlvApi(`ext/admin/envoy-notes/assign-order/${id}`, { method: "POST" });
        if (env?.code) { setEnvoyCode(env.code); applyResolvedCompany(env.company); addLog(`Envoy: ${env.code}`); setPhase("company_select"); return; }
      } catch {}
      throw new Error("No envoy note found. Assign the order to an envoy note before printing.");
    } catch (e) {
      setError(e?.message || "Manual lookup failed");
    } finally {
      setBusy(false);
    }
  }

  function selectMerchant(mid) {
    setMerchantId(Number(mid));
    saveMerchant(Number(mid), store);
    if (!open) {
      populateEditFromOrder();
      setPhase("prefetched");
      return;
    }
    setBusy(true);
    searchQueue(Number(mid)).finally(() => setBusy(false));
  }

  async function handleRetry() {
    setError(null);
    setLog([]);
    setPhase("init");
    setQueueRow(null);
    setShowEdit(false);
    setPartnerSendState({ ok: null, message: "", sentAt: null, integrationFailure: false });
    initRan.current = false;
    init();
  }

  const selectedCompany = companyId && companyId !== "unassigned"
    ? companies.find(c => String(c?.id) === String(companyId)) || null
    : null;
  const orderTagMatch = useMemo(
    () => resolveCompanyFromOrderTags(order?.tags || []),
    [resolveCompanyFromOrderTags, order?.tags]
  );
  const selectedCompanyOrderTag = useMemo(() => {
    if (selectedCompany) {
      const tags = Array.isArray(order?.tags) ? order.tags : [];
      for (const rawTag of tags) {
        const wanted = normalizeTagValue(rawTag);
        if (!wanted) continue;
        const mappedTags = Array.isArray(selectedCompany?.tags) ? selectedCompany.tags : [];
        if (
          normalizeCompanyName(selectedCompany?.name) === wanted ||
          normalizeCompanyName(selectedCompany?.short) === wanted ||
          mappedTags.some((tag) => normalizeTagValue(tag) === wanted)
        ) {
          return String(rawTag).trim();
        }
      }
      return (Array.isArray(selectedCompany?.tags) && selectedCompany.tags.length > 0)
        ? String(selectedCompany.tags[0]).trim()
        : "";
    }
    return orderTagMatch?.tag || "";
  }, [selectedCompany, order?.tags, orderTagMatch]);
  const companyCities = useMemo(() => selectedCompany ? getCompanyCities(selectedCompany) : [], [selectedCompany]);
  const allCityOptions = useMemo(() => companyCities.length ? companyCities : cities, [companyCities, cities]);
  const filteredCities = useMemo(() => {
    if (!cityName) return allCityOptions.slice(0, 15);
    return allCityOptions.filter(c => String(c).toLowerCase().includes(cityName.toLowerCase())).slice(0, 15);
  }, [allCityOptions, cityName]);
  const sendActionLabel = companyStepActionLabel(selectedCompany, partnerSendState);
  const confirmsOnly = sendActionLabel === "Confirm Envoy & City";
  const queueState = useMemo(() => {
    if (phase === "fix_errors" || phase === "manual" || phase === "error") {
      return { statusKey: "information_error", statusLabel: "Information error" };
    }
    if (phase === "company_select" || ((phase === "ready_print" || phase === "done") && envoyCode && partnerSendState.ok !== true)) {
      return {
        statusKey: "waiting_partner",
        statusLabel: partnerSendState.ok === false
          ? "Partner refused; resend"
          : (confirmsOnly ? "Confirm envoy & city" : "Waiting to send to partner"),
      };
    }
    if ((phase === "ready_print" || phase === "done") && envoyCode && companyId && partnerSendState.ok === true) {
      return { statusKey: "ready_to_print", statusLabel: "Ready to print" };
    }
    return { statusKey: "preparing", statusLabel: "Preparing" };
  }, [phase, envoyCode, companyId, partnerSendState.ok, confirmsOnly]);
  // A confirmed no-API envoy (Marrakech) keeps its company and city editable,
  // so the parcel can still be moved to a carrier before its label prints. A
  // carrier that already accepted the parcel is not offered again: re-sending
  // would leave a ghost parcel at the first carrier.
  const needsControlPayload = queueState.statusKey === "waiting_partner"
    || queueState.statusKey === "information_error"
    || (queueState.statusKey === "ready_to_print" && Boolean(partnerSendState.noPartnerApi));

  const requiresPriceConfirmation = isCombinedPriceConfirmationRequired(linkedOrders, partnerSendState.ok);
  const priceCheckSatisfied = canDispatchWithPriceCheck({
    linkedOrders,
    partnerSendOk: partnerSendState.ok,
    priceConfirmed,
    confirmedPrice,
    draftPrice: combinedCashInput,
  });

  // Use a ref to track the last emitted key values and avoid infinite loops
  const lastEmitRef = useRef("");
  useEffect(() => {
    if (typeof onStateChange !== "function") return;
    // Build a lightweight fingerprint of the values that matter for the parent
    const fingerprint = [
      order?.id, orderNum, displayOrderName, linkedOrders.length, queueState.statusKey, deliveryOrderId, envoyCode,
      selectedCompany?.name, selectedCompanyOrderTag, error, phase, busy,
      companyId, cityName, partnerSendState?.ok, partnerSendState?.message, printStatus,
      sendActionLabel, combinedCashInput, priceConfirmed, confirmedPrice, priceSaving, priceError,
    ].join("|");
    if (fingerprint === lastEmitRef.current) return;
    lastEmitRef.current = fingerprint;

    if (autoRunWhenHidden) console.warn(`[DLP-BG] onStateChange emit — phase=${phase}, statusKey=${queueState.statusKey}, merchant=${merchantId}, store=${store}, orderNum=${orderNum}, error=${error || 'none'}`);

    onStateChange({
      orderId: String(order?.id || ""),
      orderNumber: orderNum,
      displayOrderName,
      linkedOrders,
      primaryCashAmount: toAmountNumber(order?.total_price),
      suggestedCombinedCash,
      combinedCashInput,
      priceConfirmed,
      confirmedPrice,
      priceSaving,
      priceError,
      requiresPriceConfirmation,
      priceCheckSatisfied,
      statusKey: queueState.statusKey,
      statusLabel: queueState.statusLabel,
      deliveryOrderId: deliveryOrderId ? String(deliveryOrderId) : "",
      envoyCode: envoyCode || "",
      companyName: selectedCompany?.name || orderTagMatch?.company?.name || "",
      deliveryTag: selectedCompanyOrderTag || "",
      error: error || "",
      phase,
      busy,
      companies: needsControlPayload ? companies : [],
      companyId,
      cityName,
      cityOptions: needsControlPayload ? filteredCities : [],
      allCityOptions: needsControlPayload ? allCityOptions : [],
      globalCities: needsControlPayload ? cities : [],
      partnerSendState,
      printStatus,
      sendActionLabel,
      actions: {
        setCompanyId,
        setCityName,
        setEditCity: (v) => { setField("city", v); setCityName(v); },
        setCombinedCashInput: handleCombinedCashInputChange,
        handleConfirmCombinedPrice,
        handleSend,
        handlePrint: () => handlePrint(),
        handleFixAndCreate,
        handleRetry,
      },
    });
  }, [onStateChange, order?.id, orderNum, displayOrderName, linkedOrders, suggestedCombinedCash, combinedCashInput, priceConfirmed, confirmedPrice, priceSaving, priceError, requiresPriceConfirmation, priceCheckSatisfied, queueState, deliveryOrderId, envoyCode, selectedCompany?.name, orderTagMatch?.company?.name, selectedCompanyOrderTag, error, phase, busy, needsControlPayload, companies, companyId, cityName, filteredCities, allCityOptions, cities, partnerSendState, printStatus, sendActionLabel, handleCombinedCashInputChange, handleConfirmCombinedPrice]);
  const companyStepDone = partnerSendState.ok === true;
  const companyStepActive = phase === "company_select" || ((phase === "ready_print" || phase === "done") && !companyStepDone);
  const companyStepCls = companyStepDone
    ? "border-green-300 bg-green-50"
    : companyStepActive
      ? "border-blue-300 bg-blue-50 ring-2 ring-blue-200"
      : "border-gray-200 bg-gray-50 opacity-60";
  const showPartnerSendControls = Boolean(deliveryOrderId) && (phase === "company_select" || phase === "ready_print" || phase === "done");
  const showPartnerSendButton = showPartnerSendControls && Boolean(envoyCode) && partnerSendState.ok !== true;
  const partnerSendLabel = sendActionLabel;
  const partnerSendStatusText = partnerSendState.noPartnerApi
    ? partnerSendState.message
    : partnerSendState.ok === true
    ? `Sent successfully${partnerSendState.sentAt ? ` at ${partnerSendState.sentAt}` : ""}`
    : partnerSendState.ok === false
      ? (partnerSendState.message || "Last send failed")
      : (envoyCode ? "Not sent to partner yet" : "Create or assign an envoy note first");
  const canSendToPartner = Boolean(deliveryOrderId && envoyCode && companyId && String(cityName || editFields.city || "").trim())
    && partnerSendState.ok !== true
    && priceCheckSatisfied;
  const canPrintLabel = Boolean(deliveryOrderId) && (phase === "ready_print" || phase === "done") && Boolean(envoyCode) && Boolean(companyId) && partnerSendState.ok === true;

  if (!open) return null;

  if (notConfigured) {
    return (
      <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={onClose}>
        <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-md w-full mx-4 border border-gray-200" onClick={e => e.stopPropagation()}>
          <div className="text-center mb-4">
            <div className="w-12 h-12 mx-auto mb-3 rounded-full bg-amber-100 flex items-center justify-center text-2xl">&#9888;</div>
            <div className="text-lg font-bold text-gray-900">Delivery Backend Not Configured</div>
          </div>
          <div className="text-sm text-gray-600 text-center mb-4">
            Set the <code className="px-1 py-0.5 bg-gray-100 rounded text-xs">DELVERY_BACKEND_URL</code> and <code className="px-1 py-0.5 bg-gray-100 rounded text-xs">DELVERY_ADMIN_TOKEN</code> environment variables on the server.
          </div>
          <button onClick={onClose} className="w-full px-4 py-2.5 rounded-xl bg-gray-200 text-gray-800 text-sm font-semibold hover:bg-gray-300">Close</button>
        </div>
      </div>
    );
  }

  const stepOrder = ["init", "searching", "fix_errors", "creating", "company_select", "ready_print", "done"];
  const stepDone = (s) => stepOrder.indexOf(phase) > stepOrder.indexOf(s);
  const stepActive = (s) => phase === s;
  const stepCls = (s) => stepDone(s) ? "border-green-300 bg-green-50" : stepActive(s) ? "border-blue-300 bg-blue-50 ring-2 ring-blue-200" : "border-gray-200 bg-gray-50 opacity-60";

  const editSection = (
    <div className={`rounded-xl border p-3 transition-all ${showEdit ? "border-indigo-300 bg-indigo-50" : "border-gray-200 bg-gray-50"}`}>
      <button
        onClick={() => setShowEdit(!showEdit)}
        className="w-full flex items-center justify-between text-sm font-semibold text-gray-800"
      >
        <span className="flex items-center gap-2">
          <span className="text-base">&#9998;</span> Edit Order Info
          {queueRow?.hasError && <span className="text-[10px] font-bold text-red-600 bg-red-100 px-1.5 py-0.5 rounded-full border border-red-200">ERROR: {queueRow.errorType || "fix needed"}</span>}
        </span>
        <span className="text-gray-400">{showEdit ? "▲" : "▼"}</span>
      </button>
      {showEdit && (
        <div className="mt-3 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Order #</label>
              <input value={editFields.orderName} onChange={e => setField("orderName", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
            </div>
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Customer</label>
              <input value={editFields.customerName} onChange={e => setField("customerName", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Phone</label>
              <input value={editFields.customerPhone} onChange={e => setField("customerPhone", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
            </div>
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">City</label>
              <CityDropdown
                value={editFields.city}
                onChange={v => { setField("city", v); setCityName(v); }}
                options={cities}
                placeholder="City"
                inputClassName={`w-full text-sm border rounded-lg px-2 py-1.5 ${queueRow?.hasError && queueRow?.errorType === "city" ? "border-red-400 bg-red-50" : "border-gray-300"}`}
              />
            </div>
          </div>
          <div>
            <label className="text-[10px] font-semibold text-gray-500 uppercase">Address</label>
            <input value={editFields.address} onChange={e => setField("address", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Cash Amount</label>
              <input type="number" value={editFields.cashAmount} onChange={e => setField("cashAmount", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
            </div>
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Description</label>
              <input value={editFields.description} onChange={e => setField("description", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
            </div>
          </div>
          <div>
            <label className="text-[10px] font-semibold text-gray-500 uppercase">Notes</label>
            <input value={editFields.notes} onChange={e => setField("notes", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Allow Open</label>
              <select value={editFields.allowOpen} onChange={e => setField("allowOpen", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5">
                <option value="">Unchanged</option>
                <option value="1">Yes</option>
                <option value="0">No</option>
              </select>
            </div>
            <div>
              <label className="text-[10px] font-semibold text-gray-500 uppercase">Is Change</label>
              <select value={editFields.isChange} onChange={e => setField("isChange", e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5">
                <option value="">Unchanged</option>
                <option value="1">Yes</option>
                <option value="0">No</option>
              </select>
            </div>
          </div>
          {phase === "fix_errors" ? (
            <button onClick={handleFixAndCreate} disabled={busy} className="w-full px-3 py-2.5 rounded-xl bg-green-600 text-white text-sm font-bold hover:bg-green-700 disabled:opacity-50 active:scale-[.98] shadow-md">
              {busy ? "Working..." : "Apply Fixes & Create"}
            </button>
          ) : deliveryOrderId ? (
            <button onClick={handleSaveEdit} disabled={busy} className="w-full px-3 py-2 rounded-xl bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 disabled:opacity-50 active:scale-[.98]">
              {busy ? "Saving..." : "Save Changes"}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full mx-4 border border-gray-200 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between flex-shrink-0">
          <div>
            <div className="text-lg font-bold text-gray-900">Delivery Label</div>
            <div className="text-sm text-gray-500 flex flex-wrap items-center gap-1.5">
              <span>Order {displayOrderName}</span>
              {linkedOrders.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-purple-100 border border-purple-200 px-2 py-0.5 text-[10px] font-bold text-purple-800">
                  Combined (1 Irrakids parcel)
                </span>
              )}
              {activeExchangeFor && (
                <span className="inline-flex items-center rounded-full bg-amber-100 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                  ⇄ Exchange {activeExchangeFor}{activeExchangeStore ? ` (${activeExchangeStore})` : ""}
                </span>
              )}
            </div>
          </div>
          <button onClick={onClose} className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 flex items-center justify-center text-gray-500 text-lg">&times;</button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
          {/* Merchant selector */}
          {(phase === "merchant_select" || (merchants.length > 1 && !busy)) && (
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-gray-600">Merchant:</span>
              <select
                value={merchantId || ""}
                onChange={e => selectMerchant(e.target.value)}
                className="flex-1 text-sm border border-gray-300 rounded-lg px-2 py-1.5"
              >
                <option value="">Select merchant...</option>
                {merchants.map(m => <option key={m.id} value={m.id}>{m.name} (#{m.id})</option>)}
              </select>
            </div>
          )}

          {/* Step 1: Search & Create */}
          <div className={`rounded-xl border p-3 transition-all ${stepCls("creating")}`}>
            <div className="flex items-center gap-2 mb-1">
              <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${stepDone("creating") ? "bg-green-500 text-white" : "bg-gray-300 text-white"}`}>
                {stepDone("creating") ? "✓" : "1"}
              </span>
              <span className="text-sm font-semibold text-gray-800">Find &amp; Create</span>
              {(phase === "searching" || phase === "creating") && busy && <span className="text-xs text-blue-600 animate-pulse">Working...</span>}
            </div>
            {stepDone("creating") && deliveryOrderId && (
              <div className="text-xs text-green-700 ml-8">Order ID: {deliveryOrderId} &middot; Envoy: {envoyCode || "—"}</div>
            )}
            {phase === "fix_errors" && (
              <div className="ml-8 mt-2">
                <div className="text-xs text-red-700 mb-2">This order has errors in the queue. Fix the fields below then create.</div>
                <button onClick={handleFixAndCreate} disabled={busy} className="w-full px-3 py-2 rounded-xl bg-blue-600 text-white text-sm font-bold hover:bg-blue-700 disabled:opacity-50 active:scale-[.98]">
                  {busy ? "Working..." : "Fix & Create"}
                </button>
              </div>
            )}
          </div>

          {/* Edit Order Info (collapsible) */}
          {(phase === "fix_errors" || phase === "company_select" || phase === "ready_print" || phase === "done") && editSection}

          {/* Cross-store Irranova link & Pre-dispatch Price Correction Step */}
          {showPartnerSendControls && String(store || "").trim().toLowerCase() === "irrakids" && partnerSendState.ok !== true && (
            <div className="rounded-xl border border-purple-200 bg-purple-50/70 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-bold text-purple-900">
                  Cross-store items (Irrakids + Irranova)
                </div>
                <button
                  type="button"
                  onClick={() => { setShowLateLink((v) => !v); setLateLinkError(""); }}
                  className="text-[11px] font-semibold text-purple-700 hover:underline"
                >
                  {showLateLink ? "Hide" : "+ Link Irranova order"}
                </button>
              </div>
              {linkedOrders.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {linkedOrders.map((l, idx) => (
                    <span key={`${l.orderName}-${idx}`} className="inline-flex items-center gap-1 rounded-full bg-white border border-purple-200 px-2 py-0.5 text-[11px] font-semibold text-purple-900">
                      + {l.orderName} ({l.store || "irranova"}){l.cashAmount != null ? ` · ${formatMoney(l.cashAmount)} DH` : ""}
                    </span>
                  ))}
                </div>
              )}
              {showLateLink && (
                <div className="rounded-lg border border-purple-200 bg-white p-2.5 space-y-2">
                  <div className="flex gap-2">
                    <input
                      value={lateLinkQuery}
                      onChange={(e) => setLateLinkQuery(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") handleSearchLateLink(); }}
                      placeholder="Irranova order # (e.g. 20002)"
                      className="flex-1 text-xs border border-gray-300 rounded-lg px-2 py-1.5"
                    />
                    <button
                      type="button"
                      onClick={handleSearchLateLink}
                      disabled={lateLinkLoading || !lateLinkQuery.trim()}
                      className="px-3 py-1.5 rounded-lg bg-purple-600 text-white text-xs font-bold hover:bg-purple-700 disabled:opacity-50"
                    >
                      {lateLinkLoading ? "…" : "Find"}
                    </button>
                  </div>
                  {lateLinkError && <div className="text-[11px] text-red-700">{lateLinkError}</div>}
                  {lateLinkCandidate && (
                    <div className="rounded-lg border border-purple-100 bg-purple-50 p-2 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-purple-950">Irranova #{String(lateLinkCandidate.number || "").replace(/^#/, "")}</span>
                        <span className="font-bold text-purple-900">{formatMoney(lateLinkCandidate.total_price)} DH</span>
                      </div>
                      <div className="text-[11px] text-gray-700 truncate">
                        {lateLinkCandidate.customer || "Unknown customer"}{lateLinkCandidate.shipping_city ? ` · ${lateLinkCandidate.shipping_city}` : ""}
                      </div>
                      <label className="flex items-center gap-2 text-[11px] text-gray-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={lateLinkFulfill}
                          onChange={(e) => setLateLinkFulfill(e.target.checked)}
                          className="rounded accent-purple-600"
                        />
                        <span>Also fulfill this Irranova order on Shopify</span>
                      </label>
                      <button
                        type="button"
                        onClick={handleAttachLateLink}
                        disabled={lateLinkLoading}
                        className="w-full px-3 py-1.5 rounded-lg bg-purple-700 text-white text-xs font-bold hover:bg-purple-800 disabled:opacity-50"
                      >
                        {lateLinkLoading ? "Linking…" : "Link to this Irrakids parcel"}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {requiresPriceConfirmation && (
                <div className={`rounded-xl border-2 p-3 space-y-2 ${priceCheckSatisfied ? "border-green-300 bg-green-50" : "border-amber-400 bg-amber-50"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-gray-900">
                      Price Correction Step (Required before dispatch)
                    </span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${priceCheckSatisfied ? "bg-green-200 text-green-900" : "bg-amber-200 text-amber-900"}`}>
                      {priceCheckSatisfied ? "✓ Confirmed" : "Confirm COD"}
                    </span>
                  </div>
                  <div className="text-[11px] text-gray-700 space-y-0.5">
                    <div>Irrakids {orderName}: <strong>{formatMoney(order?.total_price)} DH</strong></div>
                    {linkedOrders.map((l, idx) => (
                      <div key={`p-${l.orderName}-${idx}`}>
                        {l.store || "Irranova"} {l.orderName}: <strong>{l.cashAmount != null ? `${formatMoney(l.cashAmount)} DH` : "—"}</strong>
                      </div>
                    ))}
                    {suggestedCombinedCash != null && (
                      <div className="text-purple-900">Suggested combined total: <strong>{formatMoney(suggestedCombinedCash)} DH</strong></div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={combinedCashInput}
                      onChange={(e) => handleCombinedCashInputChange(e.target.value)}
                      placeholder="Combined COD (DH)"
                      className="flex-1 text-sm font-bold border border-amber-300 bg-white rounded-lg px-2.5 py-1.5"
                    />
                    <button
                      type="button"
                      onClick={() => handleConfirmCombinedPrice()}
                      disabled={priceSaving || combinedCashInput === ""}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold text-white disabled:opacity-50 ${priceCheckSatisfied ? "bg-green-600 hover:bg-green-700" : "bg-amber-600 hover:bg-amber-700"}`}
                    >
                      {priceSaving ? "Saving…" : (priceCheckSatisfied ? "✓ Saved" : "Confirm Price")}
                    </button>
                  </div>
                  {priceError && <div className="text-[11px] text-red-700 font-semibold">{priceError}</div>}
                  {!priceCheckSatisfied && (
                    <div className="text-[11px] text-amber-900">
                      Confirm the final combined COD total so the delivery company and partner dashboard receive the full price of both items.
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 2: Company & Send */}
          <div className={`rounded-xl border p-3 transition-all ${companyStepCls}`}>
            <div className="flex items-center gap-2 mb-1">
              <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${companyStepDone ? "bg-green-500 text-white" : "bg-gray-300 text-white"}`}>
                {companyStepDone ? "✓" : "2"}
              </span>
              <span className="text-sm font-semibold text-gray-800">Send to Partner</span>
            </div>
            {showPartnerSendControls && (
              <div className="ml-8 mt-2 space-y-2">
                <div className="rounded-xl border border-indigo-200 bg-white px-3 py-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-indigo-700">Envoy company</div>
                  <div className="mt-1 text-sm font-bold text-gray-900">
                    {selectedCompany
                      ? `${selectedCompany.name}${selectedCompany.short ? ` (${selectedCompany.short})` : ""}`
                      : "Waiting for envoy company assignment"}
                  </div>
                  <div className="mt-1 text-[11px] text-gray-600">
                    Delivery tag: <span className="font-semibold text-gray-800">{selectedCompanyOrderTag || "—"}</span>
                  </div>
                </div>
                <select value={companyId} onChange={e => setCompanyId(e.target.value)} className="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5">
                  <option value="">Select company...</option>
                  <option value="unassigned">Unassigned</option>
                  {companies.map(c => <option key={c.id} value={c.id}>{c.name} ({c.short})</option>)}
                </select>
                {selectedCompany && (
                  <div className="text-[11px] text-gray-600">
                    Using the envoy company already matched for this order. Change it only if needed.
                  </div>
                )}
                <CityDropdown
                  value={cityName}
                  onChange={v => setCityName(v)}
                  options={allCityOptions}
                  placeholder="City"
                  inputClassName="w-full text-sm border border-gray-300 rounded-lg px-2 py-1.5"
                />
                {showPartnerSendButton && (
                  <button
                    onClick={handleSend}
                    disabled={busy || !canSendToPartner}
                    className="w-full px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-bold hover:bg-blue-700 disabled:opacity-50 active:scale-[.98] shadow-md"
                  >
                    {busy ? "Sending..." : partnerSendLabel}
                  </button>
                )}
                {partnerSendState.ok === false && (
                  <div className="text-xs text-red-700">
                    No label until the partner accepts this order. Fix the reason below and resend, or choose another company.
                  </div>
                )}
                <div className={`text-xs ${partnerSendState.ok === true ? "text-green-700" : partnerSendState.ok === false ? "text-red-700" : "text-amber-700"}`}>
                  {partnerSendStatusText}
                </div>
              </div>
            )}
          </div>

          {/* Step 3: Print */}
          <div className={`rounded-xl border p-3 transition-all ${stepCls("ready_print")}`}>
            <div className="flex items-center gap-2 mb-1">
              <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${stepDone("ready_print") ? "bg-green-500 text-white" : "bg-gray-300 text-white"}`}>
                {stepDone("ready_print") ? "✓" : "3"}
              </span>
              <span className="text-sm font-semibold text-gray-800">Print Label</span>
            </div>
            {canPrintLabel && (
              <div className="ml-8 mt-2 space-y-2">
                <button
                  ref={printButtonRef}
                  onClick={() => handlePrint()}
                  disabled={busy}
                  className="w-full px-4 py-2.5 rounded-xl bg-green-600 text-white text-sm font-bold hover:bg-green-700 disabled:opacity-50 active:scale-[.98] shadow-md flex items-center justify-center gap-2"
                >
                  {busy ? (
                    <><span className="animate-spin">⏳</span> Sending to printer...</>
                  ) : (
                    <><span className="text-lg">&#128424;</span> Print Label</>
                  )}
                </button>
                {printStatus === "success" && (
                  <div className="text-xs text-green-700 mt-1 text-center font-semibold">
                    Sent to printer agent. The order is queued and you can move to the next lookup.
                  </div>
                )}
                <button
                  onClick={async () => {
                    const id = deliveryOrderId;
                    if (!id) return;
                    // Open now, inside the click, so the popup is not blocked.
                    const win = window.open("", "_blank", LABEL_WINDOW_FEATURES);
                    try {
                      await openLabelWindow(id, envoyCode, win);
                    } catch (e) {
                      setError(e?.message || "Could not open the label");
                    }
                  }}
                  className="w-full px-3 py-1.5 rounded-lg border border-gray-300 text-xs text-gray-600 hover:bg-gray-50"
                >
                  Open label in browser
                </button>
              </div>
            )}
          </div>

          {/* Manual ID fallback */}
          {phase === "manual" && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
              <div className="text-sm font-semibold text-amber-900 mb-2">Order not found in queue</div>
              <div className="text-xs text-amber-800 mb-3">
                The order may have already been processed. Enter its Shopify order number, a merchant-order reference like {merchantId ? `${merchantId}-${orderNum}` : `7-${orderNum}`}, or an envoy code. To use a known internal delivery ID, prefix it with <span className="font-mono">id:</span> (for example <span className="font-mono">id:48768</span>).
              </div>
              <input
                value={manualId}
                onChange={e => setManualId(e.target.value)}
                placeholder="Delivery Order ID or Envoy Code"
                className="w-full text-sm border border-amber-300 rounded-lg px-3 py-2 mb-2"
              />
              <div className="flex gap-2">
                <button onClick={handleManualContinue} disabled={!manualId.trim() || busy} className="flex-1 px-3 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold disabled:opacity-50">
                  {busy ? "Loading..." : "Continue Flow"}
                </button>
              </div>
              <div className="text-[11px] text-amber-800 mt-2">
                The label prints from the flow once the order is in its envoy company.
              </div>
            </div>
          )}

          {/* Error */}
          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3">
              <div className="text-sm text-red-800 font-semibold mb-1">Error</div>
              <div className="text-xs text-red-700">{error}</div>
              <button onClick={handleRetry} className="mt-2 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700">Retry</button>
            </div>
          )}

          {/* Log */}
          {log.length > 0 && (
            <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 max-h-32 overflow-y-auto">
              <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-1">Activity Log</div>
              {log.map((msg, i) => (
                <div key={i} className="text-xs text-gray-600 flex items-start gap-1.5">
                  <span className="text-gray-400 mt-0.5 flex-shrink-0">&#8226;</span>
                  <span>{msg}</span>
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-gray-100 flex justify-end gap-2 flex-shrink-0">
          <button onClick={onClose} className="px-4 py-2 rounded-xl border border-gray-300 text-sm font-semibold text-gray-700 hover:bg-gray-50">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
