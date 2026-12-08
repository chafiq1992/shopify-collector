import React, { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { authFetch, authHeaders, clearAuth, loadAuth } from "../lib/auth";
import StorePicker from "../components/StorePicker";
import { AgentPagesLink } from "../components/AgentPagePicker";
import { persistStoreSelection, readCurrentStore, titleStore } from "../lib/stores";
import { applyFulfillmentQuantities, expandOrderUnits, isRemovedOrderVariant } from "../lib/orderUnits";
import { subscribeToPurchaseOrderChanges } from "../lib/variantStock.js";
import VariantStockRow from "../components/VariantStockRow.jsx";
import { unsentAgeLabel, unsentReasonLabel } from "../lib/unsentDelivery";
import { applyPurchaseOrderBadges, badgeVariantInputs, createPurchaseOrderWatcher } from "../lib/purchaseOrderBadges";
import { createPrintRequestId, enqueueDeliveryLabel } from "../lib/printSubmission.js";
import {
  buildExchangeOrderPayload,
  buildLinkedFulfillPayload,
  calculateCombinedCashAmount,
  detectCombinedOrderWarnings,
  filterCustomerRecentOrders,
  formatCombinedDisplayName,
  formatMoney,
  hasExchangeTag,
  normalizeOrderNum,
  toAmountNumber,
} from "../lib/crossStoreCombine";
import {
  formatSalesChannelLabel,
  parseCommentLines,
  parseScreenshotTimeline,
} from "../lib/orderNoteTimeline";
import LinkedOrderVerificationCard from "../components/LinkedOrderVerificationCard.jsx";

const loadDeliveryLabelPopup = () => import("../components/DeliveryLabelPopup");
const DeliveryLabelPopup = lazy(loadDeliveryLabelPopup);

function PrintJobStatus({ job, unavailable, onRetry, onDismiss }) {
  if (!job) return null;
  if (job.status !== "failed" && job.status !== "not_found") {
    return (
      <p className="mt-1 text-[11px] text-blue-700" role="status">
        {unavailable ? "Print status unavailable. Checking again…" :
          job.status === "inflight" ? "Printer agent is processing the label…" : "Waiting for printer agent…"}
      </p>
    );
  }
  return (
    <div className="mt-1 space-y-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1.5 text-[11px] text-red-700" role="status">
      <p>{job.error || (job.status === "failed" ? "Label could not be confirmed. Check the printer before retrying." : "Print job could not be found. Check the printer before retrying.")}</p>
      <div className="flex gap-2">
        <button type="button" disabled={job.retrying || !job.request} onClick={() => onRetry(job)} className="rounded bg-red-700 px-2 py-1 font-semibold text-white disabled:opacity-50">
          {job.retrying ? "Sending…" : "Retry label"}
        </button>
        <button type="button" disabled={job.retrying} onClick={() => onDismiss(job.jobId)} className="px-2 font-semibold disabled:opacity-50">
          Dismiss
        </button>
      </div>
    </div>
  );
}

function fulfillNotCompletedMessage(reason) {
  if (reason === "no_remaining") return "Nothing to fulfill — order may be cancelled or already fulfilled.";
  if (reason === "missing_read_fulfillment_scope") {
    return "The connected Shopify app is missing a read fulfillment-order scope. Reconnect the store with read_assigned_fulfillment_orders or the matching fulfillment read scope.";
  }
  if (reason === "no_fulfillment_orders") {
    return "Shopify returned no fulfillment orders for this order. The store connection may be missing fulfillment permissions, or the order is not fulfillable yet.";
  }
  return reason || "Fulfillment was not completed.";
}
const RECENT_TAG_CACHE_TTL_MS = 60 * 1000;
const recentTagsCache = new Map();

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeOrderShape(value) {
  if (!value || typeof value !== "object") return null;
  return {
    ...value,
    tags: asArray(value.tags),
    variants: asArray(value.variants),
  };
}

const API = {
  async searchOneByNumber(number, store){
    const params = new URLSearchParams({
      limit: "1",
      search: String(number || "").trim(),
      store: (store || "").trim(),
      include_wrong_item_status: "true",
      include_purchase_orders: "false",
    }).toString();
    const res = await authFetch(`/api/orders?${params}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch order (${res.status})`);
    const js = await res.json();
    const list = asArray(js?.orders);
    return list.length ? normalizeOrderShape(list[0]) : null;
  },
  async reportWrongItem(order, store) {
    const params = new URLSearchParams({ store });
    const response = await authFetch(`/api/orders/${encodeURIComponent(order.id)}/wrong-item?${params}`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ order_number: order.number, source: "order_lookup" }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || "Could not report the wrong item.");
    return result;
  },
  async addTag(orderId, tag, store){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/add-tag${qs}`, {
      method: "POST",
      headers: authHeaders({"Content-Type":"application/json"}),
      body: JSON.stringify({ tag }),
    });
    if (!res.ok) throw new Error("Failed to add tag");
  },
  async removeTag(orderId, tag, store){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/remove-tag${qs}`, {
      method: "POST",
      headers: authHeaders({"Content-Type":"application/json"}),
      body: JSON.stringify({ tag }),
    });
    if (!res.ok) throw new Error("Failed to remove tag");
  },
  async appendNote(orderId, append, store){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/append-note${qs}`, {
      method: "POST",
      headers: authHeaders({"Content-Type":"application/json"}),
      body: JSON.stringify({ append }),
    });
    if (!res.ok) throw new Error("Failed to update note");
  },
  async fulfill(orderId, store, orderNumber, extraBody = {}){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/fulfill-tracked${qs}`, {
      method: "POST",
      headers: authHeaders({"Content-Type":"application/json"}),
      body: JSON.stringify({
        order_number: String(orderNumber || "").replace(/^#/, "") || null,
        ...extraBody,
      }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.detail || "Failed to fulfill order");
    }
    return res.json();
  },
  async fulfillWithSelection(orderId, store, lineItemsByFulfillmentOrder, orderNumber, extraBody = {}){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/fulfill-tracked${qs}`, {
      method: "POST",
      headers: authHeaders({"Content-Type":"application/json"}),
      body: JSON.stringify({
        lineItemsByFulfillmentOrder,
        order_number: String(orderNumber || "").replace(/^#/, "") || null,
        ...extraBody,
      }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.detail || "Failed to fulfill order");
    }
    return res.json();
  },
  async getFulfillmentOrders(orderId, store){
    const qs = store ? `?store=${encodeURIComponent(store)}` : "";
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/fulfillment-orders${qs}`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Failed to fetch fulfillment orders");
    return res.json();
  },
  async fetchPurchaseOrderBadges(variants, store, signal){
    const params = new URLSearchParams({ store: (store || "").trim() });
    const res = await authFetch(`/api/order-purchase-orders?${params}`, {
      method: "POST",
      signal,
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ variants: badgeVariantInputs(asArray(variants)) }),
    });
    if (!res.ok) throw new Error("Failed to fetch purchase-order status");
    return res.json();
  },
  async fetchRecentTags(store){
    const cacheKey = String(store || "").trim().toLowerCase() || "default";
    const now = Date.now();
    const cached = recentTagsCache.get(cacheKey);
    if (cached?.value && cached.expiresAt > now) return cached.value;
    if (cached?.promise) return cached.promise;
    const request = (async () => {
    const params = new URLSearchParams({
      store: (store || "").trim(),
    }).toString();
    const res = await authFetch(`/api/order-tags?${params}`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Failed to fetch tags");
    const js = await res.json();
      const tags = asArray(js?.tags);
      recentTagsCache.set(cacheKey, { value: tags, expiresAt: Date.now() + RECENT_TAG_CACHE_TTL_MS, promise: null });
      return tags;
    })().catch((error) => {
      recentTagsCache.delete(cacheKey);
      throw error;
    });
    recentTagsCache.set(cacheKey, { value: null, expiresAt: 0, promise: request });
    return request;
  },
  async fetchCustomerRecentOrders({ phone, customerName, excludeOrderNumber, excludeStore, excludeOrderGid, signal } = {}) {
    const params = new URLSearchParams();
    if (phone) params.set("phone", String(phone).trim());
    if (customerName) params.set("customer_name", String(customerName).trim());
    if (excludeOrderNumber) params.set("exclude_order_number", normalizeOrderNum(excludeOrderNumber));
    if (excludeStore) params.set("exclude_store", String(excludeStore).trim().toLowerCase());
    if (excludeOrderGid) params.set("exclude_order_gid", String(excludeOrderGid).trim());
    const res = await authFetch(`/api/orders/customer-recent?${params.toString()}`, {
      signal,
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error("Failed to fetch customer recent orders");
    return res.json();
  }
};

class DeliveryPopupBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, retryKey: 0, autoRetried: false };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("[DeliveryPopup] Render failure:", error, info);
    if (this.props.background && !this.state.autoRetried) {
      this.retryTimer = setTimeout(() => {
        this.setState((state) => ({
          error: null,
          retryKey: state.retryKey + 1,
          autoRetried: true,
        }));
      }, 500);
      return;
    }
    this.props.onError?.(error);
  }

  componentDidUpdate(previousProps) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null, retryKey: this.state.retryKey + 1, autoRetried: false });
    }
  }

  componentWillUnmount() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  retry = () => {
    this.setState((state) => ({ error: null, retryKey: state.retryKey + 1, autoRetried: true }));
  };

  render() {
    if (!this.state.error) {
      return <React.Fragment key={this.state.retryKey}>{this.props.children}</React.Fragment>;
    }
    if (this.props.background) return null;
    return (
      <div className="fixed inset-0 z-[9999] bg-black/40 flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl text-center">
          <div className="text-3xl mb-2">⚠️</div>
          <h3 className="text-lg font-bold text-gray-900">Delivery label temporarily stopped</h3>
          <p className="mt-2 text-sm text-gray-600">The order page is still safe. Retry this label flow or close it and continue working.</p>
          <div className="mt-5 flex gap-2">
            <button onClick={this.props.onClose} className="flex-1 rounded-xl border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700">Close</button>
            <button onClick={this.retry} className="flex-1 rounded-xl bg-blue-600 px-4 py-2 text-sm font-semibold text-white">Retry</button>
          </div>
        </div>
      </div>
    );
  }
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

const DELIVERY_COMPANIES = [
  { name: '12livery', bg: 'bg-red-500',     border: 'border-red-600',     text: 'text-white',    hover: 'hover:bg-red-600' },
  { name: 'ibex',     bg: 'bg-blue-600',    border: 'border-blue-700',    text: 'text-white',    hover: 'hover:bg-blue-700' },
  { name: 'l24',      bg: 'bg-emerald-500', border: 'border-emerald-600', text: 'text-white',    hover: 'hover:bg-emerald-600' },
  { name: 'k',        bg: 'bg-amber-400',   border: 'border-amber-500',   text: 'text-gray-900', hover: 'hover:bg-amber-500' },
  { name: 'lx',       bg: 'bg-purple-600',  border: 'border-purple-700',  text: 'text-white',    hover: 'hover:bg-purple-700' },
  { name: 'pal',      bg: 'bg-orange-500',  border: 'border-orange-600',  text: 'text-white',    hover: 'hover:bg-orange-600' },
  { name: 'meta',     bg: 'bg-pink-500',    border: 'border-pink-600',    text: 'text-white',    hover: 'hover:bg-pink-600' },
  { name: 'fast',     bg: 'bg-teal-500',    border: 'border-teal-600',    text: 'text-white',    hover: 'hover:bg-teal-600' },
  { name: 'oscario',  bg: 'bg-indigo-600',  border: 'border-indigo-700',  text: 'text-white',    hover: 'hover:bg-indigo-700' },
];
const COMPANY_NAMES_LOWER = DELIVERY_COMPANIES.map(c => c.name.toLowerCase());

function createEmptyFoData() {
  return { orders: [], mapByVariant: {}, selectedLineItemIds: new Set() };
}

function buildFulfilledQueueOrder(baseOrder, foData) {
  if (!baseOrder) return null;
  const quantities = new Map();
  const fulfillAll = !foData?.orders?.length;
  (foData?.orders || []).forEach((group) => {
    (group.lineItems || []).forEach((lineItem) => {
      if (foData.selectedLineItemIds.has(lineItem.id)) {
        const variantId = String(lineItem.variantId || "").trim();
        if (variantId) quantities.set(variantId, (quantities.get(variantId) || 0) + Math.max(0, Number(lineItem.remainingQuantity) || 0));
      }
    });
  });
  const variants = fulfillAll
    ? (baseOrder.variants || []).map((variant) => isRemovedOrderVariant(variant) ? variant : { ...variant, status: "fulfilled", unfulfilled_qty: 0 })
    : applyFulfillmentQuantities(baseOrder.variants, quantities);
  const hasRemaining = expandOrderUnits(variants).some((variant) => variant.status === "unfulfilled");
  return {
    ...baseOrder,
    fulfillment_status: hasRemaining ? "PARTIALLY_FULFILLED" : "FULFILLED",
    variants,
  };
}

