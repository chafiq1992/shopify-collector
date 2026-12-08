import React, { useMemo, useState } from "react";
import VariantStockRow from "./VariantStockRow.jsx";
import { expandOrderUnits, isRemovedOrderVariant } from "../lib/orderUnits";
import { formatSalesChannelLabel, parseCommentLines, parseScreenshotTimeline } from "../lib/orderNoteTimeline";
import { normalizeOrderNum, summarizeOrderItemsDescription } from "../lib/crossStoreCombine";
import { titleStore } from "../lib/stores";

export default function LinkedOrderVerificationCard({
  entry,
  primaryOrderNumber,
  mode = "combine",
  isSelectedAsExchange = false,
  onToggleSelectedAsExchange,
  exchangeReturnedItems = "",
  onChangeExchangeReturnedItems,
  onRemove,
  onToggleLineItem,
  onAppendNote,
  onAddTag,
  onRemoveTag,
}) {
  const isExchangeMode = mode === "exchange";
  const order = entry?.order;
  const foData = entry?.foData || { orders: [], mapByVariant: {}, selectedLineItemIds: new Set() };
  const overrideInfo = entry?.overrideInfo || null;
  const warnings = Array.isArray(entry?.warnings) ? entry.warnings : [];
  const linkedStore = String(entry?.store || (isExchangeMode ? "irrakids" : "irranova")).trim().toLowerCase() || "irranova";

  const [noteInput, setNoteInput] = useState("");
  const [tagInput, setTagInput] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const orderUnits = useMemo(() => expandOrderUnits(order?.variants), [order?.variants]);
  const unfulfilledItems = useMemo(() => orderUnits.filter((v) => v.status === "unfulfilled"), [orderUnits]);
  const fulfilledItems = useMemo(() => orderUnits.filter((v) => v.status === "fulfilled"), [orderUnits]);
  const removedItems = useMemo(() => (Array.isArray(order?.variants) ? order.variants.filter(isRemovedOrderVariant) : []), [order]);
  const screenshotTimeline = useMemo(() => parseScreenshotTimeline(order?.note), [order?.note]);
  const commentLines = useMemo(() => parseCommentLines(order?.note, screenshotTimeline), [order?.note, screenshotTimeline]);

  if (!order) return null;

  const isOrderCancelled = !!order.cancelled_at;
  const isOrderFulfilled = !isOrderCancelled && (
    String(order.fulfillment_status || "").toUpperCase() === "FULFILLED" ||
    (orderUnits.filter((v) => v.status !== "removed").length > 0 &&
      orderUnits.filter((v) => v.status !== "removed").every((v) => v.status === "fulfilled"))
  );

  const totalPrice = (() => {
    try { return Number(order.total_price || 0).toFixed(2); } catch { return String(order.total_price || 0); }
  })();
  const shippingPrice = (() => {
    try { return order.shipping_price == null ? null : Number(order.shipping_price).toFixed(2); } catch { return null; }
  })();
  const discountTotal = (() => {
    try { return order.discount_total == null ? null : Number(order.discount_total).toFixed(2); } catch { return null; }
  })();
  const currencyCode = String(order.currency_code || "").trim() || "";
  const orderNum = normalizeOrderNum(order.number);
  const primaryNum = normalizeOrderNum(primaryOrderNumber);

  async function submitNote() {
    const text = noteInput.trim();
    if (!text || !onAppendNote || busyAction) return;
    setBusyAction(true);
    try {
      await onAppendNote(order.id, text, linkedStore);
      setNoteInput("");
    } finally {
      setBusyAction(false);
    }
  }

  async function submitTag() {
    const tag = tagInput.trim();
    if (!tag || !onAddTag || busyAction) return;
    setBusyAction(true);
    try {
      await onAddTag(order.id, tag, linkedStore);
      setTagInput("");
    } finally {
      setBusyAction(false);
    }
  }

  return (
    <div className={`mt-4 rounded-2xl border-2 overflow-hidden shadow-sm ${
      isOrderCancelled
        ? "border-red-400 bg-red-50/30"
        : isExchangeMode
          ? "border-amber-400 bg-white"
          : isOrderFulfilled
            ? "border-green-400 bg-green-50/20"
            : "border-purple-300 bg-white"
    }`}>
      {/* Store identification header strip */}
      <div className={`px-4 py-2.5 text-white flex flex-wrap items-center justify-between gap-2 ${
        isExchangeMode
          ? "bg-gradient-to-r from-amber-600 to-orange-600"
          : "bg-gradient-to-r from-purple-700 to-indigo-700"
      }`}>
        <div className="flex flex-wrap items-center gap-2">
          {isExchangeMode && (
            <span className="px-2 py-0.5 rounded-md bg-black/20 text-[11px] font-extrabold uppercase tracking-wider">
              ⇄ Exchange — Original Order
            </span>
          )}
          <span className="px-2 py-0.5 rounded-md bg-white/20 text-[11px] font-extrabold uppercase tracking-wider">
            {titleStore(linkedStore)}
          </span>
          <span className={`text-xs font-semibold ${isExchangeMode ? "text-amber-50" : "text-purple-100"}`}>
            {isExchangeMode
              ? `Verify original order #${orderNum}${primaryNum ? ` · exchanged by #${primaryNum}` : ""}`
              : `Verify linked order #${orderNum}${primaryNum ? ` · combined into Irrakids #${primaryNum}` : ""}`}
          </span>
        </div>
        <button
          type="button"
          onClick={() => onRemove?.(order.id)}
          className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-bold text-white border border-white/25"
        >
          {isExchangeMode ? "Close" : "Remove"}
        </button>
      </div>

      {/* Exchange mode: checkbox to attach this verified order as the exchanged order */}
      {isExchangeMode && (
        <div className={`mx-4 mt-3 rounded-xl border-2 p-3 transition-all ${
          isSelectedAsExchange
            ? "border-emerald-400 bg-emerald-50/80"
            : "border-amber-300 bg-amber-50/70"
        }`}>
          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={!!isSelectedAsExchange}
              onChange={(e) => onToggleSelectedAsExchange?.(e.target.checked)}
              className="mt-0.5 h-5 w-5 rounded accent-emerald-600 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-gray-900">
                Add #{orderNum} ({titleStore(linkedStore)}) as the exchanged order
              </div>
              <div className="text-xs text-gray-600 mt-0.5">
                Saves #{orderNum} on the Delivery &amp; Merchant order so everyone can see which old order is being exchanged. This original order will <strong>not</strong> be re-fulfilled.
              </div>
            </div>
          </label>
          {isSelectedAsExchange && onChangeExchangeReturnedItems && (
            <div className="mt-2.5 pt-2.5 border-t border-emerald-200 flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={exchangeReturnedItems}
                onChange={(e) => onChangeExchangeReturnedItems(e.target.value)}
                placeholder="Returned item(s) to collect (optional)"
                className="flex-1 min-w-[200px] text-xs border border-emerald-300 bg-white rounded-lg px-2.5 py-1.5 outline-none focus:ring-2 focus:ring-emerald-300"
              />
              {!exchangeReturnedItems && summarizeOrderItemsDescription(order, 160) && (
                <button
                  type="button"
                  onClick={() => onChangeExchangeReturnedItems(summarizeOrderItemsDescription(order, 160))}
                  className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-[11px] font-bold hover:bg-emerald-700"
                >
                  Fill items from #{orderNum}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Mismatch / cancellation warnings */}
      {warnings.length > 0 && (
        <div className="mx-4 mt-3 rounded-xl border-2 border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-950 space-y-0.5">
          {warnings.map((w, idx) => (
            <div key={idx}>⚠ {w}</div>
          ))}
        </div>
      )}

      {/* Sales channel & Header (mirrors upper order layout) */}
      <div className="px-4 pt-4">
        {order.cancelled_at && (
          <div className="rounded-xl border-2 border-red-400 bg-red-50 px-4 py-2.5 flex items-center gap-2 mb-2">
            <span className="text-red-600 text-lg font-bold">⊘</span>
            <div>
              <span className="text-sm font-bold text-red-800 uppercase tracking-wide">Cancelled</span>
              <span className="text-xs text-red-600 ml-2">
                {(() => { try { return new Date(order.cancelled_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); } catch { return ""; } })()}
              </span>
            </div>
          </div>
        )}
        <div className="flex flex-col gap-2 mb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xl font-bold text-gray-900">#{orderNum}</span>
            <span className="px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border bg-purple-100 text-purple-800 border-purple-200">
              {titleStore(linkedStore)}
            </span>
            {order.cancelled_at && (
              <span className="px-2.5 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border bg-red-600 text-white border-red-700">
                Cancelled
              </span>
            )}
            <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
              (order.financial_status === "VOIDED" || order.financial_status === "voided") ? "bg-red-100 text-red-800 border-red-300" :
              (order.financial_status === "PAID" || order.financial_status === "paid") ? "bg-gray-100 text-gray-700 border-gray-200" :
              (order.financial_status === "PENDING" || order.financial_status === "pending") ? "bg-orange-100 text-orange-800 border-orange-200" :
              (order.financial_status === "REFUNDED" || order.financial_status === "refunded") ? "bg-red-50 text-red-700 border-red-200" :
              (order.financial_status === "PARTIALLY_REFUNDED" || order.financial_status === "partially_refunded") ? "bg-orange-50 text-orange-700 border-orange-200" :
              "bg-gray-100 text-gray-700 border-gray-200"
            }`}>
              {order.financial_status ? order.financial_status.replace(/_/g, " ") : "Payment pending"}
            </span>
            <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
              order.cancelled_at ? "bg-red-100 text-red-800 border-red-200" :
              (order.fulfillment_status === "FULFILLED" || order.fulfillment_status === "fulfilled") ? "bg-green-100 text-green-800 border-green-200" :
              "bg-yellow-100 text-yellow-800 border-yellow-200"
            }`}>
              {order.fulfillment_status ? order.fulfillment_status.replace(/_/g, " ") : "Unfulfilled"}
            </span>
          </div>

          <div className="text-sm text-gray-600">
            <span>{(() => {
              try {
                if (!order.created_at) return "—";
                const d = new Date(order.created_at);
                return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "numeric", hour12: true });
              } catch { return order.created_at || "—"; }
            })()}</span>
            <span className="mx-1">from</span>
            <span className="font-bold text-gray-900 bg-yellow-50 px-1 rounded">{formatSalesChannelLabel(order.sales_channel)}</span>
          </div>
        </div>

        <div className="mt-2 text-sm text-gray-700">
          <span className="font-medium">{order.customer || "Unknown customer"}</span>
          {order.shipping_city ? <span className="text-gray-500"> • {order.shipping_city}</span> : null}
        </div>
      </div>

      {/* Comments */}
      <div className="px-4 py-3 border-t border-gray-100 mt-2">
        <div className="text-sm font-semibold mb-2">Comments</div>
        <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm min-h-[44px]">
          {!commentLines.length ? (
            <span className="text-gray-500">No comments</span>
          ) : (
            <ul className="list-disc pl-5 space-y-1">
              {commentLines.map((l, i) => (<li key={i}>{l}</li>))}
            </ul>
          )}
        </div>
        <div className="mt-2 flex items-center gap-2">
          <input
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitNote(); } }}
            placeholder={`Write a comment on ${titleStore(linkedStore)} #${orderNum}`}
            className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2"
          />
          <button
            type="button"
            onClick={submitNote}
            disabled={busyAction || !noteInput.trim()}
            className="px-3 py-2 rounded-lg bg-gray-900 text-white text-sm font-semibold active:scale-[.98] disabled:opacity-50"
          >
            Post
          </button>
        </div>
      </div>

      {/* Customer & shipping */}
      <div className="px-4 pb-2">
        <div className="text-xs text-gray-500 mb-1">Customer &amp; shipping</div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-sm">
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Billing address</div>
            <div className="font-medium">
              {order.billing_name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer"}
            </div>
            <div className="text-gray-700">
              {order.billing_address1 || "—"}{order.billing_address2 ? `, ${order.billing_address2}` : ""}
            </div>
            <div className="text-gray-700">
              {[order.billing_city, order.billing_zip].filter(Boolean).join(" ") || "—"}
            </div>
            {(order.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
              <div className="text-gray-700 mt-1">
                {order.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
              </div>
            )}
          </div>
          <div className="rounded-lg border border-green-300 bg-green-50 p-3">
            <div className="text-[11px] uppercase tracking-wide text-green-700 mb-1 font-semibold">Shipping address</div>
            <div className="font-semibold text-green-900">
              {overrideInfo?.shippingAddress?.name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer"}
            </div>
            <div className="text-green-800">
              {overrideInfo?.shippingAddress?.address1 || order.shipping_address1 || "—"}{(overrideInfo?.shippingAddress?.address2 || order.shipping_address2) ? `, ${overrideInfo?.shippingAddress?.address2 || order.shipping_address2}` : ""}
            </div>
            <div className="text-green-800">
              {[overrideInfo?.shippingAddress?.city || order.shipping_city, overrideInfo?.shippingAddress?.zip || order.shipping_zip].filter(Boolean).join(" ")}
            </div>
            {(overrideInfo?.shippingAddress?.phone || order.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
              <div className="text-green-800 mt-1">
                {overrideInfo?.shippingAddress?.phone || order.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Items — full-size layout identical to upper Irrakids order */}
      <div className="px-4 py-3">
        <div className="text-sm font-semibold mb-2">Items</div>

        {unfulfilledItems.length > 0 && (
          <div className="mb-4">
            <div className="flex items-center gap-2 mb-2">
              <span className="bg-yellow-100 text-yellow-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide border border-yellow-200">
                Unfulfilled ({unfulfilledItems.length})
              </span>
            </div>
            <ul className="space-y-4">
              {unfulfilledItems.map((v, i) => {
                const isFirstVariantUnit = unfulfilledItems.findIndex((unit) => unit.id === v.id) === i;
                const list = isFirstVariantUnit ? (foData.mapByVariant?.[v.id] || []) : [];
                return (
                  <li key={v.displayKey} className="py-2 rounded-xl">
                    <div className="rounded-xl overflow-hidden border border-gray-200 shadow-sm">
                      <div className="relative">
                        {v.image ? (
                          <img src={v.image} alt={v.title || v.sku || "Order item"} loading="lazy" decoding="async" className="w-full max-h-96 object-contain bg-white" />
                        ) : (
                          <div className="w-full h-60 rounded-md bg-gray-100 border-b border-gray-200" />
                        )}
                        <VariantStockRow variant={v} className="absolute left-2 top-2 max-w-[calc(100%-1rem)]" />
                      </div>
                      <div className="px-3 pt-2 flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center px-3 py-1 rounded-xl bg-amber-100 text-amber-900 border border-amber-200 text-sm font-bold">
                          Price: {(() => {
                            try {
                              if (v.unit_price == null) return "—";
                              return `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`;
                            } catch { return "—"; }
                          })()}
                        </span>
                        <span className="inline-flex items-center px-3 py-1 rounded-xl bg-purple-100 text-purple-800 border border-purple-200 text-sm font-bold">
                          Item {v.unitIndex + 1} of {v.unitCount}
                        </span>
                      </div>
                      <div className="p-3 flex items-start justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium">{v.title || v.sku || "Item"}</div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <span className="px-3 py-1 rounded-xl border-2 border-sky-300 bg-sky-100 text-sky-900 text-sm font-semibold">
                              Color: {v.color || "—"}
                            </span>
                            <span className="px-3 py-1 rounded-xl border-2 border-fuchsia-300 bg-fuchsia-100 text-fuchsia-900 text-sm font-semibold">
                              Size: {v.size || "—"}
                            </span>
                          </div>
                          {!isExchangeMode && !isFirstVariantUnit && (foData.mapByVariant?.[v.id] || []).length > 0 && (
                            <p className="mt-2 text-xs text-gray-500">Fulfillment selection is shared with the first card for this variant.</p>
                          )}
                          {!isExchangeMode && list.length > 0 && (
                            <div className="mt-2 border-t border-gray-200 pt-2">
                              <div className="text-xs font-semibold mb-1">Fulfillment</div>
                              <div className="space-y-1">
                                {list.map((li) => {
                                  const checked = foData.selectedLineItemIds?.has(li.id);
                                  return (
                                    <label key={li.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-2 py-2 text-xs">
                                      <input
                                        type="checkbox"
                                        className="h-5 w-5 shrink-0 accent-purple-600"
                                        checked={!!checked}
                                        onChange={(e) => onToggleLineItem?.(order.id, li.id, e.target.checked)}
                                      />
                                      <span className="flex-1 truncate">
                                        Fulfill {li.remainingQuantity} {Number(li.remainingQuantity) === 1 ? "item" : "items"}: {li.title || v.title || v.sku || "Item"}
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {fulfilledItems.length > 0 && (
          <div className={`${unfulfilledItems.length > 0 ? "mt-6 pt-4 border-t border-gray-100" : ""}`}>
            <div className="flex items-center gap-2 mb-3">
              <span className="bg-green-100 text-green-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide border border-green-200">
                Fulfilled ({fulfilledItems.length})
              </span>
            </div>
            {isExchangeMode ? (
              <ul className="space-y-4">
                {fulfilledItems.map((v) => (
                  <li key={v.displayKey} className="py-2 rounded-xl">
                    <div className="rounded-xl overflow-hidden border border-gray-200 shadow-sm">
                      <div className="relative">
                        {v.image ? (
                          <img src={v.image} alt={v.title || v.sku || "Order item"} loading="lazy" decoding="async" className="w-full max-h-96 object-contain bg-white" />
                        ) : (
                          <div className="w-full h-60 rounded-md bg-gray-100 border-b border-gray-200" />
                        )}
                        <VariantStockRow variant={v} className="absolute left-2 top-2 max-w-[calc(100%-1rem)]" />
                      </div>
                      <div className="px-3 pt-2 flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center px-3 py-1 rounded-xl bg-amber-100 text-amber-900 border border-amber-200 text-sm font-bold">
                          Price: {(() => {
                            try {
                              if (v.unit_price == null) return "—";
                              return `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`;
                            } catch { return "—"; }
                          })()}
                        </span>
                        <span className="inline-flex items-center px-3 py-1 rounded-xl bg-green-100 text-green-800 border border-green-200 text-sm font-bold">
                          Item {v.unitIndex + 1} of {v.unitCount} · Fulfilled
                        </span>
                      </div>
                      <div className="p-3">
                        <div className="text-sm font-medium">{v.title || v.sku || "Item"}</div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <span className="px-3 py-1 rounded-xl border-2 border-sky-300 bg-sky-100 text-sky-900 text-sm font-semibold">
                            Color: {v.color || "—"}
                          </span>
                          <span className="px-3 py-1 rounded-xl border-2 border-fuchsia-300 bg-fuchsia-100 text-fuchsia-900 text-sm font-semibold">
                            Size: {v.size || "—"}
                          </span>
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
            <ul className="space-y-3">
              {fulfilledItems.map((v) => (
                <li key={v.displayKey} className="flex gap-3 p-3 rounded-xl bg-gray-50 border border-gray-200 opacity-75">
                  <div className="w-16 h-16 flex-shrink-0 bg-white rounded-lg border border-gray-200 overflow-hidden">
                    {v.image ? (
                      <img src={v.image} alt={v.title || v.sku || "Fulfilled item"} loading="lazy" decoding="async" className="w-full h-full object-contain" />
                    ) : (
                      <div className="w-full h-full bg-gray-100" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium text-gray-900 line-clamp-2">{v.title || v.sku || "Item"}</div>
                    <div className="mt-1 flex flex-wrap gap-2 text-[10px] text-gray-500">
                      {v.color && <span className="px-1.5 py-0.5 bg-gray-200 rounded">Color: {v.color}</span>}
                      {v.size && <span className="px-1.5 py-0.5 bg-gray-200 rounded">Size: {v.size}</span>}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-gray-700">
                        {v.unit_price == null ? "—" : `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`}
                        <span className="ml-2 text-[10px] font-normal text-gray-500">Item {v.unitIndex + 1} of {v.unitCount}</span>
                      </span>
                      <span className="text-[10px] font-bold text-green-700 bg-green-50 px-2 py-0.5 rounded-full border border-green-100">Fulfilled</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            )}
          </div>
        )}

        {removedItems.length > 0 && (
          <div className="mt-4 pt-3 border-t border-gray-100 space-y-2">
            <span className="bg-red-100 text-red-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide border border-red-200">
              Removed ({removedItems.length})
            </span>
            {removedItems.map((v, i) => (
              <div key={v.id || `removed-${i}`} className="flex gap-3 p-3 rounded-xl bg-red-50 border border-red-200">
                <div className="w-16 h-16 flex-shrink-0 bg-white rounded-lg border border-red-200 overflow-hidden">
                  {v.image ? <img src={v.image} alt="" className="w-full h-full object-contain" /> : <div className="w-full h-full bg-gray-100" />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-gray-900 line-clamp-2">{v.title || v.sku || "Item"}</div>
                  <div className="mt-1 flex flex-wrap gap-2 text-[10px] text-gray-500">
                    {v.color && <span className="px-1.5 py-0.5 bg-red-100 rounded">Color: {v.color}</span>}
                    {v.size && <span className="px-1.5 py-0.5 bg-red-100 rounded">Size: {v.size}</span>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Order totals */}
      <div className="px-4 py-3 border-t border-gray-100">
        <div className="text-sm font-semibold mb-2">Order totals ({titleStore(linkedStore)} #{orderNum})</div>
        <div className="rounded-xl border-2 border-purple-200 bg-purple-50 p-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
            <div className="px-3 py-2 rounded-lg bg-white border border-purple-200">
              <div className="text-xs text-gray-500">Order total</div>
              <div className="text-lg font-extrabold text-purple-900">{totalPrice}{currencyCode ? ` ${currencyCode}` : ""}</div>
            </div>
            <div className="px-3 py-2 rounded-lg bg-white border border-emerald-200">
              <div className="text-xs text-gray-500">Shipping</div>
              <div className="text-lg font-extrabold text-emerald-800">{shippingPrice ?? "—"}{currencyCode && shippingPrice != null ? ` ${currencyCode}` : ""}</div>
            </div>
            <div className="px-3 py-2 rounded-lg bg-white border border-rose-200">
              <div className="text-xs text-gray-500">Discount</div>
              <div className="text-lg font-extrabold text-rose-800">{discountTotal ?? "—"}{currencyCode && discountTotal != null ? ` ${currencyCode}` : ""}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Agent screenshots */}
      <div className="px-4 py-3 border-t border-gray-100">
        <div className="text-sm font-semibold mb-2">Agent screenshots</div>
        {!screenshotTimeline.length ? (
          <div className="text-sm text-gray-500">No screenshots yet.</div>
        ) : (
          <div className="space-y-4">
            {screenshotTimeline.map((ss, idx) => (
              <div key={`${ss.ts}-${idx}`} className="rounded-xl border border-gray-200 bg-gray-50 p-3">
                <div className="text-[11px] text-gray-600 mb-2">
                  {ss.agent ? <span className="font-semibold mr-2">{ss.agent}</span> : null}
                  {(() => { try { return new Date(ss.ts).toLocaleString(); } catch { return ss.ts || "—"; } })()}
                </div>
                <a href={ss.url} target="_blank" rel="noreferrer" className="block">
                  <img
                    src={ss.url}
                    alt="Agent screenshot"
                    className="w-full max-h-[70vh] object-contain rounded-xl border border-gray-200 bg-white"
                    loading="lazy"
                  />
                </a>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Timeline */}
      <div className="px-4 py-3 border-t border-gray-100">
        <div className="text-sm font-semibold mb-2">Timeline</div>
        <div className="text-sm text-gray-700">
          <div className="flex items-center justify-between py-1">
            <span className="text-gray-500">Created</span>
            <span>{(() => { try { return order.created_at ? new Date(order.created_at).toLocaleString() : "—"; } catch { return order.created_at || "—"; } })()}</span>
          </div>
          <div className="flex items-center justify-between py-1">
            <span className="text-gray-500">Current tags</span>
            <span className="truncate max-w-[60%] text-right">{(order.tags || []).join(", ") || "—"}</span>
          </div>
        </div>
      </div>

      {/* Tags */}
      <div className="px-4 py-3 border-t border-gray-100">
        <div className="text-sm font-semibold mb-2">Tags</div>
        <div className="flex items-center gap-2 flex-wrap">
          {(order.tags || []).length === 0 && <span className="text-xs text-gray-500">No tags</span>}
          {(order.tags || []).map((t, i) => {
            const isEnAtt = /en\s*att/i.test(t);
            return (
              <span key={`${t}-${i}`} className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs ${isEnAtt ? "bg-red-100 border border-red-300 text-red-800 font-bold" : "bg-gray-100 border border-gray-200"}`}>
                <span>{t}</span>
                {onRemoveTag && (
                  <button
                    type="button"
                    onClick={() => onRemoveTag(order.id, t, linkedStore)}
                    className={isEnAtt ? "text-red-500 hover:text-red-700" : "text-gray-500 hover:text-red-600"}
                    title="Remove tag"
                  >×</button>
                )}
              </span>
            );
          })}
        </div>
        {onAddTag && (
          <div className="mt-2 flex items-center gap-2">
            <input
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitTag(); } }}
              placeholder={`Add a tag to ${titleStore(linkedStore)} #${orderNum}`}
              className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2"
            />
            <button
              type="button"
              onClick={submitTag}
              disabled={busyAction || !tagInput.trim()}
              className="px-3 py-2 rounded-lg bg-purple-600 text-white text-sm font-semibold active:scale-[.98] disabled:opacity-50"
            >
              Add tag
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
