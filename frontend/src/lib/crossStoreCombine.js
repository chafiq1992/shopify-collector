// Shared pure logic for combining a secondary store order (Irranova) into a
// primary Irrakids shipment in Order Lookup and DeliveryLabelPopup.

export function normalizeOrderNum(value) {
  return String(value || "").trim().replace(/^#/, "");
}

export function formatHashOrder(value) {
  const num = normalizeOrderNum(value);
  return num ? `#${num}` : "";
}

export function toAmountNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function roundMoney(value) {
  const n = toAmountNumber(value);
  if (n === null) return 0;
  return Math.round(n * 100) / 100;
}

export function formatMoney(value) {
  const n = toAmountNumber(value);
  if (n === null) return "0.00";
  return roundMoney(n).toFixed(2);
}

export function formatCombinedDisplayName(primaryOrderNumber, linkedOrders = []) {
  const primary = formatHashOrder(primaryOrderNumber);
  const linkedNames = [];
  const seen = new Set();
  for (const item of Array.isArray(linkedOrders) ? linkedOrders : []) {
    const name = formatHashOrder(
      typeof item === "string"
        ? item
        : (item?.orderName || item?.order_name || item?.orderNumber || item?.order_number || item?.number)
    );
    if (!name || name === primary || seen.has(name)) continue;
    seen.add(name);
    linkedNames.push(name);
  }
  if (!linkedNames.length) return primary;
  return primary ? `${primary} + ${linkedNames.join(" + ")}` : linkedNames.join(" + ");
}

export function calculateCombinedCashAmount(primaryOrder, linkedEntries = []) {
  const primaryPrice = roundMoney(
    typeof primaryOrder === "number" || typeof primaryOrder === "string"
      ? primaryOrder
      : (primaryOrder?.total_price ?? primaryOrder?.cashAmount ?? primaryOrder?.cash_amount ?? 0)
  );
  let total = primaryPrice;
  for (const entry of Array.isArray(linkedEntries) ? linkedEntries : []) {
    const order = entry?.order || entry;
    const amt = roundMoney(
      order?.total_price ?? order?.cashAmount ?? order?.cash_amount ?? 0
    );
    total = roundMoney(total + amt);
  }
  return total;
}

export function summarizeOrderItemsDescription(order, maxLength = 220) {
  const variants = Array.isArray(order?.variants) ? order.variants : [];
  const active = variants.filter((v) => String(v?.status || "").toLowerCase() !== "removed");
  const parts = [];
  for (const v of active) {
    const title = String(v?.title || v?.sku || "").trim();
    if (!title) continue;
    const qty = Number(v?.quantity || v?.unfulfilled_qty || 1);
    parts.push(qty > 1 ? `${title} x${qty}` : title);
  }
  const text = parts.join(", ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function normalizePhoneDigits(value) {
  const digits = String(value || "").replace(/\D+/g, "");
  if (!digits) return "";
  return digits.length > 9 ? digits.slice(-9) : digits;
}

function normalizeCityKey(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function detectCombinedOrderWarnings(primaryOrder, linkedOrder) {
  const warnings = [];
  if (!primaryOrder || !linkedOrder) return warnings;

  const pPhone = normalizePhoneDigits(primaryOrder.shipping_phone || primaryOrder.billing_phone);
  const lPhone = normalizePhoneDigits(linkedOrder.shipping_phone || linkedOrder.billing_phone);
  if (pPhone && lPhone && pPhone !== lPhone) {
    warnings.push("Phone number differs between the Irrakids and Irranova orders.");
  }

  const pCity = normalizeCityKey(primaryOrder.shipping_city);
  const lCity = normalizeCityKey(linkedOrder.shipping_city);
  if (pCity && lCity && pCity !== lCity) {
    warnings.push(`City differs (${primaryOrder.shipping_city} vs ${linkedOrder.shipping_city}).`);
  }

  if (linkedOrder.cancelled_at) {
    warnings.push("This Irranova order is marked as cancelled in Shopify.");
  }

  return warnings;
}

export function buildSelectedFulfillmentGroups(foData) {
  if (!foData?.orders?.length) return null;
  const selIds = foData.selectedLineItemIds instanceof Set
    ? foData.selectedLineItemIds
    : new Set(Array.isArray(foData.selectedLineItemIds) ? foData.selectedLineItemIds : []);
  const groups = [];
  for (const g of foData.orders) {
    const items = [];
    for (const li of g?.lineItems || []) {
      if (selIds.has(li.id) && Number(li.remainingQuantity || 0) > 0) {
        items.push({ id: li.id, quantity: Number(li.remainingQuantity) });
      }
    }
    if (items.length > 0) {
      groups.push({ fulfillmentOrderId: g.id, fulfillmentOrderLineItems: items });
    }
  }
  return groups;
}

export function buildLinkedFulfillPayload(linkedEntries = []) {
  const out = [];
  for (const entry of Array.isArray(linkedEntries) ? linkedEntries : []) {
    const o = entry?.order;
    if (!o?.id || !o?.number) continue;
    const groups = entry?.foData ? buildSelectedFulfillmentGroups(entry.foData) : null;
    out.push({
      order_gid: String(o.id),
      order_number: normalizeOrderNum(o.number),
      store: String(entry?.store || "irranova").trim().toLowerCase() || "irranova",
      lineItemsByFulfillmentOrder: groups && groups.length > 0 ? groups : null,
      cash_amount: toAmountNumber(o.total_price),
      description: summarizeOrderItemsDescription(o) || null,
    });
  }
  return out;
}

export function extractLinkedOrdersFromEnvoyItem(item, fallbackLinkedOrders = []) {
  const fromItem = Array.isArray(item?.linkedOrders) && item.linkedOrders.length
    ? item.linkedOrders
    : (Array.isArray(item?.linkedOrderNames) && item.linkedOrderNames.length
      ? item.linkedOrderNames.map((n) => ({ orderName: formatHashOrder(n), store: "irranova" }))
      : []);
  if (fromItem.length > 0) {
    return fromItem.map((l) => ({
      id: l.id ?? null,
      orderName: formatHashOrder(l.orderName || l.order_name || l.orderNumber || l.number),
      store: String(l.store || l.linked_store || "irranova").trim() || "irranova",
      cashAmount: toAmountNumber(l.cashAmount ?? l.cash_amount ?? l.total_price),
      description: l.description || "",
    })).filter((l) => l.orderName);
  }
  return (Array.isArray(fallbackLinkedOrders) ? fallbackLinkedOrders : []).map((l) => ({
    id: l.id ?? null,
    orderName: formatHashOrder(l.orderName || l.order_name || l.orderNumber || l.order_number || l.number),
    store: String(l.store || "irranova").trim() || "irranova",
    cashAmount: toAmountNumber(l.cashAmount ?? l.cash_amount ?? l.total_price),
    description: l.description || "",
  })).filter((l) => l.orderName);
}

export function envoyItemMatchesOrderOrLinked(item, expectedOrderNumber) {
  if (!item) return false;
  const wanted = normalizeOrderNum(expectedOrderNumber);
  if (!wanted) return true;
  const primary = normalizeOrderNum(item.orderName || item.order_name);
  if (primary && primary === wanted) return true;
  const linkedNames = Array.isArray(item.linkedOrderNames)
    ? item.linkedOrderNames
    : (Array.isArray(item.linkedOrders) ? item.linkedOrders.map((l) => l?.orderName || l?.order_name) : []);
  return linkedNames.some((n) => normalizeOrderNum(n) === wanted);
}

export function isCombinedPriceConfirmationRequired(linkedOrders, partnerSendOk) {
  if (partnerSendOk === true) return false;
  return Array.isArray(linkedOrders) && linkedOrders.length > 0;
}

export function canDispatchWithPriceCheck({
  linkedOrders = [],
  partnerSendOk = null,
  priceConfirmed = false,
  confirmedPrice = null,
  draftPrice = "",
}) {
  if (!isCombinedPriceConfirmationRequired(linkedOrders, partnerSendOk)) return true;
  if (!priceConfirmed) return false;
  const confirmed = toAmountNumber(confirmedPrice);
  const draft = toAmountNumber(draftPrice);
  if (confirmed === null || confirmed < 0 || draft === null || draft < 0) return false;
  return roundMoney(confirmed) === roundMoney(draft);
}

export function hasExchangeTag(orderOrTags) {
  const tags = Array.isArray(orderOrTags)
    ? orderOrTags
    : (Array.isArray(orderOrTags?.tags) ? orderOrTags.tags : []);
  return tags.some((t) => String(t || "").trim().toLowerCase() === "ch");
}

export function filterCustomerRecentOrders(
  orders = [],
  { currentStore = "", currentOrderNumber = "", currentOrderGid = "" } = {},
) {
  const curStore = String(currentStore || "").trim().toLowerCase();
  const curNum = normalizeOrderNum(currentOrderNumber);
  const curGid = String(currentOrderGid || "").trim();
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(orders) ? orders : []) {
    if (!item || typeof item !== "object") continue;
    const itemStore = String(item.store || "").trim().toLowerCase();
    const itemNum = normalizeOrderNum(item.number || item.name);
    const itemGid = String(item.id || "").trim();
    if (curGid && itemGid && itemGid === curGid) continue;
    if (curNum && itemNum && itemNum === curNum && (!curStore || !itemStore || itemStore === curStore)) continue;
    const dedupKey = `${itemStore}:${itemGid || itemNum}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(item);
  }
  out.sort((a, b) => String(b?.created_at || "").localeCompare(String(a?.created_at || "")));
  return out;
}

export function buildExchangeOrderPayload(entry, { enabled = false, returnedItems = "" } = {}) {
  if (!enabled || !entry?.order) return null;
  const num = normalizeOrderNum(entry.order.number || entry.order.name);
  if (!num) return null;
  const store = String(entry.store || "").trim().toLowerCase() || "irrakids";
  const cleanedItems = String(returnedItems || "").trim();
  return {
    order_number: num,
    store,
    order_gid: entry.order.id ? String(entry.order.id) : null,
    returned_items: cleanedItems || null,
  };
}
