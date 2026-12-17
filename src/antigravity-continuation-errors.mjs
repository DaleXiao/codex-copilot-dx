import { randomBytes } from "node:crypto";
import { continuationError } from "./antigravity-continuation-store.mjs";

export const CONTINUATION_BLOCKERS = ["sent", "unknown", "recovery", "tool_wait"];
export const CONTINUATION_WORKER_INSTANCE = randomBytes(16).toString("hex");
const STALE_FOREIGN_DISPATCH_MS = 60 * 60 * 1000;

const rejectionStatuses = new Set([400, 401, 403, 404, 409, 413, 422, 429]);

export const isAntigravitySourceRejection = status => rejectionStatuses.has(status);

export const withPriorRequest = (error, attempt) => {
  if (attempt?.value?.requestId) error.reconnectRequestId = attempt.value.requestId;
  return error;
};

const recoveryCommand = id => "ccdx app antigravity recover --id " + id.slice(0, 8);

export const replay = () => continuationError(
  "already_sent",
  "CCDX already received this request. Send a new message in the original Antigravity conversation to continue.",
);

export const previousGenerationFailure = attempt => Object.assign(
  continuationError(
    "previous_generation_failed",
    "Copilot reported a generation failure for this request. Send a new message to continue from confirmed history.",
  ),
  { reconnectRequestId: attempt.value.requestId },
);

const needsUserAction = message => Object.assign(
  continuationError("outcome_unknown", message),
  { noRetry: true },
);

export const unresolved = id => needsUserAction(id
  ? "CCDX has an unfinished turn. Run " + recoveryCommand(id) + ", then send a new message in the original Antigravity conversation."
  : "CCDX has an unfinished turn. Send a new message in the original Antigravity conversation.");

export const unresolvedUnmatched = () => needsUserAction(
  "CCDX has an unfinished turn and could not match the confirmed history of this conversation. Start a new Antigravity conversation to continue.",
);

export const newMessageRequired = () => needsUserAction(
  "The previous reply was interrupted. Send a new message in the original Antigravity conversation to continue from confirmed progress.",
);

export const stillRunning = () => continuationError(
  "outcome_unknown",
  "The previous turn is still running. Wait for it to finish or stop it in Antigravity, then send a new message.",
);

export const historyUnverified = () => continuationError(
  "history_unverified",
  "CCDX could not match the confirmed history of this conversation. Start a new Antigravity conversation to continue.",
);

export const turnChanged = () => needsUserAction(
  "The conversation changed while this request was running. Send a new message in the original Antigravity conversation.",
);

export const headerTimeout = preHeaderFailure => Object.assign(
  continuationError(
    "header_timeout",
    preHeaderFailure === "disconnected"
      ? "The connection to the source dropped before response headers arrived. Send a new message in the original Antigravity conversation to continue from confirmed progress."
      : "The connection timed out before the source responded. Send a new message in the original Antigravity conversation to continue from confirmed progress.",
    409,
  ),
  { noRetry: true, origin: "transport" },
);

export const undeliveredReply = () => Object.assign(
  continuationError(
    "reply_not_delivered",
    "The source responded, but CCDX could not confirm delivery. Send a new message in the original Antigravity conversation to continue from confirmed progress.",
    409,
  ),
  { noRetry: true, origin: "transport" },
);

export const headerBusy = () => Object.assign(
  continuationError("header_busy", "This Antigravity request is still waiting for the source response.", 503),
  { retryAfterMs: 1000 },
);

export const legacyRecoveryPending = id => continuationError(
  "legacy_recovery_pending",
  "The old conversation recovery was interrupted. Run " + recoveryCommand(id) + ", then send a new message in the original Antigravity conversation.",
);

export function sourceRejection(row, source, dispatchIdentity) {
  if (row?.state !== "rejected") return null;
  const remaining = row.value.retryAt - Date.now();
  const status = remaining > 0
    ? 429
    : dispatchIdentity && row.value.dispatchIdentity === dispatchIdentity
      ? row.value.pendingRefusal
      : null;
  if (!isAntigravitySourceRejection(status)) return null;
  return Object.assign(
    continuationError(
      status === 429 ? "source_limited" : "source_refused",
      `${source} generation was refused (HTTP ${status})`,
      status,
    ),
    {
      origin: "upstream_http",
      reconnectRequestId: row.value.requestId,
      ...(status === 429 ? { retryAfterMs: remaining } : {}),
    },
  );
}

export function dispatchIsAlive(record, { now = Date.now } = {}) {
  const pid = record?.value?.workerPid;
  if (record?.state !== "sent" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const instance = record?.value?.workerInstance;
  if (pid === process.pid) {
    return typeof instance === "string" && instance ? instance === CONTINUATION_WORKER_INSTANCE : true;
  }
  if (typeof record.value.at === "number" && Number.isFinite(record.value.at) && now() - record.value.at > STALE_FOREIGN_DISPATCH_MS) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}
