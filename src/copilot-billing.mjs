import { readAuthProfileCredentials } from "./auth-profile.mjs";
import { readBoundedResponseText } from "./upstream-body.mjs";

const QUOTA_URL = "https://api.github.com/copilot_internal/user";

function nonnegative(value) {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function quotaSnapshot(body) {
  const quota = body?.quota_snapshots?.premium_interactions;
  // The same snapshot key is also used for legacy premium requests.
  if (body?.token_based_billing !== true || !quota) return { status: "unavailable" };
  const limit = nonnegative(quota.entitlement);
  const remaining = nonnegative(quota.quota_remaining);
  const percentRemaining = nonnegative(quota.percent_remaining);
  const creditsUsed = nonnegative(quota.credits_used);
  let used = null, allowance = null, percentUsed = null;
  if (quota.unlimited === true) {
    if (quota.has_quota !== false) used = creditsUsed;
  } else if (limit > 0) {
    allowance = limit;
    if (remaining !== null) {
      used = Math.max(0, limit - remaining);
      percentUsed = Math.min(100, used / limit * 100);
    } else if (percentRemaining !== null && percentRemaining <= 100) {
      percentUsed = 100 - percentRemaining;
      used = limit * (percentUsed / 100);
    }
  } else {
    used = creditsUsed;
  }
  if (used === null) return { status: "unavailable" };
  const reset = body.quota_reset_date_utc ?? body.quota_reset_date;
  const resetAt = typeof reset === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(reset)
    ? Date.parse(reset) : NaN;
  return { status: "available", used, allowance, percent_used: percentUsed,
    reset_at: Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : null };
}

export async function readCopilotBilling({ home, signal, fetchImpl = fetch } = {}) {
  const credentials = () => readAuthProfileCredentials("codex", { home });
  const { token } = credentials();
  if (!token) return { status: "signed_out" };
  const deadline = AbortSignal.timeout(8000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const response = await fetchImpl(QUOTA_URL, { method: "GET", redirect: "error", signal: requestSignal,
    headers: { Authorization: `token ${token}`, Accept: "application/json" } });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: "unavailable" };
  }
  const raw = await readBoundedResponseText(response, { maxBytes: 64 * 1024, signal: requestSignal, label: "Copilot quota" });
  // An account change while GitHub was responding retires this snapshot.
  if (credentials().token !== token) return { status: "unavailable" };
  return quotaSnapshot(JSON.parse(raw));
}
