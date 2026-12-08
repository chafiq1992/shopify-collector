"""Tests for GET /api/orders/customer-recent (cross-store customer history for ch exchanges)."""
import asyncio
import uuid

import pytest
from fastapi.testclient import TestClient

from backend.app import main, models
from backend.app.auth_routes import _issue_token
from backend.app.db import SessionLocal, engine


def _run(coro):
    return asyncio.get_event_loop_policy().new_event_loop().run_until_complete(coro)


@pytest.fixture(scope="module")
def auth_client():
    async def _setup():
        async with engine.begin() as conn:
            await conn.run_sync(models.Base.metadata.create_all)
        async with SessionLocal() as db:
            user = models.User(
                email=f"cust-recent-{uuid.uuid4().hex[:8]}@example.test",
                name="lookup agent",
                password_hash="x",
                role="collector",
            )
            db.add(user)
            await db.commit()
            await db.refresh(user)
            tok = _issue_token(user)
        await engine.dispose()
        return tok

    tok = _run(_setup())
    return TestClient(main.app), {"Authorization": f"Bearer {tok}"}


def test_customer_recent_combines_both_stores_excludes_current_and_sorts_newest_first(auth_client, monkeypatch):
    client, headers = auth_client

    async def fake_resolve(store=None):
        sk = (store or "irrakids").strip().lower()
        return (f"{sk}.myshopify.com", "shpat_test", None)

    def _order_node(oid, name, created_at, phone, title, price):
        return {
            "id": oid,
            "name": name,
            "createdAt": created_at,
            "cancelledAt": None,
            "displayFulfillmentStatus": "FULFILLED",
            "displayFinancialStatus": "PENDING",
            "tags": ["cod"],
            "totalPriceSet": {"shopMoney": {"amount": price, "currencyCode": "MAD"}},
            "customer": {"displayName": "Chafiq", "phone": phone},
            "shippingAddress": {"name": "Chafiq", "phone": phone, "city": "Marrakech"},
            "billingAddress": {"name": "Chafiq", "phone": phone, "city": "Marrakech"},
            "lineItems": {"nodes": [{"title": title, "quantity": 1, "variantTitle": "40"}]},
        }

    async def fake_graphql(query, variables=None, store=None):
        sk = (store or "irrakids").strip().lower()
        if sk == "irrakids":
            return {
                "customers": {
                    "nodes": [
                        {
                            "id": "gid://shopify/Customer/1",
                            "displayName": "Chafiq",
                            "phone": "+212618182056",
                            "orders": {
                                "nodes": [
                                    # Current exchange order — must be excluded!
                                    _order_node("gid://shopify/Order/183500", "#183500", "2026-12-08T14:00:00Z", "+212618182056", "New Shoes", "250.00"),
                                    # Prior Irrakids order — must appear
                                    _order_node("gid://shopify/Order/182900", "#182900", "2026-12-03T09:30:00Z", "0618182056", "Old Shoes", "249.00"),
                                ]
                            },
                        }
                    ]
                },
                "orders": {
                    "nodes": [
                        # Duplicate of 182900 (deduped) + unrelated phone (filtered out)
                        _order_node("gid://shopify/Order/182900", "#182900", "2026-12-03T09:30:00Z", "0618182056", "Old Shoes", "249.00"),
                        _order_node("gid://shopify/Order/182901", "#182901", "2026-12-04T09:30:00Z", "0699999999", "Wrong Person", "100.00"),
                    ]
                },
            }
        return {
            "customers": {"nodes": []},
            "orders": {
                "nodes": [
                    # Prior Irranova order — newer than 182900 so should sort first
                    _order_node("gid://shopify/Order/110827", "#110827", "2026-12-06T11:00:00Z", "212618182056", "Irranova Sneakers", "219.99"),
                ]
            },
        }

    monkeypatch.setattr(main, "resolve_store_settings_effective", fake_resolve)
    monkeypatch.setattr(main, "shopify_graphql", fake_graphql)

    resp = client.get(
        "/api/orders/customer-recent",
        params={
            "phone": "06 18 18 20 56",
            "exclude_order_number": "#183500",
            "exclude_store": "irrakids",
            "exclude_order_gid": "gid://shopify/Order/183500",
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["normalized_phone"] == "+212618182056"
    orders = body["orders"]
    assert [(o["store"], o["number"]) for o in orders] == [
        ("irranova", "110827"),
        ("irrakids", "182900"),
    ]
    assert orders[0]["created_at"] == "2026-12-06T11:00:00Z"
    assert "Irranova Sneakers (40)" in orders[0]["item_summary"]