export default function OrderLookup({ showPages = false, active = true }){
  const [store, setStore] = useState(() => {
    return readCurrentStore();
  });
  useEffect(() => {
    persistStoreSelection(store);
  }, [store]);

  const [query, setQuery] = useState(() => {
    try {
      const params = new URLSearchParams(location.search);
      return params.get("q") || "";
    } catch { return ""; }
  });
  const [order, setOrder] = useState(null);
  const [wrongItemRequests, setWrongItemRequests] = useState(() => new Set());
  const [wrongItemError, setWrongItemError] = useState(null);
  const wrongItemSubmitting = useRef(new Set());
  const [purchaseOrderState, setPurchaseOrderState] = useState("loading");
  // Refresh variant stock independently so inventory updates do not reset
  // the current guide, tags, address edits, or fulfillment selection.
  useEffect(() => {
    if (!order?.id) return;
    const orderId = order.id;
    const watcher = createPurchaseOrderWatcher({
      fetchBadges: (signal) => API.fetchPurchaseOrderBadges(order.variants, store, signal),
      onResult: (badges, stock) => setOrder((current) => current?.id !== orderId ? current : applyPurchaseOrderBadges(current, badges, stock)),
      onState: setPurchaseOrderState,
      isVisible: () => document.visibilityState !== "hidden",
    });
    const refreshPurchaseOrders = watcher.refresh;
    const unsubscribePurchaseOrders = subscribeToPurchaseOrderChanges(store, refreshPurchaseOrders);
    window.addEventListener("focus", refreshPurchaseOrders);
    document.addEventListener("visibilitychange", refreshPurchaseOrders);
    return () => {
      watcher.stop();
      unsubscribePurchaseOrders();
      window.removeEventListener("focus", refreshPurchaseOrders);
      document.removeEventListener("visibilitychange", refreshPurchaseOrders);
    };
  }, [order?.id, store]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [newTag, setNewTag] = useState("");
  const [noteAppend, setNoteAppend] = useState("");
  const [message, setMessage] = useState(null);
  const [overrideInfo, setOverrideInfo] = useState(null);
  const [tagSuggestions, setTagSuggestions] = useState([]);
  const [tagQuery, setTagQuery] = useState("");
  const [showTagDropdown, setShowTagDropdown] = useState(false);
  const [foData, setFoData] = useState({ orders: [], mapByVariant: {}, selectedLineItemIds: new Set() });
  const [agentToday, setAgentToday] = useState({ name: "", fulfilledToday: 0, loading: false });
  const [agentTodayReloadKey, setAgentTodayReloadKey] = useState(0);

  const [guideActive, setGuideActive] = useState(false);
  const [activeGuideSection, setActiveGuideSection] = useState(null);
  const [badgeSubStep, setBadgeSubStep] = useState(0);
  const [guideDirection, setGuideDirection] = useState(1);
  const [companyConfirm, setCompanyConfirm] = useState(null);

  const [fulfillConfirm, setFulfillConfirm] = useState(false);
  const [showDeliveryPopup, setShowDeliveryPopup] = useState(false);
  const [hasOtherStoreItems, setHasOtherStoreItems] = useState(false);
  const [linkedStoreQuery, setLinkedStoreQuery] = useState("");
  const [linkedStoreLoading, setLinkedStoreLoading] = useState(false);
  const [linkedStoreError, setLinkedStoreError] = useState("");
  const [linkedStoreEntries, setLinkedStoreEntries] = useState([]);
  const [combinedCashDraft, setCombinedCashDraft] = useState("");
  const combinedCashTouchedRef = useRef(false);
  const linkedOrderAnchorRef = useRef(null);
  const [customerRecentOrders, setCustomerRecentOrders] = useState([]);
  const [customerRecentLoading, setCustomerRecentLoading] = useState(false);
  const [customerRecentError, setCustomerRecentError] = useState("");
  const [exchangeManualStore, setExchangeManualStore] = useState(() => readCurrentStore("irrakids"));
  const [exchangeManualQuery, setExchangeManualQuery] = useState("");
  const [exchangeOrderEntry, setExchangeOrderEntry] = useState(null);
  const [exchangeOrderLoading, setExchangeOrderLoading] = useState(false);
  const [exchangeOrderError, setExchangeOrderError] = useState("");
  const [exchangeLinkChecked, setExchangeLinkChecked] = useState(true);
  const [exchangeReturnedItems, setExchangeReturnedItems] = useState("");
  const exchangeOrderAnchorRef = useRef(null);
  const [printQueueStorageKey] = useState(() => {
    const userId = loadAuth()?.user?.id;
    return userId ? `collector-delivery-prints:${userId}` : null;
  });
  const [printQueue, setPrintQueue] = useState(() => {
    if (!printQueueStorageKey) return [];
    try {
      const jobs = JSON.parse(sessionStorage.getItem(printQueueStorageKey) || "[]");
      return Array.isArray(jobs) ? jobs.filter(job => typeof job?.jobId === "string") : [];
    } catch {
      return [];
    }
  });
  const [printStatusUnavailable, setPrintStatusUnavailable] = useState(false);
  const [printQueueFlight, setPrintQueueFlight] = useState(null);
  const [queuePulse, setQueuePulse] = useState(false);
  const [labelQueueItems, setLabelQueueItems] = useState([]);
  const [mobileQueueOpen, setMobileQueueOpen] = useState(false);
  const printRetries = useRef(new Map());

  const inputRef = useRef(null);
  const sectionRefs = useRef({});
  const guideInitializedRef = useRef(false);
  const guideAnimatingRef = useRef(false);
  const guideUnlockTimerRef = useRef(null);
  const searchTokenRef = useRef(0);
  useEffect(() => {
    if (query.trim() && searchTokenRef.current === 0) void doSearch(query);
  }, []);
  const printQueueRef = useRef(null);
  const queuePulseTimerRef = useRef(null);
  const queueFlightTimerRef = useRef(null);
  const printQueuePollKey = useMemo(
    () => printQueue
      .filter((item) => item.status !== "failed" && item.status !== "not_found")
      .map((item) => item.jobId)
      .sort()
      .join("|"),
    [printQueue]
  );
  const printQueueById = useMemo(() => new Map(printQueue.map(item => [item.jobId, item])), [printQueue]);
  const activeLabelQueueItems = useMemo(() => {
    return [...labelQueueItems]
      // The label flow starts only once Shopify has accepted the fulfillment.
      .filter((item) => !item.jobId && (!item.fulfillState || item.fulfillState === "done"))
      .sort((a, b) => Number(a?.createdAt || 0) - Number(b?.createdAt || 0));
  }, [labelQueueItems]);
  const registerSection = useCallback((key) => (el) => {
    if (el) sectionRefs.current[key] = el;
    else delete sectionRefs.current[key];
  }, []);

  useEffect(() => { try { inputRef.current?.focus(); } catch {} }, []);
  useEffect(() => {
    // Fetch the label-flow code and Delivery settings while the agent is still
    // looking at the order, not after they press Fulfill.
    loadDeliveryLabelPopup()
      .then((mod) => mod?.prewarmDeliveryBootstrap?.())
      .catch(() => {});
  }, []);
  useEffect(() => () => {
    try { if (queuePulseTimerRef.current) clearTimeout(queuePulseTimerRef.current); } catch {}
    try { if (queueFlightTimerRef.current) clearTimeout(queueFlightTimerRef.current); } catch {}
  }, []);
  useEffect(() => {
    if (!printQueueStorageKey) return;
    try {
      sessionStorage.setItem(printQueueStorageKey, JSON.stringify(printQueue.map(
        ({ jobId, orderNumber, request, status }) => ({ jobId, orderNumber, request, status }),
      )));
    } catch {}
  }, [printQueueStorageKey, printQueue]);
  useEffect(() => {
    if (!printQueuePollKey) {
      setPrintStatusUnavailable(false);
      return;
    }
    const ids = printQueuePollKey.split("|");
    const controller = new AbortController();
    let timer;
    async function pollQueue() {
      let nextPoll = 2000;
      try {
        const statuses = {};
        for (let start = 0; start < ids.length; start += 50) {
          const params = new URLSearchParams(ids.slice(start, start + 50).map(id => ["job_ids", id]));
          const res = await authFetch(`/api/print-job-statuses?${params}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
          });
          if (!res.ok) throw new Error("Print status unavailable");
          Object.assign(statuses, (await res.json()).statuses);
        }
        if (controller.signal.aborted) return;
        setPrintStatusUnavailable(false);
        setPrintQueue(prev => {
          if (!prev.some(item => statuses[item.jobId] && statuses[item.jobId] !== item.status)) return prev;
          return prev.filter(item => statuses[item.jobId] !== "done").map(item => {
            const status = statuses[item.jobId];
            return status && status !== item.status ? { ...item, status } : item;
          });
        });
        setLabelQueueItems(prev => prev.some(item => statuses[item.jobId] === "done")
          ? prev.filter(item => statuses[item.jobId] !== "done") : prev);
      } catch {
        if (controller.signal.aborted) return;
        setPrintStatusUnavailable(true);
        nextPoll = 5000;
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(pollQueue, nextPoll);
      }
    }
    void pollQueue();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [printQueuePollKey]);

  useEffect(() => {
    let cancelled = false;
    async function loadAgentToday(){
      try {
        if (!cancelled) setAgentToday(prev => ({ ...prev, loading: true }));
        const res = await authFetch("/api/agent/today-summary", { headers: authHeaders({ "Accept": "application/json" }) });
        if (!res.ok) throw new Error("Failed");
        const js = await res.json();
        if (cancelled) return;
        setAgentToday({
          name: String(js?.user?.name || js?.user?.email || ""),
          fulfilledToday: Number(js?.fulfilled_today || 0),
          loading: false,
        });
      } catch {
        if (!cancelled) setAgentToday(prev => ({ ...prev, loading: false }));
      }
    }
    loadAgentToday();
    return () => { cancelled = true; };
  }, [agentTodayReloadKey]);

  // Fulfilled orders that are not a Delivery order yet. The list is built on
  // the server from Delivery's merchant queues, so an order an agent left in an
  // error state stays here after a reload, on any device, until it is sent.
  const [unsent, setUnsent] = useState({ items: [], errors: [], loading: false, checkedAt: null, failed: "" });
  const [unsentOpen, setUnsentOpen] = useState(false);
  const [unsentReloadKey, setUnsentReloadKey] = useState(0);
  const pendingUnsentOpenRef = useRef(null);
  useEffect(() => {
    let cancelled = false;
    async function loadUnsent(){
      if (!cancelled) setUnsent(prev => ({ ...prev, loading: true }));
      try {
        const res = await authFetch("/api/delivery-unsent", { headers: authHeaders({ "Accept": "application/json" }) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const js = await res.json();
        if (cancelled) return;
        setUnsent({
          items: Array.isArray(js?.items) ? js.items : [],
          errors: Array.isArray(js?.errors) ? js.errors : [],
          loading: false,
          checkedAt: js?.checkedAt || null,
          failed: "",
        });
      } catch (e) {
        if (!cancelled) setUnsent(prev => ({ ...prev, loading: false, failed: e?.message || "Could not load" }));
      }
    }
    loadUnsent();
    const timer = setInterval(loadUnsent, 60000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [unsentReloadKey, agentTodayReloadKey]);
  const unsentErrorCount = useMemo(() => unsent.items.filter((item) => item?.hasError).length, [unsent.items]);

  const handleLogout = useCallback(() => {
    clearAuth();
    try {
      window.dispatchEvent(new CustomEvent("orderCollectorAuthCleared", { detail: { reason: "logout" } }));
    } catch {}
    try { location.href = "/login"; } catch {}
  }, []);

  const resetLookupForNextOrder = useCallback((nextMessage = null) => {
    searchTokenRef.current += 1;
    setWrongItemError(null);
    setShowDeliveryPopup(false);
    setQuery("");
    setOrder(null);
    setLoading(false);
    setError(null);
    setMessage(nextMessage);
    setOverrideInfo(null);
    setNewTag("");
    setNoteAppend("");
    setTagQuery("");
    setShowTagDropdown(false);
    setFoData(createEmptyFoData());
    setGuideActive(false);
    setActiveGuideSection(null);
    setBadgeSubStep(0);
    setCompanyConfirm(null);
    setFulfillConfirm(false);
    setHasOtherStoreItems(false);
    setLinkedStoreQuery("");
    setLinkedStoreLoading(false);
    setLinkedStoreError("");
    setLinkedStoreEntries([]);
    setCombinedCashDraft("");
    combinedCashTouchedRef.current = false;
    setCustomerRecentOrders([]);
    setCustomerRecentLoading(false);
    setCustomerRecentError("");
    setExchangeManualQuery("");
    setExchangeOrderEntry(null);
    setExchangeOrderLoading(false);
    setExchangeOrderError("");
    setExchangeLinkChecked(true);
    setExchangeReturnedItems("");
    if (location.pathname === "/order-lookup") try {
      const params = new URLSearchParams(location.search);
      params.delete("q");
      history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
    } catch {}
    try {
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch {}
    if (nextMessage) {
      try { setTimeout(() => setMessage(null), 2200); } catch {}
    }
  }, []);

  const handleStoreChange = useCallback((nextStore) => {
    if (nextStore === store) return;
    // Invalidate searches immediately, before a response for the old store can
    // enter the newly selected screen or start a badge request there.
    resetLookupForNextOrder();
    setStore(nextStore);
  }, [store, resetLookupForNextOrder]);

  const handlePrintedQueued = useCallback((payload = {}) => {
    const orderNumber = String(payload.orderNumber || order?.number || "").replace(/^#/, "").trim();
    const queueItem = {
      jobId: payload.jobId,
      orderNumber,
      request: payload.request,
      status: "pending",
    };
    setPrintQueue(prev => prev.some(item => item.jobId === queueItem.jobId) ? prev : [queueItem, ...prev]);
    setQueuePulse(true);
    try { if (queuePulseTimerRef.current) clearTimeout(queuePulseTimerRef.current); } catch {}
    queuePulseTimerRef.current = setTimeout(() => setQueuePulse(false), 1200);

    const sourceRect = payload.sourceRect;
    const targetRect = printQueueRef.current?.getBoundingClientRect?.();
    if (sourceRect && targetRect) {
      setPrintQueueFlight({
        id: `flight-${Date.now()}`,
        label: orderNumber ? `#${orderNumber}` : "Queued",
        left: sourceRect.left + (sourceRect.width / 2),
        top: sourceRect.top + (sourceRect.height / 2),
        dx: (targetRect.left + (targetRect.width / 2)) - (sourceRect.left + (sourceRect.width / 2)),
        dy: (targetRect.top + (targetRect.height / 2)) - (sourceRect.top + (sourceRect.height / 2)),
      });
      try { if (queueFlightTimerRef.current) clearTimeout(queueFlightTimerRef.current); } catch {}
      queueFlightTimerRef.current = setTimeout(() => setPrintQueueFlight(null), 760);
    }

  }, [order?.number]);
  const foregroundPrintLookupToken = searchTokenRef.current;
  const handleForegroundPrintQueued = (payload) => {
    handlePrintedQueued(payload);
    if (searchTokenRef.current === foregroundPrintLookupToken) {
      resetLookupForNextOrder(`Order #${payload.orderNumber} added to the print queue.`);
    }
  };
  const handleQueueItemStateChange = useCallback((queueId, nextState) => {
    setLabelQueueItems(prev => prev.map((item) => (
      item.queueId === queueId && !item.jobId
        ? {
            ...item,
            statusKey: nextState?.statusKey || item.statusKey,
            statusLabel: nextState?.statusLabel || item.statusLabel,
            deliveryOrderId: nextState?.deliveryOrderId || item.deliveryOrderId,
            envoyCode: nextState?.envoyCode || item.envoyCode,
            companyName: nextState?.companyName || item.companyName,
            deliveryTag: nextState?.deliveryTag || item.deliveryTag,
            error: nextState?.error || "",
            // Extended state for side panel
            phase: nextState?.phase || item.phase,
            busy: typeof nextState?.busy === "boolean" ? nextState.busy : !!item.busy,
            companies: nextState?.companies || item.companies || [],
            companyId: nextState?.companyId || item.companyId || "",
            cityName: nextState?.cityName || item.cityName || "",
            cityOptions: nextState?.cityOptions || item.cityOptions || [],
            allCityOptions: nextState?.allCityOptions || item.allCityOptions || [],
            globalCities: nextState?.globalCities || item.globalCities || [],
            partnerSendState: nextState?.partnerSendState || item.partnerSendState || {},
            sendActionLabel: nextState?.sendActionLabel || item.sendActionLabel || "",
            displayOrderName: nextState?.displayOrderName || item.displayOrderName || "",
            linkedOrders: Array.isArray(nextState?.linkedOrders) ? nextState.linkedOrders : (item.linkedOrders || []),
            primaryCashAmount: nextState?.primaryCashAmount ?? item.primaryCashAmount ?? null,
            suggestedCombinedCash: nextState?.suggestedCombinedCash ?? item.suggestedCombinedCash ?? null,
            combinedCashInput: nextState?.combinedCashInput !== undefined ? nextState.combinedCashInput : (item.combinedCashInput ?? ""),
            priceConfirmed: typeof nextState?.priceConfirmed === "boolean" ? nextState.priceConfirmed : !!item.priceConfirmed,
            confirmedPrice: nextState?.confirmedPrice ?? item.confirmedPrice ?? null,
            priceSaving: typeof nextState?.priceSaving === "boolean" ? nextState.priceSaving : !!item.priceSaving,
            priceError: nextState?.priceError !== undefined ? nextState.priceError : (item.priceError || ""),
            requiresPriceConfirmation: typeof nextState?.requiresPriceConfirmation === "boolean" ? nextState.requiresPriceConfirmation : !!item.requiresPriceConfirmation,
            priceCheckSatisfied: typeof nextState?.priceCheckSatisfied === "boolean" ? nextState.priceCheckSatisfied : (item.priceCheckSatisfied !== false),
            actions: nextState?.actions || item.actions || null,
          }
        : item
    )));
  }, []);
  const handleQueueItemQueued = useCallback((queueId, payload = {}) => {
    handlePrintedQueued(payload);
    setLabelQueueItems(prev => prev.map((item) => (
      item.queueId === queueId
        ? {
            ...item,
            jobId: payload.jobId,
            statusKey: "print_queued",
            statusLabel: "Queued to print",
            actions: null,
            busy: false,
            error: "",
            open: false,
          }
        : item
    )));
  }, [handlePrintedQueued]);
  const dismissPrintJob = (jobId) => {
    printRetries.current.delete(jobId);
    setPrintQueue(prev => prev.filter(item => item.jobId !== jobId));
    setLabelQueueItems(prev => prev.filter(item => item.jobId !== jobId));
  };
  const retryPrintJob = async (item) => {
    let retry = printRetries.current.get(item.jobId);
    if (retry?.inFlight) return;
    if (!retry) {
      retry = { requestId: createPrintRequestId(), inFlight: false };
      printRetries.current.set(item.jobId, retry);
    }
    retry.inFlight = true;
    setPrintQueue(prev => prev.map(entry => entry.jobId === item.jobId ? { ...entry, retrying: true, error: "" } : entry));
    try {
      const result = await enqueueDeliveryLabel(item.request, retry.requestId, authFetch);
      printRetries.current.delete(item.jobId);
      setPrintQueue(prev => prev.map(entry => entry.jobId === item.jobId ? {
        ...entry, jobId: result.job_id, status: "pending", retrying: false, error: "",
      } : entry));
      setLabelQueueItems(prev => prev.map(entry => entry.jobId === item.jobId ? { ...entry, jobId: result.job_id } : entry));
    } catch (error) {
      retry.inFlight = false;
      setPrintQueue(prev => prev.map(entry => entry.jobId === item.jobId ? {
        ...entry, retrying: false, error: error.message,
      } : entry));
    }
  };
  const pendingFulfillOrderIds = useMemo(() => new Set(
    labelQueueItems
      .filter((item) => item?.fulfillState === "pending")
      .map((item) => String(item.order?.id || ""))
  ), [labelQueueItems]);
  // An order re-opened while its fulfillment is still in flight must not be
  // fulfilled a second time.
  const fulfillBusy = !!order && pendingFulfillOrderIds.has(String(order.id || ""));
  const updateLabelQueueItem = useCallback((queueId, patch) => {
    setLabelQueueItems(prev => prev.map((item) => (item.queueId === queueId ? { ...item, ...patch } : item)));
  }, []);
  const dismissLabelQueueItem = useCallback((queueId) => {
    setLabelQueueItems(prev => prev.filter((item) => item.queueId !== queueId));
  }, []);
  // Fulfillment runs inside its side-queue card, so the agent can look up the
  // next order immediately instead of waiting on Shopify and Delivery intake.
  const runQueuedFulfillment = useCallback(async (queueId, job) => {
    updateLabelQueueItem(queueId, {
      fulfillState: "pending",
      statusKey: "fulfilling",
      statusLabel: "Fulfilling…",
      error: "",
      actions: null,
    });
    try {
      const extraBody = {};
      if (Array.isArray(job.linkedOrders) && job.linkedOrders.length > 0) {
        extraBody.linked_orders = job.linkedOrders;
        if (job.combinedCashAmount !== null && job.combinedCashAmount !== undefined) {
          extraBody.combined_cash_amount = job.combinedCashAmount;
        }
      }
      if (job.exchangeOrder && job.exchangeOrder.order_number) {
        extraBody.exchange_order = job.exchangeOrder;
      }
      const res = job.groups
        ? await API.fulfillWithSelection(job.orderId, job.store, job.groups, job.orderNumber, extraBody)
        : await API.fulfill(job.orderId, job.store, job.orderNumber, extraBody);
      if (res && res.fulfilled === false) throw new Error(fulfillNotCompletedMessage(res.reason));
      if (!res || res.ok === false) {
        throw new Error(`Fulfillment failed: ${(res?.errors?.[0]?.message) || "Unknown error"}`);
      }
      const failedLinked = (Array.isArray(res?.linked_results) ? res.linked_results : []).filter((lr) => lr && lr.ok === false);
      const linkedWarning = failedLinked.length
        ? `Linked order issue: ${failedLinked.map((lr) => `#${lr.order_number} (${lr.errors?.[0]?.message || lr.reason || "failed"})`).join(", ")}`
        : "";
      updateLabelQueueItem(queueId, {
        fulfillState: "done",
        statusKey: "preparing",
        statusLabel: "Preparing",
        error: linkedWarning,
        actions: null,
        prepared: res?.delivery_label || null,
      });
      setAgentTodayReloadKey((value) => value + 1);
    } catch (e) {
      updateLabelQueueItem(queueId, {
        fulfillState: "failed",
        statusKey: "information_error",
        statusLabel: "Fulfill failed",
        error: e?.message || "Failed to fulfill",
        actions: {
          handleRetry: () => runQueuedFulfillment(queueId, job),
          handleDismiss: () => dismissLabelQueueItem(queueId),
        },
      });
    }
  }, [updateLabelQueueItem, dismissLabelQueueItem]);
  const enqueueFulfilledOrder = useCallback((queuedOrder, extra = {}) => {
    if (!queuedOrder?.id) return null;
    const queueId = `${queuedOrder.id}-${Date.now()}`;
    setLabelQueueItems(prev => [
      {
        queueId,
        order: queuedOrder,
        store: store, // track originating store for correct merchant resolution
        statusKey: "preparing",
        statusLabel: "Preparing",
        deliveryOrderId: "",
        envoyCode: "",
        companyName: "",
        deliveryTag: "",
        error: "",
        open: false,
        jobId: null,
        createdAt: Date.now(),
        ...extra,
      },
      ...prev,
    ]);
    return queueId;
  }, [store]);
  async function doSearch(number){
    setWrongItemError(null);
    const token = searchTokenRef.current + 1;
    searchTokenRef.current = token;
    const n = String(number || query || "").trim().replace(/^#/, "");
    if (!n) return;
    setLoading(true);
    setError(null);
    setOrder(null);
    setOverrideInfo(null);
    setFoData(createEmptyFoData());
    setTagSuggestions([]);
    setGuideActive(false);
    setActiveGuideSection(null);
    setHasOtherStoreItems(false);
    setLinkedStoreQuery("");
    setLinkedStoreLoading(false);
    setLinkedStoreError("");
    setLinkedStoreEntries([]);
    setCombinedCashDraft("");
    combinedCashTouchedRef.current = false;
    setCustomerRecentOrders([]);
    setCustomerRecentLoading(false);
    setCustomerRecentError("");
    setExchangeManualQuery("");
    setExchangeOrderEntry(null);
    setExchangeOrderLoading(false);
    setExchangeOrderError("");
    setExchangeLinkChecked(true);
    setExchangeReturnedItems("");
    try {
      const found = await API.searchOneByNumber(n, store);
      if (searchTokenRef.current !== token) return;
      if (!found){
        setError("Order not found");
        setOrder(null);
        setOverrideInfo(null);
      } else {
        setOrder(found);
        setLoading(false);
        Promise.allSettled([
          (async () => {
            try {
              const r = await authFetch(`/api/overrides?orders=${encodeURIComponent(String(found.number).replace(/^#/, ""))}&store=${encodeURIComponent(store)}`, { headers: authHeaders() });
              const js = await r.json();
              const ov = (js.overrides || {})[String(found.number).replace(/^#/, "")] || null;
              if (searchTokenRef.current === token) setOverrideInfo(ov || null);
            } catch {
              if (searchTokenRef.current === token) setOverrideInfo(null);
            }
          })(),
          (async () => {
            try {
              const fo = await API.getFulfillmentOrders(found.id, store);
              const byVar = {};
              const sel = new Set();
              (fo.fulfillmentOrders || []).forEach(g => {
                (g.lineItems || []).forEach(li => {
                  const vid = (li.variantId || "").trim();
                  if (vid) {
                    byVar[vid] = byVar[vid] || [];
                    byVar[vid].push({ foId: g.id, id: li.id, remainingQuantity: li.remainingQuantity, sku: li.sku, title: li.title });
                    if (li.remainingQuantity > 0) sel.add(li.id);
                  }
                });
              });
              if (searchTokenRef.current === token) {
                setFoData({ orders: (fo.fulfillmentOrders || []), mapByVariant: byVar, selectedLineItemIds: sel });
              }
            } catch {
              if (searchTokenRef.current === token) setFoData(createEmptyFoData());
            }
          })(),
          (async () => {
            try {
              const all = await API.fetchRecentTags(store);
              if (searchTokenRef.current === token) setTagSuggestions(all);
            } catch {
              if (searchTokenRef.current === token) setTagSuggestions([]);
            }
          })(),
        ]);
      }
      if (location.pathname === "/order-lookup") try {
        const params = new URLSearchParams(location.search);
        params.set("q", n);
        history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
      } catch {}
      return found || null;
    } catch (e){
      if (searchTokenRef.current !== token) return null;
      setError(e?.message || "Search failed");
      return null;
    } finally {
      if (searchTokenRef.current === token) setLoading(false);
    }
  }

  // Load an unsent order and reopen its label flow, which finds the queue row
  // and shows whatever still blocks it (for example an unrecognised city).
  function openUnsentOrder(item){
    const number = String(item?.orderNumber || "").replace(/^#/, "").trim();
    if (!number) return;
    setUnsentOpen(false);
    setQuery(number);
    const itemStore = String(item?.store || "").trim().toLowerCase();
    if (itemStore && itemStore !== store) {
      // doSearch reads the store from this render; search once it has switched.
      pendingUnsentOpenRef.current = number;
      handleStoreChange(itemStore);
      setQuery(number);
      return;
    }
    doSearch(number).then((found) => { if (found) setShowDeliveryPopup(true); });
  }
  useEffect(() => {
    const pending = pendingUnsentOpenRef.current;
    if (!pending) return;
    pendingUnsentOpenRef.current = null;
    doSearch(pending).then((found) => { if (found) setShowDeliveryPopup(true); });
  }, [store]);

  async function retryUnsentIntake(item){
    const number = String(item?.orderNumber || "").replace(/^#/, "").trim();
    if (!number) return;
    try {
      const res = await authFetch("/api/delivery-unsent/retry", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ store: item.store, order_number: number }),
      });
      const js = await res.json().catch(() => ({}));
      setMessage(js?.ok
        ? `#${number} is in the Delivery queue now. Open it to send it.`
        : `Delivery still has no #${number} (${js?.reason || `HTTP ${res.status}`}).`);
    } catch (e) {
      setError(e?.message || `Could not retry #${number}`);
    } finally {
      setUnsentReloadKey((value) => value + 1);
    }
  }

  async function handleAddTag(){
    const tag = (newTag || "").trim();
    if (!tag || !order) return;
    try {
      await API.addTag(order.id, tag, store);
      setNewTag("");
      setMessage("Tag added");
      try { setTimeout(()=>setMessage(null), 1400); } catch {}
      setOrder(prev => prev ? ({ ...prev, tags: Array.from(new Set([...(prev.tags || []), tag])) }) : prev);
    } catch (e){
      setError(e?.message || "Failed to add tag");
    }
  }
  async function handleRemoveTag(tag){
    if (!order || !tag) return;
    try {
      await API.removeTag(order.id, tag, store);
      setMessage("Tag removed");
      try { setTimeout(()=>setMessage(null), 1400); } catch {}
      setOrder(prev => prev ? ({ ...prev, tags: (prev.tags || []).filter(t => t !== tag) }) : prev);
    } catch (e){
      setError(e?.message || "Failed to remove tag");
    }
  }
  async function handleAppendNote(){
    const append = (noteAppend || "").trim();
    if (!append || !order) return;
    try {
      await API.appendNote(order.id, append, store);
      setNoteAppend("");
      setMessage("Note updated");
      try { setTimeout(()=>setMessage(null), 1400); } catch {}
      setOrder(prev => prev ? ({ ...prev, note: ((prev.note || "").trim() ? `${(prev.note || "").trim()}\n${append}` : append) }) : prev);
    } catch (e){
      setError(e?.message || "Failed to update note");
    }
  }

  const totalPrice = useMemo(() => {
    try { return Number(order?.total_price || 0).toFixed(2); } catch { return String(order?.total_price || 0); }
  }, [order]);
  const shippingPrice = useMemo(() => {
    try {
      if (order?.shipping_price == null) return null;
      return Number(order.shipping_price).toFixed(2);
    } catch { return null; }
  }, [order]);
  const discountTotal = useMemo(() => {
    try {
      if (order?.discount_total == null) return null;
      return Number(order.discount_total).toFixed(2);
    } catch { return null; }
  }, [order]);
  const currencyCode = useMemo(() => String(order?.currency_code || "").trim() || "", [order]);

  const _isRemovedVariant = isRemovedOrderVariant;

  const orderUnits = useMemo(() => expandOrderUnits(order?.variants), [order?.variants]);

  const removedItems = useMemo(() => {
    if (!Array.isArray(order?.variants)) return [];
    return order.variants.filter(_isRemovedVariant);
  }, [order, _isRemovedVariant]);

  const isOrderCancelled = useMemo(() => !!order?.cancelled_at, [order]);

  const isOrderFulfilled = useMemo(() => {
    if (!order || isOrderCancelled) return false;
    const fs = String(order.fulfillment_status || "").toUpperCase();
    if (fs === "FULFILLED") return true;
    const active = orderUnits.filter((variant) => variant.status !== "removed");
    if (active.length === 0) return false;
    const byVariants = active.every((variant) => variant.status === "fulfilled");
    const byFO = Array.isArray(foData?.orders) && foData.orders.length > 0 && foData.orders.every((g) =>
      ((g?.lineItems || []).every((li) => Number(li?.remainingQuantity || 0) <= 0))
    );
    return byVariants || byFO;
  }, [order, orderUnits, foData, isOrderCancelled]);

  const screenshotTimeline = useMemo(
    () => parseScreenshotTimeline(order?.note),
    [order?.note],
  );

  const commentLines = useMemo(
    () => parseCommentLines(order?.note, screenshotTimeline),
    [order?.note, screenshotTimeline],
  );

  const filteredTagSuggestions = useMemo(() => {
    const q = (tagQuery || newTag || "").trim().toLowerCase();
    const suggestions = asArray(tagSuggestions);
    if (!q) return suggestions.slice(0, 20);
    return suggestions.filter(t => String(t).toLowerCase().includes(q)).slice(0, 20);
  }, [newTag, tagQuery, tagSuggestions]);

  /* ── Guide logic ─────────────────────────────────────── */

  const unfulfilledItems = useMemo(() => {
    return orderUnits.filter((v) => v.status === "unfulfilled");
  }, [orderUnits]);

  const fulfilledItems = useMemo(() => {
    return orderUnits.filter((v) => v.status === "fulfilled");
  }, [orderUnits]);

  const guideSteps = useMemo(() => {
    if (!order) return [];
    const steps = [
      { key: 'sales-channel', label: 'Sales Channel' },
      { key: 'comments', label: 'Comments' },
      { key: 'shipping', label: 'Shipping Address' },
    ];
    unfulfilledItems.forEach((_, i) => {
      steps.push({ key: `item-${i}`, label: `Item ${i + 1}` });
    });
    steps.push({ key: 'totals', label: 'Order Totals' });
    if (removedItems.length > 0) {
      steps.push({ key: 'removed', label: `Removed (${removedItems.length})` });
    }

    // Add individual steps for screenshots
    if (screenshotTimeline.length > 0) {
      screenshotTimeline.forEach((_, i) => {
        steps.push({ key: `screenshot-${i}`, label: `Screenshot ${i + 1}` });
      });
    } else {
      steps.push({ key: 'screenshots', label: 'Agent Screenshots' });
    }
    
    steps.push({ key: 'tags', label: 'Tags' });
    if (hasExchangeTag(order) && exchangeOrderEntry?.order) {
      const exNum = normalizeOrderNum(exchangeOrderEntry.order.number);
      steps.push({ key: 'exchange-order', label: `Exchange #${exNum || ''}` });
    }
    if (String(store || "").trim().toLowerCase() === "irrakids" && hasOtherStoreItems && linkedStoreEntries.length > 0) {
      linkedStoreEntries.forEach((entry, idx) => {
        const loNum = normalizeOrderNum(entry?.order?.number);
        steps.push({ key: `linked-${idx}`, label: `Irranova #${loNum || idx + 1}` });
      });
    }
    steps.push({ key: 'fulfillment-action', label: 'Fulfillment Action' });
    return steps;
  }, [order, unfulfilledItems, removedItems, screenshotTimeline, store, hasOtherStoreItems, linkedStoreEntries, exchangeOrderEntry]);

  const guideStepIndex = useMemo(() => {
    if (!activeGuideSection) return -1;
    return guideSteps.findIndex(s => s.key === activeGuideSection);
  }, [activeGuideSection, guideSteps]);

  useEffect(() => () => {
    if (guideUnlockTimerRef.current) {
      clearTimeout(guideUnlockTimerRef.current);
    }
  }, []);

  function lockGuideNavigation() {
    guideAnimatingRef.current = true;
    if (guideUnlockTimerRef.current) clearTimeout(guideUnlockTimerRef.current);
    guideUnlockTimerRef.current = setTimeout(() => {
      guideAnimatingRef.current = false;
    }, 560);
  }

  function isGuideTypingTarget(target) {
    const tag = target?.tagName?.toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable || Boolean(target?.closest?.("a, button"));
  }

  useEffect(() => {
    if (!guideActive) {
      guideInitializedRef.current = false;
      guideAnimatingRef.current = false;
      setGuideDirection(1);
      if (guideUnlockTimerRef.current) clearTimeout(guideUnlockTimerRef.current);
      return;
    }
    if (!order) return;

    if (!guideInitializedRef.current) {
      const firstKey = guideSteps[0]?.key;
      if (firstKey) {
        setActiveGuideSection(firstKey);
      }
      guideInitializedRef.current = true;
    }
  }, [guideActive, order, guideSteps]);

  useEffect(() => {
    if (!active || !guideActive) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [active, guideActive]);

  useEffect(() => {
    if (!active || !guideActive || !guideSteps.length) return;

    let wheelDelta = 0;
    let touchStartY = null;

    const onWheel = (e) => {
      if (Math.abs(e.deltaY) < 6) return;
      e.preventDefault();
      if (guideAnimatingRef.current) return;
      wheelDelta += e.deltaY;
      if (Math.abs(wheelDelta) < 34) return;
      const direction = wheelDelta > 0 ? 1 : -1;
      wheelDelta = 0;
      if (direction > 0) guideNext();
      else guidePrev();
    };

    const onKeyDown = (e) => {
      if (isGuideTypingTarget(e.target)) return;
      if (guideAnimatingRef.current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setGuideActive(false);
        setActiveGuideSection(null);
      } else if (["ArrowDown", "PageDown", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        guideNext();
      } else if (["ArrowUp", "PageUp"].includes(e.key)) {
        e.preventDefault();
        guidePrev();
      }
    };

    const onTouchStart = (e) => {
      touchStartY = e.touches?.[0]?.clientY ?? null;
    };

    const onTouchMove = (e) => {
      const currentY = e.touches?.[0]?.clientY;
      if (touchStartY == null || currentY == null) return;
      const delta = touchStartY - currentY;
      if (Math.abs(delta) < 40) return;
      e.preventDefault();
      if (guideAnimatingRef.current) return;
      touchStartY = currentY;
      if (delta > 0) guideNext();
      else guidePrev();
    };

    const onTouchEnd = () => {
      touchStartY = null;
    };

    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd);

    return () => {
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
    };
  }, [active, guideActive, guideSteps, guideStepIndex]);

  useEffect(() => {
    if (!guideActive) { setBadgeSubStep(0); return; }
    const isItem = activeGuideSection?.startsWith('item-');
    if (!isItem) { setBadgeSubStep(0); return; }
    setBadgeSubStep(1);
    const t = setTimeout(() => setBadgeSubStep(2), 900);
    return () => clearTimeout(t);
  }, [activeGuideSection, guideActive]);

  function toggleGuide() {
    if (guideActive) {
      setGuideActive(false);
      setActiveGuideSection(null);
    } else {
      setGuideDirection(1);
      setActiveGuideSection(guideSteps[0]?.key || null);
      setGuideActive(true);
    }
  }

  function guideGoTo(key, forcedDirection = 0) {
    const nextIndex = guideSteps.findIndex((step) => step.key === key);
    if (nextIndex < 0) return;
    const resolvedDirection = forcedDirection || (guideStepIndex < 0 ? 1 : (nextIndex > guideStepIndex ? 1 : -1));
    setGuideDirection(resolvedDirection);
    setActiveGuideSection(key);
    lockGuideNavigation();
  }

  function guideNext() {
    const idx = guideStepIndex;
    const next = guideSteps[idx + 1];
    if (next) guideGoTo(next.key, 1);
  }

  function guidePrev() {
    const idx = guideStepIndex;
    const prev = guideSteps[idx - 1];
    if (prev) guideGoTo(prev.key, -1);
  }

  function sectionCls(key) {
    return '';
  }

  /* ── Delivery company logic ──────────────────────────── */

  function getActiveCompanyTag() {
    return (order?.tags || []).find(t => COMPANY_NAMES_LOWER.includes(t.toLowerCase()));
  }

  function handleDeliveryClick(companyName) {
    if (!order) return;
    const existing = getActiveCompanyTag();
    if (existing && existing.toLowerCase() === companyName.toLowerCase()) return;
    if (existing) {
      setCompanyConfirm({ from: existing, to: companyName });
    } else {
      doAddCompanyTag(companyName);
    }
  }

  async function doAddCompanyTag(companyName) {
    try {
      await API.addTag(order.id, companyName, store);
      setOrder(prev => prev ? ({ ...prev, tags: Array.from(new Set([...(prev.tags || []), companyName])) }) : prev);
      setMessage(`Added ${companyName}`);
      setTimeout(() => setMessage(null), 1400);
    } catch (e) {
      setError(e?.message || "Failed to add tag");
    }
  }

  async function handleConfirmSwitch() {
    if (!companyConfirm || !order) return;
    try {
      await API.removeTag(order.id, companyConfirm.from, store);
      await API.addTag(order.id, companyConfirm.to, store);
      setOrder(prev => {
        if (!prev) return prev;
        const tags = (prev.tags || []).filter(t => t.toLowerCase() !== companyConfirm.from.toLowerCase());
        return { ...prev, tags: Array.from(new Set([...tags, companyConfirm.to])) };
      });
      setMessage(`Switched from ${companyConfirm.from} to ${companyConfirm.to}`);
      setTimeout(() => setMessage(null), 1400);
    } catch (e) {
      setError(e?.message || "Failed to switch delivery company");
    } finally {
      setCompanyConfirm(null);
    }
  }

  /* ── Render ──────────────────────────────────────────── */

  const activeCompany = order ? getActiveCompanyTag() : null;
  const currentGuideStep = guideSteps[guideStepIndex] || null;
  const queueStatusClass = (statusKey) => {
    if (statusKey === "print_queued") return "bg-blue-100 text-blue-800 border border-blue-200";
    if (statusKey === "ready_to_print") return "bg-indigo-100 text-indigo-800 border border-indigo-200";
    if (statusKey === "waiting_partner") return "bg-amber-100 text-amber-800 border border-amber-200";
    if (statusKey === "information_error") return "bg-red-100 text-red-800 border border-red-200";
    if (statusKey === "fulfilling") return "bg-blue-100 text-blue-800 border border-blue-200";
    return "bg-gray-100 text-gray-700 border border-gray-200";
  };
  const queueStepIndex = (item) => {
    if (item?.jobId || item?.phase === "done") return 3;
    if (item?.statusKey === "ready_to_print" || item?.phase === "ready_print") return 2;
    if (item?.statusKey === "waiting_partner" || item?.phase === "company_select") return 1;
    return 0;
  };

  const wrongItemKey = order?.id ? JSON.stringify([store, order.id]) : null;
  const wrongItemBusy = wrongItemRequests.has(wrongItemKey);
  const wrongItemPending = Boolean(order?.wrong_item_id);
  const canReportWrongItem = order && !isOrderCancelled
    && String(order.fulfillment_status || "").toUpperCase() !== "FULFILLED";

  async function reportWrongItem() {
    if (!canReportWrongItem || wrongItemPending || fulfillBusy || !wrongItemKey || wrongItemSubmitting.current.has(wrongItemKey)) return;
    const target = order;
    const searchToken = searchTokenRef.current;
    wrongItemSubmitting.current.add(wrongItemKey);
    setWrongItemRequests(new Set(wrongItemSubmitting.current));
    setWrongItemError(null);
    try {
      const result = await API.reportWrongItem(target, store);
      if (searchTokenRef.current !== searchToken) return;
      setOrder(current => current?.id === target.id ? {
        ...current,
        wrong_item_id: result.wrong_item_id,
        wrong_item_unassigned: result.collector_attributed === false,
      } : current);
    } catch (err) {
      if (searchTokenRef.current === searchToken) setWrongItemError(err.message);
    } finally {
      wrongItemSubmitting.current.delete(wrongItemKey);
      setWrongItemRequests(new Set(wrongItemSubmitting.current));
    }
  }

  const isPrimaryIrrakids = String(store || "").trim().toLowerCase() === "irrakids";
  const isExchangeTaggedOrder = useMemo(
    () => !!order && !isOrderCancelled && hasExchangeTag(order),
    [order, isOrderCancelled],
  );
  const activeExchangePayload = useMemo(
    () => (isExchangeTaggedOrder
      ? buildExchangeOrderPayload(exchangeOrderEntry, {
          enabled: exchangeLinkChecked,
          returnedItems: exchangeReturnedItems,
        })
      : null),
    [isExchangeTaggedOrder, exchangeOrderEntry, exchangeLinkChecked, exchangeReturnedItems],
  );

  useEffect(() => {
    setExchangeManualStore(String(store || "irrakids").trim().toLowerCase() || "irrakids");
  }, [store]);

  const exchangeCustomerPhone = useMemo(() => {
    if (!order) return "";
    return String(
      overrideInfo?.shippingAddress?.phone ||
      order.shipping_phone ||
      overrideInfo?.phone ||
      overrideInfo?.customer?.phone ||
      order.billing_phone ||
      ""
    ).trim();
  }, [order, overrideInfo]);

  useEffect(() => {
    if (!isExchangeTaggedOrder || !order?.id) {
      setCustomerRecentOrders([]);
      setCustomerRecentLoading(false);
      setCustomerRecentError("");
      return;
    }
    const customerName = String(
      overrideInfo?.shippingAddress?.name ||
      overrideInfo?.customer?.displayName ||
      order.customer ||
      ""
    ).trim();
    if (!exchangeCustomerPhone && customerName.length < 3) {
      setCustomerRecentOrders([]);
      setCustomerRecentLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    setCustomerRecentLoading(true);
    setCustomerRecentError("");
    API.fetchCustomerRecentOrders({
      phone: exchangeCustomerPhone,
      customerName,
      excludeOrderNumber: order.number,
      excludeStore: store,
      excludeOrderGid: order.id,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (cancelled) return;
        const filtered = filterCustomerRecentOrders(res?.orders || [], {
          currentStore: store,
          currentOrderNumber: order.number,
          currentOrderGid: order.id,
        });
        setCustomerRecentOrders(filtered);
      })
      .catch((e) => {
        if (cancelled || e?.name === "AbortError") return;
        setCustomerRecentError(e?.message || "Could not load customer previous orders.");
      })
      .finally(() => {
        if (!cancelled) setCustomerRecentLoading(false);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [isExchangeTaggedOrder, order?.id, order?.number, order?.customer, store, exchangeCustomerPhone, overrideInfo?.shippingAddress?.name, overrideInfo?.customer?.displayName]);

  async function loadExchangeOrder(rawNumber, targetStore) {
    const num = normalizeOrderNum(rawNumber);
    const chosenStore = String(targetStore || exchangeManualStore || store || "irrakids").trim().toLowerCase() || "irrakids";
    if (!num || !order) return;
    if (
      num === normalizeOrderNum(order.number) &&
      chosenStore === String(store || "").trim().toLowerCase()
    ) {
      setExchangeOrderError("Cannot select the current exchange order itself. Pick the customer's older order.");
      return;
    }
    setExchangeOrderLoading(true);
    setExchangeOrderError("");
    try {
      const found = await API.searchOneByNumber(num, chosenStore);
      if (!found) {
        setExchangeOrderError(`${titleStore(chosenStore)} order #${num} not found.`);
        return;
      }
      if (found.id === order.id) {
        setExchangeOrderError("Cannot select the current exchange order itself.");
        return;
      }
      let exOverride = null;
      let enriched = found;
      const [ovRes, poRes] = await Promise.allSettled([
        authFetch(`/api/overrides?orders=${encodeURIComponent(normalizeOrderNum(found.number))}&store=${encodeURIComponent(chosenStore)}`, { headers: authHeaders() })
          .then((r) => r.ok ? r.json() : null),
        API.fetchPurchaseOrderBadges(found.variants, chosenStore),
      ]);
      if (ovRes.status === "fulfilled" && ovRes.value) {
        exOverride = (ovRes.value.overrides || {})[normalizeOrderNum(found.number)] || null;
      }
      if (poRes.status === "fulfilled" && poRes.value) {
        enriched = applyPurchaseOrderBadges(found, poRes.value.badges, poRes.value.stock);
      }
      const warnings = detectCombinedOrderWarnings(order, enriched);
      setExchangeOrderEntry({
        store: chosenStore,
        order: enriched,
        overrideInfo: exOverride,
        warnings,
      });
      setExchangeLinkChecked(true);
      setExchangeReturnedItems("");
      setExchangeManualQuery("");
      try {
        requestAnimationFrame(() => {
          exchangeOrderAnchorRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        });
      } catch {}
    } catch (e) {
      setExchangeOrderError(e?.message || "Failed to load the original order.");
    } finally {
      setExchangeOrderLoading(false);
    }
  }

  function clearExchangeOrder() {
    setExchangeOrderEntry(null);
    setExchangeOrderError("");
    setExchangeReturnedItems("");
  }

  async function handleExchangeAppendNote(targetOrderId, append, targetStore) {
    try {
      await API.appendNote(targetOrderId, append, targetStore);
      setExchangeOrderEntry((prev) => {
        if (!prev || prev.order?.id !== targetOrderId) return prev;
        const prevNote = String(prev.order?.note || "").trim();
        return { ...prev, order: { ...prev.order, note: prevNote ? `${prevNote}\n${append}` : append } };
      });
      setMessage("Original order note updated");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to update original order note");
    }
  }

  async function handleExchangeAddTag(targetOrderId, tag, targetStore) {
    try {
      await API.addTag(targetOrderId, tag, targetStore);
      setExchangeOrderEntry((prev) => {
        if (!prev || prev.order?.id !== targetOrderId) return prev;
        return { ...prev, order: { ...prev.order, tags: Array.from(new Set([...(prev.order?.tags || []), tag])) } };
      });
      setMessage("Original order tag added");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to add tag");
    }
  }

  async function handleExchangeRemoveTag(targetOrderId, tag, targetStore) {
    try {
      await API.removeTag(targetOrderId, tag, targetStore);
      setExchangeOrderEntry((prev) => {
        if (!prev || prev.order?.id !== targetOrderId) return prev;
        return { ...prev, order: { ...prev.order, tags: (prev.order?.tags || []).filter((t) => t !== tag) } };
      });
      setMessage("Original order tag removed");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to remove tag");
    }
  }

  function formatShortOrderDate(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    } catch {
      return String(iso).slice(0, 10);
    }
  }

  function renderExchangePickerSection({ compact = false } = {}) {
    if (!isExchangeTaggedOrder) return null;
    const loadedNum = normalizeOrderNum(exchangeOrderEntry?.order?.number);
    const loadedStore = String(exchangeOrderEntry?.store || "").toLowerCase();
    return (
      <div className={`${compact ? "" : "px-4 py-3 border-t border-gray-100"}`}>
        <div className="rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 rounded-md bg-amber-600 text-white text-[11px] font-extrabold uppercase tracking-wider">
                  ⇄ Exchange (ch)
                </span>
                <span className="text-sm font-bold text-gray-900">
                  Verify &amp; link the original exchanged order
                </span>
              </div>
              <div className="text-xs text-amber-950/80 mt-0.5">
                Pick one of the customer&apos;s previous orders from Irrakids or Irranova below, or enter the order number manually to verify it under this order.
              </div>
            </div>
            {loadedNum && (
              <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold border ${
                exchangeLinkChecked
                  ? "bg-emerald-100 text-emerald-900 border-emerald-300"
                  : "bg-white text-amber-900 border-amber-300"
              }`}>
                {exchangeLinkChecked ? `✓ Linked: #${loadedNum} (${titleStore(loadedStore)})` : `Viewing #${loadedNum}`}
              </span>
            )}
          </div>

          {/* Customer's previous orders from BOTH stores */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-bold uppercase tracking-wide text-amber-900">
              Customer&apos;s previous orders (Irrakids &amp; Irranova)
            </div>
            {customerRecentLoading ? (
              <div className="rounded-lg border border-amber-200 bg-white/80 px-3 py-2 text-xs text-gray-600">
                Loading customer&apos;s previous orders from both stores…
              </div>
            ) : customerRecentError ? (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {customerRecentError}
              </div>
            ) : customerRecentOrders.length === 0 ? (
              <div className="rounded-lg border border-amber-200 bg-white/80 px-3 py-2 text-xs text-gray-600">
                No previous orders found automatically for this customer. Enter the old order number manually below.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                {customerRecentOrders.map((prevOrd) => {
                  const pNum = normalizeOrderNum(prevOrd.number);
                  const pStore = String(prevOrd.store || "irrakids").toLowerCase();
                  const isLoaded = loadedNum === pNum && loadedStore === pStore;
                  const isIrranova = pStore === "irranova";
                  return (
                    <button
                      key={`${pStore}-${prevOrd.id || pNum}`}
                      type="button"
                      disabled={exchangeOrderLoading}
                      onClick={() => loadExchangeOrder(pNum, pStore)}
                      className={`w-full text-left rounded-xl border px-3 py-2 transition flex flex-wrap items-center justify-between gap-2 ${
                        isLoaded
                          ? "border-amber-500 bg-amber-100/90 ring-2 ring-amber-300"
                          : "border-amber-200 bg-white hover:bg-amber-50"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-extrabold text-gray-900">#{pNum}</span>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase border ${
                            isIrranova
                              ? "bg-purple-100 text-purple-800 border-purple-200"
                              : "bg-blue-100 text-blue-800 border-blue-200"
                          }`}>
                            {titleStore(pStore)}
                          </span>
                          <span className="text-xs font-semibold text-gray-600">
                            {formatShortOrderDate(prevOrd.created_at)}
                          </span>
                          <span className="text-xs font-bold text-gray-800">
                            {formatMoney(prevOrd.total_price)}{prevOrd.currency_code ? ` ${prevOrd.currency_code}` : " DH"}
                          </span>
                          {prevOrd.cancelled_at ? (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-800">Cancelled</span>
                          ) : prevOrd.fulfillment_status ? (
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              String(prevOrd.fulfillment_status).toUpperCase() === "FULFILLED"
                                ? "bg-green-100 text-green-800"
                                : "bg-yellow-100 text-yellow-800"
                            }`}>
                              {String(prevOrd.fulfillment_status).replace(/_/g, " ")}
                            </span>
                          ) : null}
                        </div>
                        {prevOrd.item_summary && (
                          <div className="text-[11px] text-gray-600 truncate mt-0.5">{prevOrd.item_summary}</div>
                        )}
                      </div>
                      <span className={`px-2.5 py-1 rounded-lg text-xs font-bold shrink-0 ${
                        isLoaded
                          ? "bg-amber-600 text-white"
                          : "bg-amber-100 text-amber-900 border border-amber-300"
                      }`}>
                        {isLoaded ? "Viewing below" : "Verify"}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Manual order number entry */}
          <div className="border-t border-amber-200 pt-2.5 space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wide text-amber-900">
              Or enter the exchanged order number manually
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={exchangeManualStore}
                onChange={(e) => setExchangeManualStore(e.target.value)}
                className="text-xs font-bold border border-amber-300 bg-white rounded-lg px-2.5 py-1.5 text-gray-800"
              >
                <option value="irrakids">Irrakids</option>
                <option value="irranova">Irranova</option>
              </select>
              <span className="text-xs font-bold text-amber-800">#</span>
              <input
                value={exchangeManualQuery}
                onChange={(e) => setExchangeManualQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    loadExchangeOrder(exchangeManualQuery, exchangeManualStore);
                  }
                }}
                placeholder="Enter old order # (e.g. 182900)"
                className="flex-1 min-w-[160px] text-sm border border-amber-300 bg-white rounded-lg px-3 py-1.5 outline-none focus:ring-2 focus:ring-amber-300"
              />
              <button
                type="button"
                onClick={() => loadExchangeOrder(exchangeManualQuery, exchangeManualStore)}
                disabled={exchangeOrderLoading || !exchangeManualQuery.trim()}
                className="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-bold hover:bg-amber-700 disabled:opacity-50"
              >
                {exchangeOrderLoading ? "Loading…" : "Load order"}
              </button>
            </div>
            {exchangeOrderError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-xs text-red-700">
                {exchangeOrderError}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }
  const activeLinkedEntries = useMemo(
    () => (isPrimaryIrrakids && hasOtherStoreItems ? linkedStoreEntries : []),
    [isPrimaryIrrakids, hasOtherStoreItems, linkedStoreEntries],
  );
  const combinedCashSuggested = useMemo(() => {
    if (!order || activeLinkedEntries.length === 0) return toAmountNumber(order?.total_price);
    return calculateCombinedCashAmount(order, activeLinkedEntries);
  }, [order, activeLinkedEntries]);

  useEffect(() => {
    if (!order || activeLinkedEntries.length === 0) {
      combinedCashTouchedRef.current = false;
      setCombinedCashDraft("");
      return;
    }
    if (!combinedCashTouchedRef.current && combinedCashSuggested !== null) {
      setCombinedCashDraft(formatMoney(combinedCashSuggested));
    }
  }, [order, activeLinkedEntries, combinedCashSuggested]);

  const effectiveCombinedCash = useMemo(() => {
    const draft = toAmountNumber(combinedCashDraft);
    if (draft !== null && draft >= 0) return draft;
    return combinedCashSuggested;
  }, [combinedCashDraft, combinedCashSuggested]);

  async function addLinkedIrranovaOrder() {
    const num = normalizeOrderNum(linkedStoreQuery);
    if (!num || !order) return;
    if (linkedStoreEntries.some((entry) => normalizeOrderNum(entry.order?.number) === num)) {
      setLinkedStoreError(`Irranova #${num} is already added.`);
      return;
    }
    setLinkedStoreLoading(true);
    setLinkedStoreError("");
    try {
      const found = await API.searchOneByNumber(num, "irranova");
      if (!found) {
        setLinkedStoreError(`Irranova order #${num} not found.`);
        return;
      }
      let linkedFo = createEmptyFoData();
      let linkedOverride = null;
      let enrichedOrder = found;
      const [foRes, ovRes, poRes] = await Promise.allSettled([
        API.getFulfillmentOrders(found.id, "irranova"),
        authFetch(`/api/overrides?orders=${encodeURIComponent(normalizeOrderNum(found.number))}&store=irranova`, { headers: authHeaders() })
          .then((r) => r.ok ? r.json() : null),
        API.fetchPurchaseOrderBadges(found.variants, "irranova"),
      ]);
      if (foRes.status === "fulfilled" && foRes.value) {
        const fo = foRes.value;
        const byVar = {};
        const sel = new Set();
        (fo.fulfillmentOrders || []).forEach((g) => {
          (g.lineItems || []).forEach((li) => {
            const vid = (li.variantId || "").trim();
            if (vid) {
              byVar[vid] = byVar[vid] || [];
              byVar[vid].push({
                foId: g.id,
                id: li.id,
                remainingQuantity: li.remainingQuantity,
                sku: li.sku,
                title: li.title,
              });
              if (li.remainingQuantity > 0) sel.add(li.id);
            }
          });
        });
        linkedFo = { orders: fo.fulfillmentOrders || [], mapByVariant: byVar, selectedLineItemIds: sel };
      }
      if (ovRes.status === "fulfilled" && ovRes.value) {
        linkedOverride = (ovRes.value.overrides || {})[normalizeOrderNum(found.number)] || null;
      }
      if (poRes.status === "fulfilled" && poRes.value) {
        enrichedOrder = applyPurchaseOrderBadges(found, poRes.value.badges, poRes.value.stock);
      }
      const warnings = detectCombinedOrderWarnings(order, enrichedOrder);
      combinedCashTouchedRef.current = false;
      setLinkedStoreEntries((prev) => [
        ...prev,
        { store: "irranova", order: enrichedOrder, foData: linkedFo, overrideInfo: linkedOverride, warnings },
      ]);
      setLinkedStoreQuery("");
      try {
        requestAnimationFrame(() => {
          linkedOrderAnchorRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        });
      } catch {}
    } catch (e) {
      setLinkedStoreError(e?.message || "Failed to look up Irranova order.");
    } finally {
      setLinkedStoreLoading(false);
    }
  }

  function removeLinkedIrranovaOrder(orderId) {
    combinedCashTouchedRef.current = false;
    setLinkedStoreEntries((prev) => prev.filter((entry) => entry.order?.id !== orderId));
  }

  function toggleLinkedLineItem(linkedOrderId, lineItemId, checked) {
    setLinkedStoreEntries((prev) => prev.map((entry) => {
      if (entry.order?.id !== linkedOrderId) return entry;
      const nextSel = new Set(entry.foData?.selectedLineItemIds || []);
      if (checked) nextSel.add(lineItemId);
      else nextSel.delete(lineItemId);
      return { ...entry, foData: { ...entry.foData, selectedLineItemIds: nextSel } };
    }));
  }

  async function handleLinkedAppendNote(linkedOrderId, append, linkedStore) {
    try {
      await API.appendNote(linkedOrderId, append, linkedStore);
      setLinkedStoreEntries((prev) => prev.map((entry) => {
        if (entry.order?.id !== linkedOrderId) return entry;
        const prevNote = String(entry.order?.note || "").trim();
        return {
          ...entry,
          order: { ...entry.order, note: prevNote ? `${prevNote}\n${append}` : append },
        };
      }));
      setMessage("Irranova note updated");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to update Irranova note");
    }
  }

  async function handleLinkedAddTag(linkedOrderId, tag, linkedStore) {
    try {
      await API.addTag(linkedOrderId, tag, linkedStore);
      setLinkedStoreEntries((prev) => prev.map((entry) => {
        if (entry.order?.id !== linkedOrderId) return entry;
        return {
          ...entry,
          order: { ...entry.order, tags: Array.from(new Set([...(entry.order?.tags || []), tag])) },
        };
      }));
      setMessage("Irranova tag added");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to add Irranova tag");
    }
  }

  async function handleLinkedRemoveTag(linkedOrderId, tag, linkedStore) {
    try {
      await API.removeTag(linkedOrderId, tag, linkedStore);
      setLinkedStoreEntries((prev) => prev.map((entry) => {
        if (entry.order?.id !== linkedOrderId) return entry;
        return {
          ...entry,
          order: { ...entry.order, tags: (entry.order?.tags || []).filter((t) => t !== tag) },
        };
      }));
      setMessage("Irranova tag removed");
      try { setTimeout(() => setMessage(null), 1400); } catch {}
    } catch (e) {
      setError(e?.message || "Failed to remove Irranova tag");
    }
  }

  function renderCrossStoreSection({ compact = false } = {}) {
    if (!order || isOrderCancelled) return null;
    if (!isPrimaryIrrakids) {
      if (String(store || "").trim().toLowerCase() !== "irranova") return null;
      return (
        <div className={`${compact ? "" : "px-4 py-3 border-t border-gray-100"}`}>
          <div className="rounded-xl border border-purple-200 bg-purple-50/70 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-purple-900">
            <span>
              Shipping this Irranova item together with an <strong>Irrakids</strong> order? Open the Irrakids order first and check <em>“Also has item(s) from Irranova”</em> so both count as 1 Irrakids parcel.
            </span>
            <button
              type="button"
              onClick={() => handleStoreChange("irrakids")}
              className="rounded-lg bg-purple-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-purple-700"
            >
              Switch to Irrakids
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className={`${compact ? "" : "px-4 py-3 border-t border-gray-100"}`}>
        <div className={`rounded-xl border-2 p-3 transition-all ${hasOtherStoreItems ? "border-purple-300 bg-purple-50/60" : "border-gray-200 bg-gray-50/70"}`}>
          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={hasOtherStoreItems}
              onChange={(e) => {
                setHasOtherStoreItems(e.target.checked);
                setLinkedStoreError("");
              }}
              className="mt-0.5 h-4 w-4 rounded accent-purple-600"
            />
            <div className="min-w-0">
              <div className="text-sm font-bold text-gray-900">
                Order also has item(s) from Irranova
              </div>
              <div className="text-xs text-gray-600">
                Add the Irranova order below to verify its items in full, then review the combined parcel and COD price at the end.
              </div>
            </div>
          </label>

          {hasOtherStoreItems && (
            <div className="mt-3 space-y-2 border-t border-purple-200 pt-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-purple-700">#</span>
                <input
                  value={linkedStoreQuery}
                  onChange={(e) => setLinkedStoreQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addLinkedIrranovaOrder();
                    }
                  }}
                  placeholder="Enter Irranova order # (e.g. 20002)"
                  className="flex-1 text-sm border border-purple-300 bg-white rounded-lg px-3 py-1.5 outline-none focus:ring-2 focus:ring-purple-300"
                />
                <button
                  type="button"
                  onClick={addLinkedIrranovaOrder}
                  disabled={linkedStoreLoading || !linkedStoreQuery.trim()}
                  className="px-3 py-1.5 rounded-lg bg-purple-600 text-white text-xs font-bold hover:bg-purple-700 disabled:opacity-50"
                >
                  {linkedStoreLoading ? "Searching…" : "Add Irranova"}
                </button>
              </div>
              {linkedStoreError && (
                <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-xs text-red-700">
                  {linkedStoreError}
                </div>
              )}
              {linkedStoreEntries.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-purple-900">
                  <span className="font-semibold">Added below for verification:</span>
                  {linkedStoreEntries.map((entry) => (
                    <span key={entry.order.id} className="inline-flex items-center gap-1 rounded-full bg-white border border-purple-300 px-2 py-0.5 font-bold text-purple-900">
                      Irranova #{normalizeOrderNum(entry.order?.number)}
                      <button
                        type="button"
                        onClick={() => removeLinkedIrranovaOrder(entry.order.id)}
                        className="text-red-500 hover:text-red-700"
                        title="Remove linked order"
                      >×</button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  function renderCombinedParcelSummaryCard({ compact = false } = {}) {
    if (!order || isOrderCancelled || activeLinkedEntries.length === 0) return null;
    const primaryNum = normalizeOrderNum(order.number);
    const linkedOrdersList = activeLinkedEntries.map((e) => e.order);
    const linkedTotalSum = activeLinkedEntries.reduce((sum, e) => sum + (toAmountNumber(e.order?.total_price) || 0), 0);
    const suggestedFormatted = formatMoney(combinedCashSuggested);
    const draftNum = toAmountNumber(combinedCashDraft);
    const isModifiedFromSum = combinedCashSuggested !== null && draftNum !== null && formatMoney(draftNum) !== suggestedFormatted;

    return (
      <div className={`${compact ? "" : "mt-4"} rounded-2xl border-2 border-indigo-300 bg-gradient-to-br from-indigo-50 via-white to-purple-50 overflow-hidden shadow-sm`}>
        <div className="px-4 py-3 bg-gradient-to-r from-indigo-700 to-purple-700 text-white flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-100">
              Combined Parcel &amp; Price Change
            </div>
            <div className="text-base font-extrabold">
              {formatCombinedDisplayName(order.number, linkedOrdersList)}
            </div>
          </div>
          <span className="rounded-full bg-white/20 border border-white/30 px-2.5 py-0.5 text-xs font-bold">
            1 Irrakids order
          </span>
        </div>

        <div className="p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
            <div className="px-3 py-2 rounded-xl bg-white border border-blue-200">
              <div className="text-[11px] text-gray-500">Irrakids #{primaryNum}</div>
              <div className="text-base font-extrabold text-blue-900">
                {formatMoney(order.total_price)}{currencyCode ? ` ${currencyCode}` : " DH"}
              </div>
            </div>
            <div className="px-3 py-2 rounded-xl bg-white border border-purple-200">
              <div className="text-[11px] text-gray-500">
                Irranova {activeLinkedEntries.map((e) => `#${normalizeOrderNum(e.order?.number)}`).join(" + ")}
              </div>
              <div className="text-base font-extrabold text-purple-900">
                {formatMoney(linkedTotalSum)}{currencyCode ? ` ${currencyCode}` : " DH"}
              </div>
            </div>
            <div className="px-3 py-2 rounded-xl bg-white border border-indigo-200">
              <div className="text-[11px] text-gray-500">Combined sum</div>
              <div className="text-base font-extrabold text-indigo-900">
                {suggestedFormatted}{currencyCode ? ` ${currencyCode}` : " DH"}
              </div>
            </div>
          </div>

          <div className="rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-bold uppercase tracking-wide text-amber-950">
                Final Combined COD Price (to send to Delivery)
              </label>
              {isModifiedFromSum && (
                <button
                  type="button"
                  onClick={() => {
                    combinedCashTouchedRef.current = false;
                    setCombinedCashDraft(suggestedFormatted);
                  }}
                  className="text-[11px] font-bold text-indigo-700 hover:underline"
                >
                  Reset to {suggestedFormatted}
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                step="0.01"
                min="0"
                value={combinedCashDraft}
                onChange={(e) => {
                  combinedCashTouchedRef.current = true;
                  setCombinedCashDraft(e.target.value);
                }}
                className="w-40 text-lg font-extrabold text-indigo-950 border-2 border-amber-400 rounded-xl px-3 py-1.5 bg-white shadow-sm"
              />
              <span className="text-sm font-bold text-gray-700">{currencyCode || "DH"}</span>
            </div>
            <div className="text-xs text-amber-900">
              Adjust the combined COD price here if needed (for example, removing a duplicate shipping fee). Before sending to the delivery company/partner, you will confirm this final price in the Price Correction step.
            </div>
          </div>
        </div>
      </div>
    );
  }

  function renderWrongItemAction() {
    if (wrongItemPending) {
      return (
        <span role="status" className="rounded-xl border border-amber-300 bg-amber-100 px-3 py-2 text-xs font-semibold text-amber-950">
          {order.wrong_item_unassigned ? "Wrong item reported · Unassigned" : "Wrong item reported"}
        </span>
      );
    }
    if (!canReportWrongItem) return null;
    return (
      <div className="flex flex-col items-start gap-1">
        <button type="button" onClick={reportWrongItem} disabled={wrongItemBusy || fulfillBusy}
          className="min-h-10 rounded-xl border border-amber-300 bg-amber-100 px-3 py-2 text-sm font-semibold text-amber-950 hover:bg-amber-200 disabled:opacity-60">
          {wrongItemBusy ? "Reporting…" : "Wrong item"}
        </button>
        {wrongItemError && <span role="alert" className="rounded bg-red-50 px-2 py-1 text-xs text-red-800">{wrongItemError}</span>}
      </div>
    );
  }

  function renderGuideFrame({ title, subtitle, children }) {
    return (
      <div className="guide-gallery-card w-full overflow-hidden rounded-[28px] border border-white/80 bg-white/95 shadow-2xl">
        <div className="border-b border-slate-200 bg-gradient-to-r from-slate-900 via-slate-800 to-blue-900 px-5 py-4 text-white">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-blue-100">Order walkthrough</div>
              <div className="mt-1 text-xl font-bold">{title}</div>
              {subtitle ? <div className="mt-1 text-sm text-blue-100/90">{subtitle}</div> : null}
            </div>
            <div className="rounded-2xl border border-white/15 bg-white/10 px-3 py-2 text-right">
              <div className="text-[10px] uppercase tracking-[0.22em] text-blue-100/70">Order</div>
              <div className="text-sm font-bold">#{order?.number || "—"}</div>
            </div>
          </div>
        </div>
        <div className="max-h-[calc(100vh-15rem)] overflow-y-auto px-5 py-5">
          {children}
        </div>
      </div>
    );
  }

  function renderGuideSlide(key) {
    if (!order) return null;

    if (key === "sales-channel") {
      return renderGuideFrame({
        title: "Sales Channel",
        subtitle: "The order source, timestamps, and customer summary.",
        children: (
          <div className="space-y-4">
            {order.cancelled_at && (
              <div className="rounded-xl border-2 border-red-400 bg-red-50 px-4 py-2.5 flex items-center gap-2 mb-1">
                <span className="text-red-600 text-lg font-bold">⊘</span>
                <div>
                  <span className="text-sm font-bold text-red-800 uppercase tracking-wide">Cancelled</span>
                  <span className="text-xs text-red-600 ml-2">
                    {(() => { try { return new Date(order.cancelled_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); } catch { return ''; } })()}
                  </span>
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-2xl font-bold text-gray-900">#{order.number}</span>
              {order.cancelled_at && (
                <span className="px-2.5 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border bg-red-600 text-white border-red-700">
                  Cancelled
                </span>
              )}
              <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
                (order.financial_status === 'VOIDED' || order.financial_status === 'voided') ? 'bg-red-100 text-red-800 border-red-300' :
                (order.financial_status === 'PAID' || order.financial_status === 'paid') ? 'bg-gray-100 text-gray-700 border-gray-200' :
                (order.financial_status === 'PENDING' || order.financial_status === 'pending') ? 'bg-orange-100 text-orange-800 border-orange-200' :
                (order.financial_status === 'REFUNDED' || order.financial_status === 'refunded') ? 'bg-red-50 text-red-700 border-red-200' :
                (order.financial_status === 'PARTIALLY_REFUNDED' || order.financial_status === 'partially_refunded') ? 'bg-orange-50 text-orange-700 border-orange-200' :
                'bg-gray-100 text-gray-700 border-gray-200'
              }`}>
                {order.financial_status ? order.financial_status.replace(/_/g, ' ') : 'Payment pending'}
              </span>
              <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
                order.cancelled_at ? 'bg-red-100 text-red-800 border-red-200' :
                (order.fulfillment_status === 'FULFILLED' || order.fulfillment_status === 'fulfilled') ? 'bg-green-100 text-green-800 border-green-200' :
                (order.fulfillment_status === 'PARTIALLY_FULFILLED' || order.fulfillment_status === 'partial') ? 'bg-yellow-100 text-yellow-800 border-yellow-200' :
                'bg-yellow-100 text-yellow-800 border-yellow-200'
              }`}>
                {order.fulfillment_status ? order.fulfillment_status.replace(/_/g, ' ') : 'Unfulfilled'}
              </span>
            </div>
            <div className="rounded-2xl border border-blue-100 bg-blue-50 px-4 py-3 text-sm text-gray-700">
              <div>
                {(() => {
                  try {
                    if (!order.created_at) return "—";
                    const d = new Date(order.created_at);
                    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: true });
                  } catch { return order.created_at || "—"; }
                })()}
              </div>
              <div className="mt-2 text-base">
                from <span className="rounded-lg bg-yellow-100 px-2 py-1 font-bold text-gray-900">{formatSalesChannelLabel(order.sales_channel)}</span>
              </div>
            </div>
            <div className="rounded-2xl border border-gray-200 bg-gray-50 px-4 py-4">
              <div className="text-sm font-semibold text-gray-900">{order.customer || "Unknown customer"}</div>
              {order.shipping_city ? <div className="mt-1 text-sm text-gray-500">{order.shipping_city}</div> : null}
            </div>
          </div>
        ),
      });
    }

    if (key === "comments") {
      return renderGuideFrame({
        title: "Comments",
        subtitle: "Review and add internal notes for the order.",
        children: (
          <div className="space-y-3">
            <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 text-sm min-h-[140px]">
              {!commentLines.length ? (
                <span className="text-gray-500">No comments</span>
              ) : (
                <ul className="list-disc pl-5 space-y-2">
                  {commentLines.map((l, i) => (<li key={i}>{l}</li>))}
                </ul>
              )}
            </div>
            <div className="flex items-center gap-2">
              <input
                value={noteAppend}
                onChange={(e)=>setNoteAppend(e.target.value)}
                placeholder="Write a comment"
                className="flex-1 text-sm border border-gray-300 rounded-xl px-3 py-2.5"
              />
              <button
                onClick={handleAppendNote}
                className="px-4 py-2.5 rounded-xl bg-gray-900 text-white text-sm font-semibold active:scale-[.98]"
              >Post</button>
            </div>
          </div>
        ),
      });
    }

    if (key === "shipping") {
      return renderGuideFrame({
        title: "Shipping Address",
        subtitle: "Billing and shipping details side by side.",
        children: (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
            <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4">
              <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-2">Billing address</div>
              <div className="font-medium">
                {order?.billing_name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer"}
              </div>
              <div className="text-gray-700">
                {order?.billing_address1 || "—"}{order?.billing_address2 ? `, ${order.billing_address2}` : ""}
              </div>
              <div className="text-gray-700">
                {[order?.billing_city, order?.billing_zip].filter(Boolean).join(" ") || "—"}
              </div>
              {(order?.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
                <div className="text-gray-700 mt-2">
                  {order?.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
                </div>
              )}
            </div>
            <div className="rounded-2xl border border-green-300 bg-green-50 p-4">
              <div className="text-[11px] uppercase tracking-wide text-green-700 mb-2 font-semibold">Shipping address</div>
              <div className="font-semibold text-green-900">
                {(overrideInfo?.shippingAddress?.name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer")}
              </div>
              <div className="text-green-800">
                {overrideInfo?.shippingAddress?.address1 || order?.shipping_address1 || "—"}{(overrideInfo?.shippingAddress?.address2 || order?.shipping_address2) ? `, ${overrideInfo?.shippingAddress?.address2 || order?.shipping_address2}` : ""}
              </div>
              <div className="text-green-800">
                {[overrideInfo?.shippingAddress?.city || order.shipping_city, overrideInfo?.shippingAddress?.zip || order?.shipping_zip].filter(Boolean).join(" ")}
              </div>
              {(overrideInfo?.shippingAddress?.phone || order?.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
                <div className="text-green-800 mt-2">
                  {overrideInfo?.shippingAddress?.phone || order?.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
                </div>
              )}
            </div>
          </div>
        ),
      });
    }

    if (key.startsWith("item-")) {
      const idx = Number(key.split("-")[1]);
      const item = unfulfilledItems[idx];
      if (!item) return null;
      const isFirstVariantUnit = unfulfilledItems.findIndex((unit) => unit.id === item.id) === idx;
      const list = isFirstVariantUnit ? foData.mapByVariant[item.id] || [] : [];
      const isItemActive = guideActive && activeGuideSection === key;

      return renderGuideFrame({
        title: `Item ${idx + 1}`,
        subtitle: "Each card represents one item. Verify the image, price, and options.",
        children: (
          <div className="rounded-[24px] overflow-hidden border border-gray-200 shadow-sm">
            <div className="relative">
            {item.image ? (
              <img src={item.image} alt="" className="w-full max-h-[46vh] object-contain bg-white" />
            ) : (
              <div className="w-full h-72 bg-gray-100 border-b border-gray-200" />
            )}
            <VariantStockRow variant={item} className="absolute left-2 top-2 max-w-[calc(100%-1rem)]" />
            </div>
            <div className="px-4 pt-4 flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center px-3 py-1 rounded-xl bg-amber-100 text-amber-900 border border-amber-200 text-sm font-bold transition-all duration-300 ${isItemActive && badgeSubStep >= 1 ? 'guide-badge-glow' : ''}`}>
                Price: {(() => {
                  try {
                    if (item.unit_price == null) return "—";
                    return `${Number(item.unit_price).toFixed(2)}${item.currency_code ? ` ${item.currency_code}` : ""}`;
                  } catch { return "—"; }
                })()}
              </span>
              <span className={`inline-flex items-center px-3 py-1 rounded-xl bg-purple-100 text-purple-800 border border-purple-200 text-sm font-bold transition-all duration-300 ${isItemActive && badgeSubStep >= 1 ? 'guide-badge-glow guide-badge-delay-1' : ''}`}>
                Item {item.unitIndex + 1} of {item.unitCount}
              </span>
            </div>
            <div className="p-4">
              <div className="text-base font-medium">{item.title || item.sku || "Item"}</div>
              <div className="mt-3 flex flex-wrap gap-2">
                <span className={`px-3 py-1 rounded-xl border-2 border-sky-300 bg-sky-100 text-sky-900 text-sm font-semibold transition-all duration-300 ${isItemActive && badgeSubStep >= 2 ? 'guide-badge-glow guide-badge-delay-2' : ''}`}>
                  Color: {item.color || "—"}
                </span>
                <span className={`px-3 py-1 rounded-xl border-2 border-fuchsia-300 bg-fuchsia-100 text-fuchsia-900 text-sm font-semibold transition-all duration-300 ${isItemActive && badgeSubStep >= 2 ? 'guide-badge-glow guide-badge-delay-3' : ''}`}>
                  Size: {item.size || "—"}
                </span>
              </div>
              {list.length > 0 && (
                <div className="mt-4 border-t border-gray-200 pt-4">
                  <div className="text-xs font-semibold mb-2">Fulfillment</div>
                  <div className="space-y-2">
                    {list.map((li) => {
                      const checked = foData.selectedLineItemIds.has(li.id);
                      return (
                        <label key={li.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-2 py-2 text-sm">
                          <input
                            type="checkbox"
                            className="h-5 w-5 shrink-0 accent-blue-600"
                            checked={checked}
                            onChange={(e)=>{
                              setFoData(prev => {
                                const nextSel = new Set(prev.selectedLineItemIds);
                                if (e.target.checked) nextSel.add(li.id); else nextSel.delete(li.id);
                                return { ...prev, selectedLineItemIds: nextSel };
                              });
                            }}
                          />
                          <span className="flex-1 truncate">
                            Fulfill {li.remainingQuantity} {Number(li.remainingQuantity) === 1 ? "item" : "items"}: {li.title || item.title || item.sku || "Item"}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
              {!isFirstVariantUnit && (foData.mapByVariant[item.id] || []).length > 0 && <p className="mt-3 text-xs text-gray-500">Fulfillment selection is shared with the first card for this variant.</p>}
            </div>
          </div>
        ),
      });
    }

    if (key === "totals") {
      return renderGuideFrame({
        title: "Order Totals",
        subtitle: "Total, shipping, and discount at a glance.",
        children: (
          <div className="rounded-3xl border-2 border-blue-200 bg-blue-50 p-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
              <div className="px-4 py-3 rounded-2xl bg-white border border-blue-200">
                <div className="text-xs text-gray-500">Order total</div>
                <div className="text-xl font-extrabold text-blue-900">{totalPrice}{currencyCode ? ` ${currencyCode}` : ""}</div>
              </div>
              <div className="px-4 py-3 rounded-2xl bg-white border border-emerald-200">
                <div className="text-xs text-gray-500">Shipping</div>
                <div className="text-xl font-extrabold text-emerald-800">{shippingPrice ?? "—"}{currencyCode && shippingPrice != null ? ` ${currencyCode}` : ""}</div>
              </div>
              <div className="px-4 py-3 rounded-2xl bg-white border border-rose-200">
                <div className="text-xs text-gray-500">Discount</div>
                <div className="text-xl font-extrabold text-rose-800">{discountTotal ?? "—"}{currencyCode && discountTotal != null ? ` ${currencyCode}` : ""}</div>
              </div>
            </div>
          </div>
        ),
      });
    }

    if (key === "removed") {
      return renderGuideFrame({
        title: "Removed Items",
        subtitle: `${removedItems.length} item(s) removed from this order.`,
        children: (
          <div className="space-y-3">
            {removedItems.map((v, i) => (
              <div key={v.id || `removed-${i}`} className="flex gap-3 p-3 rounded-xl bg-red-50 border border-red-200">
                <div className="w-16 h-16 flex-shrink-0 bg-white rounded-lg border border-red-200 overflow-hidden">
                  {v.image ? (
                    <img src={v.image} alt="" className="w-full h-full object-contain" />
                  ) : (
                    <div className="w-full h-full bg-gray-100" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-gray-900 line-clamp-2">{v.title || v.sku || "Item"}</div>
                  <div className="mt-1 flex flex-wrap gap-2 text-[10px] text-gray-500">
                    {v.color && <span className="px-1.5 py-0.5 bg-red-100 rounded">Color: {v.color}</span>}
                    {v.size && <span className="px-1.5 py-0.5 bg-red-100 rounded">Size: {v.size}</span>}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between">
                    <span className="text-xs text-gray-500">
                      {(() => {
                        try {
                          if (v.unit_price == null) return "";
                          return `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`;
                        } catch { return ""; }
                      })()}
                    </span>
                    <span className="text-[10px] font-bold text-red-700 bg-red-100 px-2 py-0.5 rounded-full border border-red-200">Removed</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ),
      });
    }

    if (key === "screenshots") {
      return renderGuideFrame({
        title: "Agent Screenshots",
        subtitle: "No screenshots are attached to this order yet.",
        children: (
          <div className="rounded-3xl border border-dashed border-gray-300 bg-gray-50 px-4 py-14 text-center text-gray-500">
            No screenshots yet.
          </div>
        ),
      });
    }

    if (key.startsWith("screenshot-")) {
      const idx = Number(key.split("-")[1]);
      const entry = screenshotTimeline[idx];
      if (!entry) return null;
      return renderGuideFrame({
        title: `Screenshot ${idx + 1}`,
        subtitle: entry.agent ? `Captured by ${entry.agent}` : "Captured by the agent timeline.",
        children: (
          <div className="space-y-3">
            <div className="text-xs text-gray-500">
              {(() => {
                try { return new Date(entry.ts).toLocaleString(); } catch { return entry.ts || "—"; }
              })()}
            </div>
            <a href={entry.url} target="_blank" rel="noreferrer" className="block">
              <img
                src={entry.url}
                alt="Agent screenshot"
                className="w-full max-h-[60vh] object-contain rounded-[24px] border border-gray-200 bg-white"
                loading="lazy"
              />
            </a>
          </div>
        ),
      });
    }

    if (key === "tags") {
      return renderGuideFrame({
        title: "Tags",
        subtitle: "Review tags, add a new one, or switch the delivery company.",
        children: (
          <div className="space-y-4">
            <div className="flex items-center gap-2 flex-wrap">
              {(order.tags || []).length === 0 && (
                <span className="text-xs text-gray-500">No tags</span>
              )}
              {(order.tags || []).map((t, i) => {
                const isEnAtt = /en\s*att/i.test(t);
                return (
                  <span key={`${t}-${i}`} className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs ${isEnAtt ? 'bg-red-100 border border-red-300 text-red-800 font-bold' : 'bg-gray-100 border border-gray-200'}`}>
                    <span>{t}</span>
                    <button
                      onClick={()=>handleRemoveTag(t)}
                      className={isEnAtt ? "text-red-500 hover:text-red-700" : "text-gray-500 hover:text-red-600"}
                      title="Remove tag"
                    >×</button>
                  </span>
                );
              })}
            </div>
            <div className="flex items-center gap-2">
              <input
                value={newTag}
                onChange={(e)=>{ setNewTag(e.target.value); setTagQuery(e.target.value); setShowTagDropdown(true); }}
                placeholder="Add a tag"
                className="flex-1 text-sm border border-gray-300 rounded-xl px-3 py-2.5"
                onFocus={()=>{ setShowTagDropdown(true); }}
                onBlur={()=>{ setTimeout(()=>setShowTagDropdown(false), 150); }}
              />
              <button
                onClick={handleAddTag}
                className="px-4 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-semibold active:scale-[.98]"
              >Add tag</button>
            </div>
            {showTagDropdown && filteredTagSuggestions.length > 0 && (
              <div className="border border-gray-200 rounded-xl bg-white shadow-sm max-h-56 overflow-auto text-sm">
                {filteredTagSuggestions.map((s, i) => (
                  <button
                    key={`${s}-${i}`}
                    onMouseDown={(e)=>{ e.preventDefault(); }}
                    onClick={()=>{ setNewTag(s); setShowTagDropdown(false); }}
                    className="w-full text-left px-3 py-2 hover:bg-gray-50"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            <div className="pt-3 border-t border-gray-200">
              <div className="text-xs font-semibold text-gray-600 mb-2 uppercase tracking-wide">Delivery Company</div>
              <div className="flex flex-wrap gap-2">
                {DELIVERY_COMPANIES.map(c => {
                  const isActive = activeCompany?.toLowerCase() === c.name.toLowerCase();
                  return (
                    <button
                      key={c.name}
                      onClick={() => handleDeliveryClick(c.name)}
                      className={`
                        relative px-4 py-2 rounded-xl text-sm font-bold border-2 transition-all duration-200 active:scale-95
                        ${c.bg} ${c.border} ${c.text} ${c.hover}
                        ${isActive ? 'ring-2 ring-offset-2 ring-blue-500 scale-105 shadow-lg' : 'opacity-80 hover:opacity-100 hover:shadow-md'}
                      `}
                    >
                      {isActive && (
                        <span className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-white rounded-full border-2 border-blue-500 flex items-center justify-center text-[10px] text-blue-600 font-bold shadow">✓</span>
                      )}
                      {c.name}
                    </button>
                  );
                })}
              </div>
              {activeCompany && (
                <div className="mt-2 text-xs text-gray-500">
                  Active: <span className="font-semibold text-gray-800">{activeCompany}</span> — click another to switch
                </div>
              )}
            </div>
          </div>
        ),
      });
    }

    if (key === "exchange-order") {
      if (!exchangeOrderEntry) return null;
      return renderGuideFrame({
        title: `Exchange — Original #${normalizeOrderNum(exchangeOrderEntry.order?.number)}`,
        subtitle: "Verify the customer's original order and check the box to link it as the exchanged order.",
        children: (
          <LinkedOrderVerificationCard
            mode="exchange"
            entry={exchangeOrderEntry}
            primaryOrderNumber={order.number}
            isSelectedAsExchange={exchangeLinkChecked}
            onToggleSelectedAsExchange={setExchangeLinkChecked}
            exchangeReturnedItems={exchangeReturnedItems}
            onChangeExchangeReturnedItems={setExchangeReturnedItems}
            onRemove={clearExchangeOrder}
            onAppendNote={handleExchangeAppendNote}
            onAddTag={handleExchangeAddTag}
            onRemoveTag={handleExchangeRemoveTag}
          />
        ),
      });
    }

    if (key.startsWith("linked-")) {
      const idx = Number(key.split("-")[1]);
      const entry = activeLinkedEntries[idx];
      if (!entry) return null;
      return renderGuideFrame({
        title: `Irranova #${normalizeOrderNum(entry.order?.number)}`,
        subtitle: "Verify the linked Irranova order before combining and fulfilling.",
        children: (
          <LinkedOrderVerificationCard
            entry={entry}
            primaryOrderNumber={order.number}
            onRemove={removeLinkedIrranovaOrder}
            onToggleLineItem={toggleLinkedLineItem}
            onAppendNote={handleLinkedAppendNote}
            onAddTag={handleLinkedAddTag}
            onRemoveTag={handleLinkedRemoveTag}
          />
        ),
      });
    }

    if (key === "fulfillment-action") {
      return renderGuideFrame({
        title: "Fulfillment",
        subtitle: "Final step: fulfill the order, then print the delivery label.",
        children: (
          <div className="space-y-4">
            <div className="rounded-3xl border border-green-200 bg-green-50 p-4">
              <div className="text-xs font-semibold uppercase tracking-wide text-green-700">Ready to finish</div>
              <div className="mt-2 text-lg font-bold text-gray-900">
                {isOrderCancelled
                  ? "This order is cancelled."
                  : isOrderFulfilled
                    ? "This order is already fulfilled."
                    : "Tap the button below to fulfill this order."}
              </div>
              <div className="mt-2 text-sm text-gray-600">
                After fulfillment, the delivery label flow is already warming up in the background, so the popup opens much faster.
              </div>
            </div>
            {renderExchangePickerSection({ compact: true })}
            {renderCrossStoreSection({ compact: true })}
            {renderCombinedParcelSummaryCard({ compact: true })}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                onClick={() => {
                  if (fulfillBusy || isOrderFulfilled || isOrderCancelled || wrongItemBusy) return;
                  setFulfillConfirm(true);
                }}
                disabled={fulfillBusy || isOrderFulfilled || isOrderCancelled || wrongItemBusy}
                className={`rounded-2xl border p-4 text-left transition active:scale-[.98] ${
                  isOrderCancelled
                    ? 'border-red-300 bg-red-50 text-red-700 cursor-not-allowed'
                    : isOrderFulfilled
                      ? 'border-green-300 bg-green-50 text-green-700 cursor-not-allowed'
                      : 'border-green-300 bg-green-600 text-white shadow-lg shadow-green-200 hover:bg-green-700 cursor-pointer'
                }`}
              >
                <div className="text-xs uppercase tracking-[0.2em] opacity-80">Primary action</div>
                <div className="mt-2 text-xl font-extrabold">
                  {isOrderCancelled ? "Cancelled" : isOrderFulfilled ? "✓ Fulfilled" : (fulfillBusy ? "Fulfilling…" : "Fulfill")}
                </div>
                <div className="mt-2 text-sm opacity-90">
                  {isOrderCancelled
                    ? "No fulfillment is needed."
                    : isOrderFulfilled
                      ? "You can move on to the next order."
                      : "Tap here to mark the order as fulfilled."}
                </div>
              </button>
              <button
                onClick={() => setShowDeliveryPopup(true)}
                className="rounded-2xl border border-indigo-200 bg-indigo-50 p-4 text-left text-indigo-900 transition hover:bg-indigo-100 active:scale-[.98] cursor-pointer"
              >
                <div className="text-xs uppercase tracking-[0.2em] text-indigo-700">Next action</div>
                <div className="mt-2 text-xl font-extrabold">🖨 Label</div>
                <div className="mt-2 text-sm text-indigo-700">
                  Open the delivery label popup to print.
                </div>
              </button>
            </div>
          </div>
        ),
      });
    }

    return null;
  }

  return (
    <div className={`min-h-screen w-full bg-gray-50 text-gray-900 transition-all ${labelQueueItems.length > 0 ? 'lg:pr-[340px]' : ''}`}>
      <header className="sticky top-0 z-40 bg-white/80 backdrop-blur border-b border-gray-200">
        <div className="max-w-3xl mx-auto px-4 py-2 flex flex-wrap items-center gap-2">
          <button
            onClick={()=>{ try { history.back(); } catch {} }}
            className="px-3 py-1.5 rounded-lg text-sm border border-gray-300 hover:bg-gray-100"
          >Back</button>
          {!showPages && <button
            onClick={()=>{ try { location.href = `/my-analytics?store=${encodeURIComponent(store)}`; } catch {} }}
            className="px-3 py-1.5 rounded-lg text-sm border border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
          >My Analytics</button>}
          <StorePicker value={store} onChange={handleStoreChange} className="ml-2" />
          <div className="flex min-w-0 basis-full items-center gap-2 bg-gray-100 rounded-xl px-3 py-1 sm:ml-2 sm:flex-1">
            <span className="text-gray-500 text-xs">#</span>
            <input
              ref={inputRef}
              value={query}
              onChange={(e)=>setQuery(e.target.value)}
              onKeyDown={(e)=>{ if (e.key === 'Enter') doSearch(); }}
              placeholder="Type order or next order"
              className="bg-transparent outline-none w-full text-sm"
            />
            <button
              onClick={()=>doSearch()}
              className="px-3 py-1 rounded-lg bg-blue-600 text-white text-sm font-semibold active:scale-[.98]"
            >Search</button>
          </div>
        </div>
        <div className="max-w-3xl mx-auto px-4 pb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-gray-600">
            Agent: <span className="font-semibold">{agentToday.name || "—"}</span>
            <span className="mx-2">•</span>
            <span>Fulfilled today (all stores): <span className="font-semibold">{agentToday.loading ? "…" : agentToday.fulfilledToday}</span></span>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <button
                onClick={() => setUnsentOpen((value) => !value)}
                title="Fulfilled orders that are not a Delivery order yet"
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-semibold ${
                  unsentErrorCount
                    ? "border-red-300 bg-red-50 text-red-700"
                    : unsent.items.length
                      ? "border-amber-300 bg-amber-50 text-amber-800"
                      : "border-gray-200 bg-white text-gray-600"
                }`}
              >
                <span>Not sent to Delivery</span>
                <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-white px-1.5 py-0.5 text-[10px] border border-current">
                  {unsent.failed && !unsent.items.length ? "!" : unsent.items.length}
                </span>
              </button>
              {unsentOpen && (
                <div className="absolute right-0 z-50 mt-2 w-[360px] max-w-[90vw] max-h-[60vh] overflow-y-auto rounded-xl border border-gray-200 bg-white shadow-xl">
                  <div className="flex items-center justify-between border-b border-gray-100 px-3 py-2">
                    <div className="text-xs font-bold text-gray-900">Not sent to Delivery</div>
                    <button
                      onClick={() => setUnsentReloadKey((value) => value + 1)}
                      className="text-[11px] text-indigo-700 hover:underline"
                    >{unsent.loading ? "Checking…" : "Refresh"}</button>
                  </div>
                  {unsent.failed && (
                    <div className="px-3 py-2 text-[11px] text-red-700 bg-red-50">Could not load the list ({unsent.failed}). It may be incomplete.</div>
                  )}
                  {unsent.errors.map((issue, index) => (
                    <div key={`unsent-error-${index}`} className="px-3 py-1.5 text-[11px] text-red-700 bg-red-50 border-b border-red-100">
                      {issue.store ? `${titleStore(issue.store)}: ` : ""}{issue.message}
                    </div>
                  ))}
                  {!unsent.items.length && !unsent.failed && (
                    <div className="px-3 py-4 text-[11px] text-gray-500 text-center">Every fulfilled order is in Delivery.</div>
                  )}
                  {unsent.items.map((item) => (
                    <div key={`${item.store}-${item.orderNumber}-${item.kind}`} className={`border-b border-gray-100 px-3 py-2 ${item.hasError ? "bg-red-50/40" : ""}`}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-sm font-bold text-gray-900">
                          #{item.orderNumber}
                          <span className="ml-1.5 text-[9px] font-bold px-1.5 py-0.5 rounded-full uppercase tracking-wide bg-gray-100 text-gray-700 border border-gray-200">
                            {titleStore(item.store)}
                          </span>
                        </div>
                        <div className="flex gap-1">
                          {item.kind === "not_in_delivery" && (
                            <button
                              onClick={() => retryUnsentIntake(item)}
                              className="px-2 py-0.5 rounded-lg border border-red-300 bg-white text-[11px] font-semibold text-red-700 hover:bg-red-50"
                            >Retry intake</button>
                          )}
                          <button
                            onClick={() => openUnsentOrder(item)}
                            className="px-2 py-0.5 rounded-lg bg-indigo-600 text-[11px] font-semibold text-white hover:bg-indigo-700"
                          >Open</button>
                        </div>
                      </div>
                      <div className={`mt-0.5 text-[11px] ${item.hasError ? "text-red-700" : "text-amber-800"}`}>
                        {unsentReasonLabel(item)}
                      </div>
                      <div className="mt-0.5 text-[10px] text-gray-500">
                        {[
                          item.customerName,
                          item.fulfilledBy ? `fulfilled by ${item.fulfilledBy}` : "",
                          unsentAgeLabel(item.fulfilledAt || item.createdAt),
                        ].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div
              ref={printQueueRef}
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-semibold transition-all ${
                queuePulse
                  ? "border-indigo-400 bg-indigo-100 text-indigo-800 shadow-md shadow-indigo-100"
                  : "border-indigo-200 bg-indigo-50 text-indigo-700"
              }`}
            >
              <span>Print Queue</span>
              <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-white px-1.5 py-0.5 text-[10px] text-indigo-700 border border-indigo-200">
                {printQueue.length}
              </span>
            </div>
            {labelQueueItems.length > 0 && (
              <button type="button" onClick={() => setMobileQueueOpen(true)} className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 lg:hidden">
                Fulfilled Queue ({labelQueueItems.length})
              </button>
            )}
            {showPages && <AgentPagesLink />}
            <button
              onClick={handleLogout}
              className="px-3 py-1.5 rounded-lg text-sm border border-gray-300 hover:bg-gray-100"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      <main className={`max-w-3xl mx-auto px-4 py-4 ${guideActive && order ? 'pb-[120vh]' : 'pb-[80vh]'}`}>
        {printQueue.filter(job => !labelQueueItems.some(item => item.jobId === job.jobId)).map(job => (
          <div key={job.jobId} className="mb-2 rounded-lg border border-indigo-100 bg-white px-3 py-2">
            <div className="text-xs font-semibold">Delivery label #{job.orderNumber}</div>
            <PrintJobStatus job={job} unavailable={printStatusUnavailable} onRetry={retryPrintJob} onDismiss={dismissPrintJob} />
          </div>
        ))}
        {loading && (
          <div className="text-gray-600">Loading…</div>
        )}
        {!loading && error && (
          <div className="text-red-600 mb-3">{error}</div>
        )}
        {!loading && message && (
          <div className="text-green-700 mb-3">{message}</div>
        )}
        {!loading && !order && !error && (
          <div className="text-gray-500">Type order or next order to keep moving.</div>
        )}
        {!loading && order && (
          <div className={`rounded-2xl border-2 overflow-hidden ${
            order.cancelled_at ? 'border-red-400 bg-red-50/30' :
            isOrderFulfilled ? 'border-green-400 bg-green-50/20' :
            'border-gray-200 bg-white'
          }`}>

            {/* Guide controls bar */}
            {purchaseOrderState !== "ready" && (
              <div role="status" className={`px-4 pt-3 text-xs ${purchaseOrderState === "unavailable" ? "text-amber-700" : "text-gray-500"}`}>
                {purchaseOrderState === "unavailable" ? "Variant stock unavailable. Retrying…" : "Checking variant stock…"}
              </div>
            )}
            <div className="px-4 pt-3 flex items-center justify-between">
              <button
                onClick={toggleGuide}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                  guideActive
                    ? 'bg-blue-600 text-white shadow-md shadow-blue-200'
                    : 'border border-blue-300 text-blue-700 bg-blue-50 hover:bg-blue-100'
                }`}
              >
                {guideActive ? '✕ End Guide' : '▶ Start Slideshow'}
              </button>
              {guideActive && (
                <div className="flex items-center gap-2 text-xs text-gray-500">
                  <span>{guideStepIndex + 1} / {guideSteps.length}</span>
                  <div className="flex gap-1">
                    {guideSteps.map((s, i) => (
                      <button
                        key={s.key}
                        onClick={() => guideGoTo(s.key)}
                        className={`w-2 h-2 rounded-full transition-all ${
                          i === guideStepIndex ? 'bg-blue-600 scale-125' : i < guideStepIndex ? 'bg-blue-300' : 'bg-gray-300'
                        }`}
                        title={s.label}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Sales channel & Header */}
            <div
              ref={registerSection('sales-channel')}
              className={`px-4 pt-4 transition-all duration-500 rounded-xl ${sectionCls('sales-channel')}`}
            >
              {guideActive && activeGuideSection === 'sales-channel' && (
                <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 guide-label-animate">Step {guideStepIndex + 1}: Sales Channel</div>
              )}
              
              {order.cancelled_at && (
                <div className="rounded-xl border-2 border-red-400 bg-red-50 px-4 py-2.5 flex items-center gap-2 mb-2">
                  <span className="text-red-600 text-lg font-bold">⊘</span>
                  <div>
                    <span className="text-sm font-bold text-red-800 uppercase tracking-wide">Cancelled</span>
                    <span className="text-xs text-red-600 ml-2">
                      {(() => { try { return new Date(order.cancelled_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); } catch { return ''; } })()}
                    </span>
                  </div>
                </div>
              )}
              <div className="flex flex-col gap-2 mb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xl font-bold text-gray-900">#{order.number}</span>
                  {/* Cancelled Badge */}
                  {order.cancelled_at && (
                    <span className="px-2.5 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border bg-red-600 text-white border-red-700">
                      Cancelled
                    </span>
                  )}
                  {/* Financial Status Badge */}
                  <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
                    (order.financial_status === 'VOIDED' || order.financial_status === 'voided') ? 'bg-red-100 text-red-800 border-red-300' :
                    (order.financial_status === 'PAID' || order.financial_status === 'paid') ? 'bg-gray-100 text-gray-700 border-gray-200' :
                    (order.financial_status === 'PENDING' || order.financial_status === 'pending') ? 'bg-orange-100 text-orange-800 border-orange-200' :
                    (order.financial_status === 'REFUNDED' || order.financial_status === 'refunded') ? 'bg-red-50 text-red-700 border-red-200' :
                    (order.financial_status === 'PARTIALLY_REFUNDED' || order.financial_status === 'partially_refunded') ? 'bg-orange-50 text-orange-700 border-orange-200' :
                    'bg-gray-100 text-gray-700 border-gray-200'
                  }`}>
                    {order.financial_status ? order.financial_status.replace(/_/g, ' ') : 'Payment pending'}
                  </span>
                  {/* Fulfillment Status Badge */}
                  <span className={`px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide border ${
                    order.cancelled_at ? 'bg-red-100 text-red-800 border-red-200' :
                    (order.fulfillment_status === 'FULFILLED' || order.fulfillment_status === 'fulfilled') ? 'bg-green-100 text-green-800 border-green-200' :
                    (order.fulfillment_status === 'PARTIALLY_FULFILLED' || order.fulfillment_status === 'partial') ? 'bg-yellow-100 text-yellow-800 border-yellow-200' :
                    'bg-yellow-100 text-yellow-800 border-yellow-200'
                  }`}>
                    {order.fulfillment_status ? order.fulfillment_status.replace(/_/g, ' ') : 'Unfulfilled'}
                  </span>
                </div>
                
                <div className="text-sm text-gray-600">
                  <span>{(() => {
                    try {
                      if (!order.created_at) return "—";
                      const d = new Date(order.created_at);
                      return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: true });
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

            {/* Comments (Moved up) */}
            <div
              ref={registerSection('comments')}
              className={`px-4 py-3 border-t border-gray-100 transition-all duration-500 rounded-xl ${sectionCls('comments')}`}
            >
              {guideActive && activeGuideSection === 'comments' && (
                <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 guide-label-animate">Step {guideStepIndex + 1}: Comments</div>
              )}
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
                  value={noteAppend}
                  onChange={(e)=>setNoteAppend(e.target.value)}
                  placeholder="Write a comment"
                  className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2"
                />
                <button
                  onClick={handleAppendNote}
                  className="px-3 py-2 rounded-lg bg-gray-900 text-white text-sm font-semibold active:scale-[.98]"
                >Post</button>
              </div>
            </div>

            {/* Customer & shipping */}
            <div
              ref={registerSection('shipping')}
              className={`px-4 pb-2 transition-all duration-500 rounded-xl ${sectionCls('shipping')}`}
            >
              {guideActive && activeGuideSection === 'shipping' && (
                <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 guide-label-animate">Step {guideStepIndex + 1}: Shipping Address</div>
              )}
              <div className="text-xs text-gray-500 mb-1">Customer & shipping</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-sm">
                <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                  <div className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Billing address</div>
                  <div className="font-medium">
                    {order?.billing_name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer"}
                  </div>
                  <div className="text-gray-700">
                    {order?.billing_address1 || "—"}{order?.billing_address2 ? `, ${order.billing_address2}` : ""}
                  </div>
                  <div className="text-gray-700">
                    {[order?.billing_city, order?.billing_zip].filter(Boolean).join(" ") || "—"}
                  </div>
                  {(order?.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
                    <div className="text-gray-700 mt-1">
                      {order?.billing_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
                    </div>
                  )}
                </div>
                <div className="rounded-lg border border-green-300 bg-green-50 p-3">
                  <div className="text-[11px] uppercase tracking-wide text-green-700 mb-1 font-semibold">Shipping address</div>
                  <div className="font-semibold text-green-900">
                    {(overrideInfo?.shippingAddress?.name || overrideInfo?.customer?.displayName || order.customer || "Unknown customer")}
                  </div>
                  <div className="text-green-800">
                    {overrideInfo?.shippingAddress?.address1 || order?.shipping_address1 || "—"}{(overrideInfo?.shippingAddress?.address2 || order?.shipping_address2) ? `, ${overrideInfo?.shippingAddress?.address2 || order?.shipping_address2}` : ""}
                  </div>
                  <div className="text-green-800">
                    {[overrideInfo?.shippingAddress?.city || order.shipping_city, overrideInfo?.shippingAddress?.zip || order?.shipping_zip].filter(Boolean).join(" ")}
                  </div>
                  {(overrideInfo?.shippingAddress?.phone || order?.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone) && (
                    <div className="text-green-800 mt-1">
                      {overrideInfo?.shippingAddress?.phone || order?.shipping_phone || overrideInfo?.phone || overrideInfo?.customer?.phone}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Items */}
            <div className="px-4 py-3">
              <div className="text-sm font-semibold mb-2">Items</div>
              
              {/* Unfulfilled Items */}
              {unfulfilledItems.length > 0 && (
                <div className="mb-4">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="bg-yellow-100 text-yellow-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide border border-yellow-200">Unfulfilled ({unfulfilledItems.length})</span>
                  </div>
                  <ul className="space-y-4">
                    {unfulfilledItems.map((v, i) => {
                      const isItemActive = guideActive && activeGuideSection === `item-${i}`;
                      return (
                        <li
                          key={v.displayKey}
                          ref={registerSection(`item-${i}`)}
                          className={`py-2 transition-all duration-500 rounded-xl ${sectionCls(`item-${i}`)}`}
                        >
                          {isItemActive && (
                            <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 px-1 guide-label-animate">Step {guideStepIndex + 1}: Item {i + 1}</div>
                          )}
                          <div className="rounded-xl overflow-hidden border border-gray-200 shadow-sm">
                            <div className="relative">
                            {v.image ? (
                              <img src={v.image} alt={v.title || v.sku || "Order item"} loading={i > 0 ? "lazy" : "eager"} decoding="async" className="w-full max-h-96 object-contain bg-white" />
                            ) : (
                              <div className="w-full h-60 rounded-md bg-gray-100 border-b border-gray-200" />
                            )}
                            <VariantStockRow variant={v} className="absolute left-2 top-2 max-w-[calc(100%-1rem)]" />
                            </div>
                            <div className="px-3 pt-2 flex flex-wrap items-center gap-2">
                              <span className={`inline-flex items-center px-3 py-1 rounded-xl bg-amber-100 text-amber-900 border border-amber-200 text-sm font-bold transition-all duration-300 ${isItemActive && badgeSubStep >= 1 ? 'guide-badge-glow' : ''}`}>
                                Price: {(() => {
                                  try {
                                    if (v.unit_price == null) return "—";
                                    return `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`;
                                  } catch { return "—"; }
                                })()}
                              </span>
                              <span className={`inline-flex items-center px-3 py-1 rounded-xl bg-purple-100 text-purple-800 border border-purple-200 text-sm font-bold transition-all duration-300 ${isItemActive && badgeSubStep >= 1 ? 'guide-badge-glow guide-badge-delay-1' : ''}`}>
                                Item {v.unitIndex + 1} of {v.unitCount}
                              </span>
                            </div>
                            <div className="p-3 flex items-start justify-between gap-3">
                              <div className="flex-1 min-w-0">
                                <div className="text-sm font-medium">{v.title || v.sku || "Item"}</div>
                                <div className="mt-2 flex flex-wrap gap-2">
                                  <span className={`px-3 py-1 rounded-xl border-2 border-sky-300 bg-sky-100 text-sky-900 text-sm font-semibold transition-all duration-300 ${isItemActive && badgeSubStep >= 2 ? 'guide-badge-glow guide-badge-delay-2' : ''}`}>
                                    Color: {v.color || "—"}
                                  </span>
                                  <span className={`px-3 py-1 rounded-xl border-2 border-fuchsia-300 bg-fuchsia-100 text-fuchsia-900 text-sm font-semibold transition-all duration-300 ${isItemActive && badgeSubStep >= 2 ? 'guide-badge-glow guide-badge-delay-3' : ''}`}>
                                    Size: {v.size || "—"}
                                  </span>
                                </div>
                                {(() => {
                                  if (unfulfilledItems.findIndex((unit) => unit.id === v.id) !== i) {
                                    return (foData.mapByVariant[v.id] || []).length > 0 ? <p className="mt-2 text-xs text-gray-500">Fulfillment selection is shared with the first card for this variant.</p> : null;
                                  }
                                  const list = foData.mapByVariant[v.id] || [];
                                  if (!list.length) return null;
                                  return (
                                    <div className="mt-2 border-t border-gray-200 pt-2">
                                      <div className="text-xs font-semibold mb-1">Fulfillment</div>
                                      <div className="space-y-1">
                                        {list.map((li) => {
                                          const checked = foData.selectedLineItemIds.has(li.id);
                                          return (
                                            <label key={li.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-gray-200 px-2 py-2 text-xs">
                                              <input
                                                type="checkbox"
                                                className="h-5 w-5 shrink-0 accent-blue-600"
                                                checked={checked}
                                                onChange={(e)=>{
                                                  setFoData(prev => {
                                                    const nextSel = new Set(prev.selectedLineItemIds);
                                                    if (e.target.checked) nextSel.add(li.id); else nextSel.delete(li.id);
                                                    return { ...prev, selectedLineItemIds: nextSel };
                                                  });
                                                }}
                                              />
                                              <span className="flex-1 truncate">
                                                Fulfill {li.remainingQuantity} {Number(li.remainingQuantity) === 1 ? "item" : "items"}: {li.title || v.title || v.sku || "Item"}
                                              </span>
                                            </label>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  );
                                })()}
                              </div>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {/* Fulfilled Items */}
              {fulfilledItems.length > 0 && (
                <div className="mt-6 pt-4 border-t border-gray-100">
                  <div className="flex items-center gap-2 mb-3">
                    <span className="bg-green-100 text-green-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide border border-green-200">Fulfilled ({fulfilledItems.length})</span>
                  </div>
                  <ul className="space-y-3">
                    {fulfilledItems.map((v, i) => (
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
                              {(() => {
                                try {
                                  if (v.unit_price == null) return "—";
                                  return `${Number(v.unit_price).toFixed(2)}${v.currency_code ? ` ${v.currency_code}` : ""}`;
                                } catch { return "—"; }
                              })()}
                              <span className="ml-2 text-[10px] font-normal text-gray-500">Item {v.unitIndex + 1} of {v.unitCount}</span>
                            </span>
                            <span className="text-[10px] font-bold text-green-700 bg-green-50 px-2 py-0.5 rounded-full border border-green-100">Fulfilled</span>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Order totals */}
            <div
              ref={registerSection('totals')}
              className={`px-4 py-3 border-t border-gray-100 transition-all duration-500 rounded-xl ${sectionCls('totals')}`}
            >
              {guideActive && activeGuideSection === 'totals' && (
                <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 guide-label-animate">Step {guideStepIndex + 1}: Order Totals</div>
              )}
              <div className="text-sm font-semibold mb-2">Order totals</div>
              <div className="rounded-xl border-2 border-blue-200 bg-blue-50 p-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
                  <div className="px-3 py-2 rounded-lg bg-white border border-blue-200">
                    <div className="text-xs text-gray-500">Order total</div>
                    <div className="text-lg font-extrabold text-blue-900">{totalPrice}{currencyCode ? ` ${currencyCode}` : ""}</div>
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
            <div
              ref={registerSection('screenshots')}
              className={`px-4 py-3 border-t border-gray-100 transition-all duration-500 rounded-xl ${sectionCls('screenshots')}`}
            >
              <div className="text-sm font-semibold mb-2">Agent screenshots</div>
              {!screenshotTimeline.length ? (
                <div className="text-sm text-gray-500">No screenshots yet.</div>
              ) : (
                <div className="space-y-6">
                  {screenshotTimeline.map((entry, idx) => {
                    const isScreenshotActive = guideActive && activeGuideSection === `screenshot-${idx}`;
                    return (
                      <div 
                        key={`${entry.ts}-${idx}`} 
                        ref={registerSection(`screenshot-${idx}`)}
                        className={`rounded-xl border p-3 transition-all duration-300 min-h-[200px] ${isScreenshotActive ? 'border-blue-300 bg-blue-50 shadow-lg' : 'border-gray-200 bg-gray-50 opacity-55'}`}
                      >
                        <div className="text-[11px] text-gray-600 mb-2 flex justify-between items-center">
                          <div>
                            {entry.agent ? <span className="font-semibold mr-2">{entry.agent}</span> : null}
                            {(() => {
                              try { return new Date(entry.ts).toLocaleString(); } catch { return entry.ts || "—"; }
                            })()}
                          </div>
                          {isScreenshotActive && <span className="text-blue-600 font-bold text-xs">Focused</span>}
                        </div>
                        <a href={entry.url} target="_blank" rel="noreferrer" className="block relative">
                          <img
                            src={entry.url}
                            alt="Agent screenshot"
                            className="w-full max-h-[70vh] object-contain rounded-xl border border-gray-200 bg-white"
                            loading="lazy"
                          />
                        </a>
                      </div>
                    );
                  })}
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
            <div
              ref={registerSection('tags')}
              className={`px-4 py-3 border-t border-gray-100 transition-all duration-500 rounded-xl ${sectionCls('tags')}`}
            >
              {guideActive && activeGuideSection === 'tags' && (
                <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 guide-label-animate">Step {guideStepIndex + 1}: Tags</div>
              )}
              <div className="text-sm font-semibold mb-2">Tags</div>
              <div className="flex items-center gap-2 flex-wrap">
                {(order.tags || []).length === 0 && (
                  <span className="text-xs text-gray-500">No tags</span>
                )}
              {(order.tags || []).map((t, i) => {
                const isEnAtt = /en\s*att/i.test(t);
                return (
                  <span key={`${t}-${i}`} className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs ${isEnAtt ? 'bg-red-100 border border-red-300 text-red-800 font-bold' : 'bg-gray-100 border border-gray-200'}`}>
                    <span>{t}</span>
                    <button
                      onClick={()=>handleRemoveTag(t)}
                      className={isEnAtt ? "text-red-500 hover:text-red-700" : "text-gray-500 hover:text-red-600"}
                      title="Remove tag"
                    >×</button>
                  </span>
                );
              })}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <input
                value={newTag}
                onChange={(e)=>{ setNewTag(e.target.value); setTagQuery(e.target.value); setShowTagDropdown(true); }}
                placeholder="Add a tag"
                className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2"
                  onFocus={()=>{ setShowTagDropdown(true); }}
                  onBlur={()=>{ setTimeout(()=>setShowTagDropdown(false), 150); }}
                />
                <button
                  onClick={handleAddTag}
                  className="px-3 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold active:scale-[.98]"
                >Add tag</button>
              </div>
              {showTagDropdown && filteredTagSuggestions.length > 0 && (
                <div className="mt-1 border border-gray-200 rounded-lg bg-white shadow-sm max-h-56 overflow-auto text-sm">
                  {filteredTagSuggestions.map((s, i) => (
                    <button
                      key={`${s}-${i}`}
                      onMouseDown={(e)=>{ e.preventDefault(); }}
                      onClick={()=>{ setNewTag(s); setShowTagDropdown(false); }}
                      className="w-full text-left px-3 py-2 hover:bg-gray-50"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              )}

              {/* Delivery companies */}
              <div className="mt-4 pt-3 border-t border-gray-200">
                <div className="text-xs font-semibold text-gray-600 mb-2 uppercase tracking-wide">Delivery Company</div>
                <div className="flex flex-wrap gap-2">
                  {DELIVERY_COMPANIES.map(c => {
                    const isActive = activeCompany?.toLowerCase() === c.name.toLowerCase();
                    return (
                      <button
                        key={c.name}
                        onClick={() => handleDeliveryClick(c.name)}
                        className={`
                          relative px-4 py-2 rounded-xl text-sm font-bold border-2 transition-all duration-200 active:scale-95
                          ${c.bg} ${c.border} ${c.text} ${c.hover}
                          ${isActive ? 'ring-2 ring-offset-2 ring-blue-500 scale-105 shadow-lg' : 'opacity-80 hover:opacity-100 hover:shadow-md'}
                        `}
                      >
                        {isActive && (
                          <span className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-white rounded-full border-2 border-blue-500 flex items-center justify-center text-[10px] text-blue-600 font-bold shadow">✓</span>
                        )}
                        {c.name}
                      </button>
                    );
                  })}
                </div>
                {activeCompany && (
                  <div className="mt-2 text-xs text-gray-500">
                    Active: <span className="font-semibold text-gray-800">{activeCompany}</span> — click another to switch
                  </div>
                )}
              </div>
            </div>
            {renderExchangePickerSection()}
            {renderCrossStoreSection()}
          </div>
        )}
        {!loading && order && isExchangeTaggedOrder && exchangeOrderEntry && (
          <div ref={exchangeOrderAnchorRef}>
            <LinkedOrderVerificationCard
              mode="exchange"
              entry={exchangeOrderEntry}
              primaryOrderNumber={order.number}
              isSelectedAsExchange={exchangeLinkChecked}
              onToggleSelectedAsExchange={setExchangeLinkChecked}
              exchangeReturnedItems={exchangeReturnedItems}
              onChangeExchangeReturnedItems={setExchangeReturnedItems}
              onRemove={clearExchangeOrder}
              onAppendNote={handleExchangeAppendNote}
              onAddTag={handleExchangeAddTag}
              onRemoveTag={handleExchangeRemoveTag}
            />
          </div>
        )}
        {!loading && order && activeLinkedEntries.length > 0 && (
          <div ref={linkedOrderAnchorRef}>
            {activeLinkedEntries.map((entry) => (
              <LinkedOrderVerificationCard
                key={entry.order.id}
                entry={entry}
                primaryOrderNumber={order.number}
                onRemove={removeLinkedIrranovaOrder}
                onToggleLineItem={toggleLinkedLineItem}
                onAppendNote={handleLinkedAppendNote}
                onAddTag={handleLinkedAddTag}
                onRemoveTag={handleLinkedRemoveTag}
              />
            ))}
            {renderCombinedParcelSummaryCard()}
          </div>
        )}
      </main>

      {guideActive && order && (
        <div className="fixed inset-0 z-[55] overflow-hidden bg-slate-950/60 backdrop-blur-md">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(96,165,250,0.18),transparent_38%),radial-gradient(circle_at_bottom,rgba(14,165,233,0.16),transparent_36%)]" />
          <div className="relative flex h-full flex-col px-4 py-4 sm:px-6 sm:py-5">
            <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-3 text-white">
              <div>
                <div className="text-xs uppercase tracking-[0.26em] text-blue-100/75">Guide Gallery</div>
                <div className="mt-1 text-lg font-semibold">{currentGuideStep?.label || "Order walkthrough"}</div>
              </div>
              <div className="flex items-center gap-2">
                <div className="hidden sm:block rounded-2xl border border-white/10 bg-white/10 px-3 py-2 text-xs text-blue-50/90">
                  Scroll, swipe, or use arrow keys
                </div>
                {renderWrongItemAction()}
                <button
                  onClick={toggleGuide}
                  className="rounded-2xl border border-white/20 bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/20"
                >
                  Exit
                </button>
              </div>
            </div>

            <div className="relative mx-auto mt-4 flex-1 w-full max-w-5xl overflow-hidden">
              {guideSteps.map((step, idx) => {
                const offset = idx - guideStepIndex;
                const absOffset = Math.abs(offset);
                const isCurrent = offset === 0;
                const translateY = offset === 0 ? "0%" : (offset < 0 ? "-112%" : "112%");
                const opacity = isCurrent ? 1 : (absOffset === 1 ? 0.32 : 0);
                const scale = isCurrent ? 1 : 0.93;
                const blur = isCurrent ? 0 : (absOffset === 1 ? 3 : 10);
                const slideClass = isCurrent
                  ? "guide-gallery-slide-active"
                  : (offset < 0
                    ? (guideDirection > 0 ? "guide-gallery-slide-up" : "guide-gallery-slide-up-far")
                    : (guideDirection > 0 ? "guide-gallery-slide-down" : "guide-gallery-slide-down-far"));

                return (
                  <div key={step.key} className="pointer-events-none absolute inset-0 flex items-center justify-center px-1 py-2 sm:px-4">
                    <div
                      className={`w-full max-w-4xl transition-[transform,opacity,filter] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] ${slideClass}`}
                      style={{
                        transform: `translate3d(0, ${translateY}, 0) scale(${scale})`,
                        opacity,
                        filter: `blur(${blur}px)`,
                        zIndex: 100 - absOffset,
                      }}
                    >
                      <div className={isCurrent ? "pointer-events-auto" : "pointer-events-none"}>
                        {renderGuideSlide(step.key)}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mx-auto mt-4 flex w-full max-w-5xl items-center justify-between gap-3 text-white">
              <button
                onClick={guidePrev}
                disabled={guideStepIndex <= 0}
                className="rounded-2xl border border-white/20 bg-white/10 px-4 py-2 text-sm font-semibold transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-30"
              >
                ← Previous
              </button>
              <div className="flex max-w-[55vw] items-center gap-1 overflow-x-auto rounded-2xl border border-white/10 bg-white/10 px-3 py-2">
                {guideSteps.map((s, i) => (
                  <button
                    key={s.key}
                    onClick={() => guideGoTo(s.key, i > guideStepIndex ? 1 : -1)}
                    className={`h-2.5 rounded-full transition-all ${i === guideStepIndex ? 'w-8 bg-white' : i < guideStepIndex ? 'w-4 bg-blue-200/80' : 'w-4 bg-white/30'}`}
                    title={s.label}
                  />
                ))}
              </div>
              <button
                onClick={guideNext}
                disabled={guideStepIndex >= guideSteps.length - 1}
                className="rounded-2xl bg-blue-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-400 disabled:cursor-not-allowed disabled:opacity-30"
              >
                Next →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delivery company switch confirmation modal */}
      {companyConfirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setCompanyConfirm(null)}>
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full mx-4 border border-gray-200" onClick={e => e.stopPropagation()}>
            <div className="text-center mb-4">
              <div className="w-12 h-12 mx-auto mb-3 rounded-full bg-amber-100 flex items-center justify-center text-2xl">⚠</div>
              <div className="text-lg font-bold text-gray-900">Heads up!</div>
            </div>
            <div className="text-sm text-gray-600 text-center mb-5">
              <span>Replace </span>
              <span className="inline-block px-2 py-0.5 rounded-lg bg-red-100 text-red-800 font-bold border border-red-200">{companyConfirm.from}</span>
              <span> with </span>
              <span className="inline-block px-2 py-0.5 rounded-lg bg-green-100 text-green-800 font-bold border border-green-200">{companyConfirm.to}</span>
              <span> ?</span>
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => setCompanyConfirm(null)}
                className="flex-1 px-4 py-2.5 rounded-xl border border-gray-300 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              >Cancel</button>
              <button
                onClick={handleConfirmSwitch}
                className="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-bold hover:bg-blue-700 shadow-md active:scale-[.98]"
              >Yes, Switch</button>
            </div>
          </div>
        </div>
      )}

      {/* Fulfill Confirmation Modal */}
      {fulfillConfirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setFulfillConfirm(false)}>
          <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-sm w-full mx-4 border border-gray-200" onClick={e => e.stopPropagation()}>
            <div className="text-center mb-4">
              <div className="w-12 h-12 mx-auto mb-3 rounded-full bg-blue-100 flex items-center justify-center text-2xl text-blue-600">📦</div>
              <div className="text-lg font-bold text-gray-900">Confirm Fulfillment</div>
            </div>
            <div className="text-sm text-gray-600 text-center mb-5">
              Are you sure you want to mark these items as fulfilled?
              {wrongItemPending && (
                <p className="mt-2 rounded-lg bg-amber-50 p-2 text-amber-950">
                  Confirm after correcting the item. The report will be marked corrected when fulfillment succeeds.
                </p>
              )}
              {foData.selectedLineItemIds.size > 0 && (
                <div className="mt-2 font-semibold text-gray-800">
                  {foData.selectedLineItemIds.size} item(s) selected
                </div>
              )}
              {hasOtherStoreItems && activeLinkedEntries.length === 0 && (
                <p className="mt-2 rounded-lg bg-red-50 border border-red-200 p-2 text-xs text-red-700 font-semibold">
                  You checked “Also has item(s) from Irranova” but haven’t added an Irranova order yet. Add it first or uncheck the box.
                </p>
              )}
              {activeExchangePayload && (
                <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-left text-xs text-amber-950 space-y-1">
                  <div className="font-bold text-amber-900">
                    ⇄ Exchanged Order: #{activeExchangePayload.order_number} ({titleStore(activeExchangePayload.store)})
                  </div>
                  <div>
                    This old order number will be saved on the Delivery &amp; Merchant order (and will <strong>not</strong> be re-fulfilled).
                  </div>
                  {activeExchangePayload.returned_items && (
                    <div>Returned items: <strong>{activeExchangePayload.returned_items}</strong></div>
                  )}
                </div>
              )}
              {activeLinkedEntries.length > 0 && (
                <div className="mt-3 rounded-xl border border-purple-200 bg-purple-50 p-3 text-left text-xs text-purple-950 space-y-1">
                  <div className="font-bold text-purple-900">
                    Combined Cross-Store Shipment: {formatCombinedDisplayName(order.number, activeLinkedEntries.map((e) => e.order))}
                  </div>
                  <div>Both Shopify orders will be fulfilled and shipped as <strong>1 Irrakids parcel</strong>.</div>
                  <div>
                    Combined COD: <strong>{formatMoney(effectiveCombinedCash)} {currencyCode || "DH"}</strong> (confirmed again before sending to partner).
                  </div>
                </div>
              )}
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => setFulfillConfirm(false)}
                className="flex-1 px-4 py-2.5 rounded-xl border border-gray-300 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              >Cancel</button>
              <button
                disabled={hasOtherStoreItems && activeLinkedEntries.length === 0}
                onClick={() => {
                  setFulfillConfirm(false);
                  if (!order || isOrderFulfilled || wrongItemBusy) return;
                  if (hasOtherStoreItems && activeLinkedEntries.length === 0) {
                    setError("Add the Irranova order number first, or uncheck the Irranova option.");
                    return;
                  }
                  if (fulfillBusy) {
                    setError(`Order #${order.number || "—"} is already being fulfilled — see the side queue.`);
                    return;
                  }
                  setError(null);
                  let groups = null;
                  if (foData.orders && foData.orders.length > 0) {
                    const selIds = foData.selectedLineItemIds;
                    groups = [];
                    foData.orders.forEach(g => {
                      const items = [];
                      (g.lineItems || []).forEach(li => {
                        if (selIds.has(li.id) && li.remainingQuantity > 0){
                          items.push({ id: li.id, quantity: li.remainingQuantity });
                        }
                      });
                      if (items.length > 0){
                        groups.push({ fulfillmentOrderId: g.id, fulfillmentOrderLineItems: items });
                      }
                    });
                    if (groups.length === 0){
                      setError("Select at least one line item to fulfill.");
                      return;
                    }
                  }
                  const linkedPayload = activeLinkedEntries.length > 0
                    ? buildLinkedFulfillPayload(activeLinkedEntries)
                    : [];
                  const combinedCashAmount = linkedPayload.length > 0
                    ? effectiveCombinedCash
                    : null;
                  const combinedInfo = linkedPayload.length > 0
                    ? {
                        linkedOrders: linkedPayload.map((lp) => ({
                          orderName: `#${lp.order_number}`,
                          store: lp.store,
                          cashAmount: lp.cash_amount,
                          description: lp.description,
                        })),
                        combinedCashAmount,
                      }
                    : null;
                  const exchangePayload = activeExchangePayload;
                  const exchangeInfo = exchangePayload
                    ? {
                        orderNumber: exchangePayload.order_number,
                        store: exchangePayload.store,
                        returnedItems: exchangePayload.returned_items || "",
                      }
                    : null;
                  const queuedOrder = buildFulfilledQueueOrder(order, foData);
                  const queueId = enqueueFulfilledOrder(queuedOrder, {
                    fulfillState: "pending",
                    statusKey: "fulfilling",
                    statusLabel: "Fulfilling…",
                    combinedInfo,
                    exchangeInfo,
                    displayOrderName: linkedPayload.length > 0
                      ? formatCombinedDisplayName(order.number, linkedPayload)
                      : `#${normalizeOrderNum(order.number)}`,
                    linkedOrders: combinedInfo?.linkedOrders || [],
                    combinedCashInput: combinedCashAmount != null ? formatMoney(combinedCashAmount) : "",
                  });
                  if (!queueId) {
                    setError("Could not queue this order for fulfillment.");
                    return;
                  }
                  runQueuedFulfillment(queueId, {
                    orderId: order.id,
                    orderNumber: order.number,
                    store,
                    groups,
                    linkedOrders: linkedPayload,
                    combinedCashAmount,
                    exchangeOrder: exchangePayload,
                  });
                  const labelMsg = linkedPayload.length > 0
                    ? `Combined order ${formatCombinedDisplayName(order.number, linkedPayload)} is fulfilling in the side queue.`
                    : `Order #${order?.number || "—"} is fulfilling in the side queue. Type the next order.`;
                  resetLookupForNextOrder(labelMsg);
                }}
                className="flex-1 px-4 py-2.5 rounded-xl bg-green-600 text-white text-sm font-bold hover:bg-green-700 shadow-md active:scale-[.98] disabled:opacity-50"
              >Confirm Fulfill</button>
            </div>
          </div>
        </div>
      )}

      {/* Fulfill bar */}
      {!!order && (
        <div className="fixed bottom-0 inset-x-0 z-40 border-t border-gray-200 bg-white/90 backdrop-blur">
          <div className="max-w-3xl mx-auto px-4 py-3">
            <div className="grid grid-cols-1 gap-2">
              <div className="flex gap-2">
                <button
                  onClick={()=>{
                    if (fulfillBusy || isOrderFulfilled || isOrderCancelled || wrongItemBusy) return;
                    setFulfillConfirm(true);
                  }}
                  disabled={fulfillBusy || isOrderFulfilled || isOrderCancelled || wrongItemBusy}
                  className={`flex-1 disabled:opacity-60 flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-sm active:scale-[.98] shadow-sm ${
                    isOrderCancelled
                      ? 'bg-red-500 text-white cursor-not-allowed'
                      : isOrderFulfilled
                        ? 'bg-green-200 text-green-800 cursor-not-allowed border border-green-300'
                        : 'bg-green-600 text-white hover:bg-green-700'
                  }`}
                >
                  <span className="font-semibold">{isOrderCancelled ? 'Cancelled' : isOrderFulfilled ? 'Fulfilled' : (fulfillBusy ? 'Fulfilling…' : 'Fulfill')}</span>
                </button>
                {!guideActive && renderWrongItemAction()}
                <button
                  onClick={() => setShowDeliveryPopup(true)}
                  className="px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 text-white hover:bg-indigo-700 active:scale-[.98] shadow-sm flex items-center gap-1.5"
                  title="Open delivery label printing"
                >
                  <span>&#128424;</span> Label
                </button>
              </div>
            </div>
          </div>
        </div>
      )}


      {/* Fulfilled Queue Side Panel */}
      {labelQueueItems.length > 0 && (
        <div className={`fixed right-0 top-0 z-50 h-full w-full max-w-[340px] flex-col border-l border-gray-200 bg-white/95 shadow-xl backdrop-blur-sm lg:flex ${mobileQueueOpen ? "flex" : "hidden"}`}>
          {/* Panel Header */}
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3 flex-shrink-0 bg-gradient-to-r from-indigo-50 to-white">
            <div>
              <div className="text-sm font-bold text-gray-900 flex items-center gap-2">
                Fulfilled Queue
                <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 border border-indigo-200">
                  {labelQueueItems.length}
                </span>
              </div>
              <div className="text-[11px] text-gray-500 flex items-center gap-2 mt-0.5">
                {(() => {
                  const counts = new Map();
                  for (const item of labelQueueItems) {
                    const key = String(item.store || store || "").trim().toLowerCase() || "store";
                    counts.set(key, (counts.get(key) || 0) + 1);
                  }
                  return (
                    <>
                      {Array.from(counts.entries()).map(([key, count]) => (
                        <span key={key} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-[10px] font-semibold border border-blue-200">
                          {titleStore(key)} {count}
                        </span>
                      ))}
                    </>
                  );
                })()}
              </div>
            </div>
            <button type="button" onClick={() => setMobileQueueOpen(false)} className="rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs font-semibold lg:hidden">
              Close queue
            </button>
          </div>

          {/* Queue Items */}
          <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2">
            {labelQueueItems.map((item) => {
              const printJob = printQueueById.get(item.jobId);
              const printFailed = printJob?.status === "failed" || printJob?.status === "not_found";
              const isError = item.statusKey === "information_error" || printFailed;
              const isWaiting = item.statusKey === "waiting_partner";
              const isReadyPrint = item.statusKey === "ready_to_print";
              const showCompanyControls = isWaiting || isReadyPrint;
              const showCityError = isError && item.phase === "fix_errors";
              const partnerOk = item.partnerSendState?.ok === true;
              const showSendBtn = showCompanyControls && item.envoyCode && !partnerOk;
              const showPrintBtn = isReadyPrint && item.actions;

              const itemStoreKey = String(item.store || store || "").trim().toLowerCase();
              const isIrranova = itemStoreKey === 'irranova';
              const isIrrakids = itemStoreKey === 'irrakids';
              const storeBorderAccent = isIrranova ? 'border-l-purple-400' : (isIrrakids ? 'border-l-blue-400' : 'border-l-emerald-400');
              const storeBadgeClass = isIrranova
                ? 'bg-purple-100 text-purple-700 border border-purple-200'
                : (isIrrakids ? 'bg-blue-100 text-blue-700 border border-blue-200' : 'bg-emerald-100 text-emerald-700 border border-emerald-200');

              return (
                <div
                  key={item.queueId}
                  className={`rounded-xl border border-l-4 px-3 py-2.5 transition-all ${storeBorderAccent} ${
                    isError ? 'border-red-300 bg-red-50/60' :
                    isWaiting ? 'border-amber-200 bg-amber-50/50' :
                    isReadyPrint ? 'border-green-200 bg-green-50/50' :
                    'border-gray-200 bg-gray-50/50'
                  }`}
                >
                  {/* Order header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-gray-900 flex flex-wrap items-center gap-1.5">
                        <span>#{item.order?.number || "—"}</span>
                        <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full uppercase tracking-wide ${storeBadgeClass}`}>
                          {titleStore(itemStoreKey)}
                        </span>
                        {(Array.isArray(item.linkedOrders) ? item.linkedOrders : []).map((lo, lIdx) => (
                          <span key={`${lo.orderName}-${lIdx}`} className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200">
                            + {lo.orderName} ({lo.store || "irranova"})
                          </span>
                        ))}
                        {item.exchangeInfo?.orderNumber && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                            ⇄ #{normalizeOrderNum(item.exchangeInfo.orderNumber)}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-gray-500 truncate">
                        {item.companyName || item.order?.customer || "Preparing…"}
                      </div>
                    </div>
                    <span className={`flex-shrink-0 inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold ${queueStatusClass(printFailed ? "information_error" : item.statusKey)}`}>
                      {printFailed ? "Print needs attention" : item.statusLabel}
                    </span>
                  </div>

                  {/* Error display */}
                  {item.error && (
                    <div className="mt-1.5 rounded-lg bg-red-100 border border-red-200 px-2 py-1.5 text-[11px] text-red-700">
                      {item.error}
                      {item.actions?.handleRetry && (
                        <button
                          onClick={() => item.actions.handleRetry()}
                          className="ml-2 px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold hover:bg-red-700"
                        >Retry</button>
                      )}
                      {item.actions?.handleDismiss && (
                        <button
                          onClick={() => item.actions.handleDismiss()}
                          className="ml-1 px-2 py-0.5 rounded border border-red-300 bg-white text-red-700 text-[10px] font-bold hover:bg-red-50"
                        >Dismiss</button>
                      )}
                    </div>
                  )}

                  {/* Step Progress Indicator */}
                  <div className="mt-2 flex items-center gap-1">
                    {["creating", "company_select", "ready_print", "done"].map((step, i) => {
                      const currentIdx = queueStepIndex(item);
                      const isDone = i < currentIdx;
                      const isActive = i === currentIdx;
                      return (
                        <React.Fragment key={step}>
                          <div className={`w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold ${
                            isDone ? 'bg-green-500 text-white' : isActive ? 'bg-blue-500 text-white ring-2 ring-blue-200' : 'bg-gray-200 text-gray-500'
                          }`}>
                            {isDone ? "✓" : i + 1}
                          </div>
                          {i < 3 && <div className={`flex-1 h-0.5 ${isDone ? 'bg-green-400' : 'bg-gray-200'}`} />}
                        </React.Fragment>
                      );
                    })}
                  </div>
                  <div className="mt-1 flex justify-between text-[9px] text-gray-400">
                    <span>Create</span><span>Company</span><span>Send</span><span>Print</span>
                  </div>

                  {/* Fulfilling spinner */}
                  {item.fulfillState === "pending" && (
                    <div className="mt-2 text-[11px] text-blue-600 animate-pulse flex items-center gap-1.5">
                      <span className="inline-block w-3 h-3 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
                      Fulfilling on Shopify…
                    </div>
                  )}

                  {/* Preparing spinner */}
                  {item.busy && item.statusKey === "preparing" && (
                    <div className="mt-2 text-[11px] text-blue-600 animate-pulse flex items-center gap-1.5">
                      <span className="inline-block w-3 h-3 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
                      Setting up delivery note…
                    </div>
                  )}

                  {/* City fix (inline for city errors) */}
                  {showCityError && item.actions && (
                    <div className="mt-2 space-y-1.5 bg-red-50/50 p-2 rounded-lg border border-red-100">
                      <div className="flex items-center justify-between">
                        <div className="text-[10px] font-semibold text-red-700 uppercase tracking-wide">Fix City</div>
                        {(item.deliveryTag || item.companyName) && (
                          <div className="text-[9px] font-medium text-red-600 bg-red-100 px-1.5 rounded border border-red-200">
                            Tag: {item.deliveryTag || item.companyName}
                          </div>
                        )}
                      </div>
                      <CityDropdown
                        value={item.cityName || ""}
                        onChange={v => {
                          if (item.actions.setEditCity) item.actions.setEditCity(v);
                          else item.actions.setCityName(v);
                        }}
                        options={item.globalCities || item.allCityOptions || item.cityOptions || []}
                        placeholder="Select city…"
                        inputClassName="w-full text-xs border border-red-300 rounded-lg px-2 py-1.5 bg-white shadow-sm"
                      />
                      <button
                        onClick={() => item.actions.handleFixAndCreate()}
                        disabled={item.busy}
                        className="w-full px-2 py-1.5 rounded-lg bg-green-600 text-white text-xs font-bold hover:bg-green-700 disabled:opacity-50"
                      >{item.busy ? "Working…" : "Apply Fix & Create"}</button>
                    </div>
                  )}

                  {/* Company Select (inline) */}
                  {showCompanyControls && item.actions && (
                    <div className="mt-2 space-y-1.5">
                      <div className="text-[10px] font-semibold text-indigo-700 uppercase tracking-wide">Envoy Company</div>
                      <select
                        value={item.companyId || ""}
                        onChange={e => item.actions.setCompanyId(e.target.value)}
                        className="w-full text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white"
                      >
                        <option value="">Select company…</option>
                        <option value="unassigned">Unassigned</option>
                        {(item.companies || []).map(c => (
                          <option key={c.id} value={c.id}>{c.name} ({c.short})</option>
                        ))}
                      </select>

                      {/* City select */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <div className="text-[10px] font-semibold text-indigo-700 uppercase tracking-wide">Destination City</div>
                          {(item.companyName || item.deliveryTag) && (
                            <div className="text-[9px] font-medium text-indigo-700 bg-indigo-100 px-1.5 rounded border border-indigo-200">
                              For: {item.companyName || item.deliveryTag}
                            </div>
                          )}
                        </div>
                        <CityDropdown
                          value={item.cityName || ""}
                          onChange={v => item.actions.setCityName(v)}
                          options={item.allCityOptions || item.cityOptions || []}
                          placeholder="Select city…"
                          inputClassName="w-full text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white shadow-sm"
                        />
                      </div>

                      {/* Price Correction Step (required for combined cross-store orders before dispatch) */}
                      {item.requiresPriceConfirmation && item.actions?.handleConfirmCombinedPrice && (
                        <div className={`rounded-lg border-2 p-2 space-y-1.5 ${item.priceCheckSatisfied ? "border-green-300 bg-green-50" : "border-amber-400 bg-amber-50"}`}>
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[10px] font-bold uppercase tracking-wide text-gray-900">
                              Combined COD Price
                            </span>
                            <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${item.priceCheckSatisfied ? "bg-green-200 text-green-900" : "bg-amber-200 text-amber-900"}`}>
                              {item.priceCheckSatisfied ? "✓ Confirmed" : "Required"}
                            </span>
                          </div>
                          <div className="text-[10px] text-gray-700">
                            Irrakids {formatMoney(item.primaryCashAmount ?? item.order?.total_price)}
                            {(item.linkedOrders || []).map((lo, idx) => (
                              <span key={idx}> + {lo.store || "Irranova"} {lo.orderName}{lo.cashAmount != null ? ` (${formatMoney(lo.cashAmount)})` : ""}</span>
                            ))}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={item.combinedCashInput ?? ""}
                              onChange={(e) => item.actions.setCombinedCashInput?.(e.target.value)}
                              placeholder="Combined DH"
                              className="w-full text-xs font-bold border border-amber-300 bg-white rounded px-2 py-1"
                            />
                            <button
                              type="button"
                              onClick={() => item.actions.handleConfirmCombinedPrice()}
                              disabled={item.priceSaving || item.combinedCashInput === ""}
                              className={`flex-shrink-0 px-2 py-1 rounded text-[11px] font-bold text-white disabled:opacity-50 ${item.priceCheckSatisfied ? "bg-green-600 hover:bg-green-700" : "bg-amber-600 hover:bg-amber-700"}`}
                            >
                              {item.priceSaving ? "…" : (item.priceCheckSatisfied ? "✓ Saved" : "Confirm")}
                            </button>
                          </div>
                          {item.priceError && <div className="text-[10px] text-red-700 font-semibold">{item.priceError}</div>}
                        </div>
                      )}

                      {/* Send to Partner */}
                      {showSendBtn && (
                        <button
                          onClick={() => item.actions.handleSend()}
                          disabled={item.busy || (item.requiresPriceConfirmation && !item.priceCheckSatisfied)}
                          className="w-full px-2 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-1"
                        >
                          {item.busy ? "Sending…" : (item.sendActionLabel || (item.partnerSendState?.ok === false ? "Resend to Partner" : "Send to Partner"))}
                        </button>
                      )}
                      {showSendBtn && item.requiresPriceConfirmation && !item.priceCheckSatisfied && (
                        <div className="text-[10px] text-amber-800 font-semibold">
                          Confirm the combined COD price above before sending.
                        </div>
                      )}
                      {showSendBtn && item.partnerSendState?.noPartnerApi && item.partnerSendState?.ok !== false && (
                        <div className="text-[10px] text-amber-700 font-semibold">
                          Keep this company, or pick a carrier and its city, then confirm.
                        </div>
                      )}
                      {showCompanyControls && item.partnerSendState?.ok === false && (
                        <div className="text-[10px] text-red-700 font-semibold">
                          No label until the partner accepts it: {item.partnerSendState?.message || "send failed"}
                        </div>
                      )}
                      {partnerOk && (
                        <div className="text-[10px] text-green-700 font-semibold">
                          {item.partnerSendState?.noPartnerApi ? "✓ In its envoy (no partner API)" : "✓ Sent to partner"}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Print Button (inline) */}
                  {showPrintBtn && item.actions && (
                    <div className="mt-2">
                      <button
                        onClick={() => item.actions.handlePrint()}
                        disabled={item.busy}
                        className="w-full px-2 py-2 rounded-lg bg-green-600 text-white text-xs font-bold hover:bg-green-700 disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm"
                      >
                        {item.busy ? (
                          <><span className="animate-spin">⏳</span> Sending to printer…</>
                        ) : (
                          <><span className="text-sm">🖨</span> Print Label</>
                        )}
                      </button>
                    </div>
                  )}

                  <PrintJobStatus job={printJob} unavailable={printStatusUnavailable} onRetry={retryPrintJob} onDismiss={dismissPrintJob} />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Delivery Label Popup */}
      {showDeliveryPopup && order && (
        <DeliveryPopupBoundary
          resetKey={`${order.id}-${store}`}
          onClose={() => setShowDeliveryPopup(false)}
        >
          <Suspense fallback={null}>
            <DeliveryLabelPopup
              key={`${order.id}-${store}`}
              order={order}
              store={store}
              open={true}
              combinedInfo={activeLinkedEntries.length > 0 ? {
                linkedOrders: activeLinkedEntries.map((e) => ({
                  orderName: `#${normalizeOrderNum(e.order?.number)}`,
                  store: e.store || "irranova",
                  cashAmount: toAmountNumber(e.order?.total_price),
                })),
                combinedCashAmount: effectiveCombinedCash,
              } : null}
              exchangeInfo={activeExchangePayload ? {
                orderNumber: activeExchangePayload.order_number,
                store: activeExchangePayload.store,
                returnedItems: activeExchangePayload.returned_items || "",
              } : null}
              onClose={() => setShowDeliveryPopup(false)}
              onQueued={handleForegroundPrintQueued}
            />
          </Suspense>
        </DeliveryPopupBoundary>
      )}
      {activeLabelQueueItems.map((queueItem) => (
        <DeliveryPopupBoundary
          key={queueItem.queueId}
          resetKey={queueItem.queueId}
          background={true}
          onError={(caughtError) => handleQueueItemStateChange(queueItem.queueId, {
            statusKey: "error",
            statusLabel: "Error",
            phase: "error",
            error: caughtError?.message || "Delivery label flow stopped unexpectedly.",
          })}
        >
          <Suspense fallback={null}>
            <DeliveryLabelPopup
              order={queueItem.order}
              store={queueItem.store || store}
              open={false}
              autoRunWhenHidden={true}
              prepared={queueItem.prepared || null}
              combinedInfo={queueItem.combinedInfo || null}
              exchangeInfo={queueItem.exchangeInfo || null}
              onClose={() => {}}
              onQueued={(payload) => handleQueueItemQueued(queueItem.queueId, payload)}
              onStateChange={(nextState) => handleQueueItemStateChange(queueItem.queueId, nextState)}
            />
          </Suspense>
        </DeliveryPopupBoundary>
      ))}
      {printQueueFlight && (
        <div
          key={printQueueFlight.id}
          className="print-queue-flight"
          style={{
            left: `${printQueueFlight.left}px`,
            top: `${printQueueFlight.top}px`,
            "--print-flight-x": `${printQueueFlight.dx}px`,
            "--print-flight-y": `${printQueueFlight.dy}px`,
          }}
        >
          {printQueueFlight.label}
        </div>
      )}
    </div>
  );
}
