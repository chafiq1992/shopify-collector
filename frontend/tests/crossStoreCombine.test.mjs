import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExchangeOrderPayload,
  buildLinkedFulfillPayload,
  calculateCombinedCashAmount,
  canDispatchWithPriceCheck,
  detectCombinedOrderWarnings,
  envoyItemMatchesOrderOrLinked,
  filterCustomerRecentOrders,
  formatCombinedDisplayName,
  hasExchangeTag,
  isCombinedPriceConfirmationRequired,
} from "../src/lib/crossStoreCombine.js";
import {
  formatSalesChannelLabel,
  parseCommentLines,
  parseScreenshotTimeline,
} from "../src/lib/orderNoteTimeline.js";

test("formats combined display name and sums primary + linked COD totals", () => {
  const display = formatCombinedDisplayName("10001", [
    { orderName: "#20002", store: "irranova" },
    { orderNumber: "20003", store: "irranova" },
  ]);
  assert.equal(display, "#10001 + #20002 + #20003");

  const combined = calculateCombinedCashAmount(
    { total_price: "199.50" },
    [
      { order: { total_price: "150.25" } },
      { order: { total_price: "50.00" } },
    ],
  );
  assert.equal(combined, 399.75);
});

test("blocks partner dispatch until combined COD price is confirmed and unchanged", () => {
  const linked = [{ orderName: "#20002", store: "irranova", cashAmount: 150 }];

  assert.equal(isCombinedPriceConfirmationRequired([], null), false);
  assert.equal(isCombinedPriceConfirmationRequired(linked, null), true);
  assert.equal(isCombinedPriceConfirmationRequired(linked, true), false);

  assert.equal(
    canDispatchWithPriceCheck({
      linkedOrders: linked,
      partnerSendOk: null,
      priceConfirmed: false,
      confirmedPrice: null,
      draftPrice: "350",
    }),
    false,
  );
  assert.equal(
    canDispatchWithPriceCheck({
      linkedOrders: linked,
      partnerSendOk: null,
      priceConfirmed: true,
      confirmedPrice: 350,
      draftPrice: "350.00",
    }),
    true,
  );
  // Editing the price after confirming re-locks dispatch until saved again.
  assert.equal(
    canDispatchWithPriceCheck({
      linkedOrders: linked,
      partnerSendOk: null,
      priceConfirmed: true,
      confirmedPrice: 350,
      draftPrice: "320",
    }),
    false,
  );
});

test("detects customer phone, city, and cancelled warnings between stores", () => {
  const warnings = detectCombinedOrderWarnings(
    { shipping_phone: "+212 6 00 11 22 33", shipping_city: "Casablanca" },
    { shipping_phone: "0699887766", shipping_city: "Rabat", cancelled_at: "2026-12-01T00:00:00Z" },
  );
  assert.equal(warnings.length, 3);

  const sameCustomer = detectCombinedOrderWarnings(
    { shipping_phone: "+212 600-112233", shipping_city: "Casablanca" },
    { shipping_phone: "0600112233", shipping_city: "  casablanca " },
  );
  assert.deepEqual(sameCustomer, []);
});

test("matches envoy item by either primary or linked order number", () => {
  const item = {
    orderName: "#10001",
    linkedOrderNames: ["#20002"],
  };
  assert.equal(envoyItemMatchesOrderOrLinked(item, "10001"), true);
  assert.equal(envoyItemMatchesOrderOrLinked(item, "#20002"), true);
  assert.equal(envoyItemMatchesOrderOrLinked(item, "99999"), false);
});

test("builds backend linked fulfill payload with selected fulfillment items", () => {
  const payload = buildLinkedFulfillPayload([
    {
      store: "irranova",
      order: {
        id: "gid://shopify/Order/99920002",
        number: "#20002",
        total_price: "150.00",
        variants: [{ title: "Blue Dress", status: "unfulfilled", quantity: 1 }],
      },
      foData: {
        orders: [{ id: "gid://shopify/FulfillmentOrder/1", lineItems: [{ id: "li-1", remainingQuantity: 1 }] }],
        selectedLineItemIds: new Set(["li-1"]),
      },
    },
  ]);
  assert.deepEqual(payload, [
    {
      order_gid: "gid://shopify/Order/99920002",
      order_number: "20002",
      store: "irranova",
      lineItemsByFulfillmentOrder: [
        { fulfillmentOrderId: "gid://shopify/FulfillmentOrder/1", fulfillmentOrderLineItems: [{ id: "li-1", quantity: 1 }] },
      ],
      cash_amount: 150,
      description: "Blue Dress",
    },
  ]);
});

test("parses shared screenshot timeline and comments for both primary and linked orders", () => {
  const note = [
    "Customer asked to deliver after 4pm",
    "Snip by Sara",
    "At: 2026-12-08T10:00:00Z",
    "Link: https://storage.googleapis.com/bucket/snip1.png",
    "Keep together with Irrakids",
  ].join("\n");
  const shots = parseScreenshotTimeline(note);
  assert.equal(shots.length, 1);
  assert.equal(shots[0].agent, "Sara");
  assert.equal(shots[0].url, "/api/proxy-image?url=https%3A%2F%2Fstorage.googleapis.com%2Fbucket%2Fsnip1.png");
  const comments = parseCommentLines(note, shots);
  assert.deepEqual(comments, ["Customer asked to deliver after 4pm", "Keep together with Irrakids"]);
  assert.equal(formatSalesChannelLabel("web"), "Online Store");
  assert.equal(formatSalesChannelLabel("iphone"), "Mobile App");
});

test("detects ch exchange tag, excludes current order from customer recent history, and builds exchange payload", () => {
  assert.equal(hasExchangeTag({ tags: ["cod 08/12/26", "CH"] }), true);
  assert.equal(hasExchangeTag(["ch ", "12livery"]), true);
  assert.equal(hasExchangeTag({ tags: ["chafiq", "chaussure", "pc"] }), false);
  assert.equal(hasExchangeTag(null), false);

  const filtered = filterCustomerRecentOrders(
    [
      { store: "irrakids", id: "gid://shopify/Order/10", number: "183500", created_at: "2026-12-08T12:00:00Z" },
      { store: "irranova", id: "gid://shopify/Order/20", number: "110827", created_at: "2026-12-05T10:00:00Z" },
      { store: "irrakids", id: "gid://shopify/Order/9", number: "182900", created_at: "2026-12-07T09:00:00Z" },
      { store: "irranova", id: "gid://shopify/Order/20", number: "110827", created_at: "2026-12-05T10:00:00Z" },
    ],
    {
      currentStore: "irrakids",
      currentOrderNumber: "#183500",
      currentOrderGid: "gid://shopify/Order/10",
    },
  );
  assert.deepEqual(
    filtered.map((o) => `${o.store}:#${o.number}`),
    ["irrakids:#182900", "irranova:#110827"],
  );

  const entry = {
    store: "irranova",
    order: { id: "gid://shopify/Order/20", number: "#110827" },
  };
  assert.equal(buildExchangeOrderPayload(entry, { enabled: false }), null);
  assert.deepEqual(
    buildExchangeOrderPayload(entry, { enabled: true, returnedItems: "Blue Sneakers 40" }),
    {
      order_number: "110827",
      store: "irranova",
      order_gid: "gid://shopify/Order/20",
      returned_items: "Blue Sneakers 40",
    },
  );
});
