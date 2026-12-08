// Shared parsers for Shopify order notes: agent screenshot entries and comments.

const SALES_CHANNEL_LABELS = {
  web: "Online Store",
  online_store: "Online Store",
  pos: "Point of Sale",
  shopify_draft_order: "Draft Orders",
  draft_orders: "Draft Orders",
  iphone: "Mobile App",
  android: "Mobile App",
};

export function formatSalesChannelLabel(value) {
  const raw = String(value || "").trim();
  if (!raw) return "Unknown Source";
  const mapped = SALES_CHANNEL_LABELS[raw.toLowerCase()];
  if (mapped) return mapped;
  if (/^\d+$/.test(raw)) return "Unknown Source";
  return raw;
}

export function parseScreenshotTimeline(noteText) {
  const text = String(noteText || "");
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const out = [];

  const toProxy = (u) => {
    if (u && u.startsWith("https://storage.googleapis.com/")) {
      return `/api/proxy-image?url=${encodeURIComponent(u)}`;
    }
    return u;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = String(lines[i] || "").trim();
    if (!raw) continue;
    const mLegacy = raw.match(/^\[AGENT_SCREENSHOT\]\s+(\S+)\s+(\S+)$/);
    if (mLegacy) {
      out.push({ ts: String(mLegacy[1] || "").trim(), url: toProxy(String(mLegacy[2] || "").trim()), agent: "" });
      continue;
    }
    const mHuman = raw.match(/^Agent screenshot\s*\(([^)]+)\):\s*(\S+)$/i);
    if (mHuman) {
      out.push({ ts: String(mHuman[1] || "").trim(), url: toProxy(String(mHuman[2] || "").trim()), agent: "" });
      continue;
    }
    const mSnip = raw.match(/^Snip by\s+(.+)$/i);
    if (mSnip) {
      const agent = String(mSnip[1] || "").trim();
      const atRaw = String(lines[i + 1] || "").trim();
      const urlRaw = String(lines[i + 2] || "").trim();
      const mAt = atRaw.match(/^At:\s*(.+)$/i);
      const mLink = urlRaw.match(/^Link:\s*(\S+)$/i);
      const mUrl = urlRaw.match(/^(https?:\/\/\S+)$/i);
      const finalUrl = mLink ? String(mLink[1] || "").trim() : (mUrl ? String(mUrl[1] || "").trim() : "");
      if (finalUrl) {
        out.push({ ts: mAt ? String(mAt[1] || "").trim() : "", url: toProxy(finalUrl), agent });
        i += 2;
      }
    }
  }
  return out.filter((x) => x && x.url);
}

export function parseCommentLines(noteText, screenshotTimeline = []) {
  const text = String(noteText || "").trim();
  if (!text) return [];
  const screenshotUrlSet = new Set(
    (Array.isArray(screenshotTimeline) ? screenshotTimeline : [])
      .map((x) => String(x?.url || "").trim())
      .filter(Boolean)
  );
  return text
    .split(/\r?\n/)
    .map((line) => String(line || "").trim())
    .filter((line) => line &&
      !line.startsWith("[AGENT_SCREENSHOT]") &&
      !/^Agent screenshot\s*\(/i.test(line) &&
      !/^Snip by\s+/i.test(line) &&
      !/^At:\s+/i.test(line) &&
      !/^Link:\s+/i.test(line) &&
      !screenshotUrlSet.has(line)
    );
}
