import { isProviderId } from "./provider-metadata.mjs";
import { usageProvider } from "./usage-store.mjs";
import { REQUEST_PURPOSES, requestPurpose } from "./request-context.mjs";

const DAY_MS = 86400000;
const SLOT_MS = 15 * 60 * 1000;
// Since 2000-01-01 UTC all IANA time zone offsets and DST transitions fall on
// exact 15-minute UTC boundaries, so civil dates are invariant per 15-min slot.
const SLOT_CACHE_MIN_MS = Date.UTC(2000, 0, 1);
const CIVIL_FORMATTERS = new Map();

export function createCivilDateFormatter(timeZone = "UTC") {
  let entry = CIVIL_FORMATTERS.get(timeZone);
  if (!entry) {
    const intl = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const resolved = intl.resolvedOptions().timeZone;
    const slots = new Map();
    entry = {
      timeZone: resolved,
      format(ms) {
        if (ms >= SLOT_CACHE_MIN_MS) {
          const slot = Math.floor(ms / SLOT_MS);
          const cached = slots.get(slot);
          if (cached !== undefined) return cached;
          const formatted = intl.format(new Date(ms));
          if (slots.size >= 2048) slots.clear();
          slots.set(slot, formatted);
          return formatted;
        }
        return intl.format(new Date(ms));
      },
    };
    if (CIVIL_FORMATTERS.size >= 8) CIVIL_FORMATTERS.delete(CIVIL_FORMATTERS.keys().next().value);
    CIVIL_FORMATTERS.set(timeZone, entry);
  }
  return entry;
}

let lastParsedTs = "";
let lastParsedMs = NaN;
export function parseUsageTimestamp(ts) {
  if (typeof ts !== "string" || !ts) return NaN;
  if (ts === lastParsedTs) return lastParsedMs;
  lastParsedTs = ts;
  lastParsedMs = Date.parse(ts);
  return lastParsedMs;
}

const dateValue = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString().slice(0, 10) === value;

export function createUsageQuery({ provider = "", model = "", purpose = "", days = "all", from = "", to = "", timeZone = "UTC", now = Date.now() } = {}) {
  if (typeof provider !== "string" || provider && !isProviderId(provider)) throw new Error("Select a valid usage source");
  if (purpose !== "" && !REQUEST_PURPOSES.includes(purpose)) throw new Error("Select a valid request purpose");
  if (typeof model !== "string" || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) throw new Error("Select a valid usage model");
  if (String(days) !== "all" && (!/^\d+$/.test(String(days)) || Number(days) < 1 || Number(days) > 365)) throw new Error("Usage days must be all or an integer from 1 to 365");
  if (typeof timeZone !== "string" || timeZone.length > 100) throw new Error("Select a valid usage time zone");
  const zone = createCivilDateFormatter(timeZone);
  const today = zone.format(now);
  if (typeof from !== "string" || typeof to !== "string" || (from && !dateValue(from)) || (to && !dateValue(to))) throw new Error("Usage dates must use YYYY-MM-DD");
  if ((from || to) && String(days) !== "all") throw new Error("Choose usage days or explicit dates");
  if (String(days) !== "all") {
    to = today;from = new Date(Date.parse(today) - (Number(days) - 1) * DAY_MS).toISOString().slice(0, 10);
  }
  if (from && !to) to = today;
  if (from && to && from > to) throw new Error("Usage start date must not follow its end date");
  const filters = { provider, model, purpose, days: String(days), from, to, time_zone: zone.timeZone };
  return {
    filters,
    key: JSON.stringify(filters),
    matches(record) {
      if (purpose && requestPurpose(record.purpose, "unknown") !== purpose) return false;
      if (provider && usageProvider(record) !== provider) return false;
      if (model && model !== record.model && model !== `${usageProvider(record)} / ${record.model || "unknown"}`) return false;
      if (!from && !to) return true;
      const stamp = parseUsageTimestamp(record.ts);
      if (!Number.isFinite(stamp) || stamp > now) return false;
      const date = zone.format(stamp);
      return (!from || date >= from) && (!to || date <= to);
    },
  };
}
