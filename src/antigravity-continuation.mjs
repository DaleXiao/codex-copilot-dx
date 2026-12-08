import { createHash, randomUUID } from "node:crypto";
import { continuationError } from "./antigravity-continuation-store.mjs";
import { compatibleOpaqueReasoningModel, durableToolIds, durableToolPayloads, durableToolTurn, matchDurableToolTurn } from "./antigravity-opaque-reasoning.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { canonicalAntigravityJSON as canonical, copilotGatewayHistory, hasAntigravityToolHistory, omitLegacyAntigravityTools,
  restoreSettledToolGroups, restoreSubmittedToolIds } from "./antigravity-history.mjs";
import { distinguishAntigravityToolIds, restoreAntigravityToolIds } from "./antigravity-tool-ids.mjs";
import { inspectParallelInterruption, projectParallelToolResults } from "./antigravity-parallel-recovery.mjs";
import { legacyHistoryAttempts, matchCompactedToolAttempt, compactedDispatchStatus } from "./antigravity-legacy-history.mjs";
import { ANTIGRAVITY_MODEL_PREFIX } from "./antigravity-models.mjs";

const withPriorRequest = (error, attempt) => {
  if (attempt?.value?.requestId) error.reconnectRequestId = attempt.value.requestId;
  return error;
};
const blockers = ["sent", "unknown", "recovery", "tool_wait"];
const replay = () => continuationError("already_sent", "CCDX already received this request. Send a new message in the original Antigravity conversation to continue.");
const previousGenerationFailure = attempt => Object.assign(continuationError("previous_generation_failed",
  "Copilot reported a generation failure for this request. Send a new message to continue from confirmed history."),
  { reconnectRequestId: attempt.value.requestId });
const needsUserAction = message => Object.assign(continuationError("outcome_unknown", message), { noRetry: true });
const unresolved = id => needsUserAction("CCDX has an unfinished turn. Open CCDX WebUI → Antigravity → Interrupted conversations"
  + (id ? " and choose Continue from confirmed progress for recovery code " + id.slice(0, 8) : "")
  + ". Then send a new message in the original conversation.");
const newMessageRequired = () => needsUserAction("The previous reply was interrupted. Send a new message in the original Antigravity conversation to continue from confirmed progress.");
const stillRunning = () => continuationError("outcome_unknown", "The previous turn is still running. Wait for it to finish or stop it in Antigravity, then send a new message.");
const historyUnverified = () => continuationError("history_unverified", "CCDX could not match the confirmed history of this conversation. Start a new Antigravity conversation to continue.");
const turnChanged = () => needsUserAction("The conversation changed while this request was running. Send a new message in the original Antigravity conversation.");
const headerTimeout = () => continuationError("header_timeout", "The connection timed out before the source responded. Send a new message in the original Antigravity conversation to continue from confirmed progress.", 504);
const undeliveredReply = () => Object.assign(continuationError("reply_not_delivered", "The source responded, but CCDX could not confirm delivery. Send a new message in the original Antigravity conversation to continue from confirmed progress.", 504), { noRetry: true });
const headerBusy = () => Object.assign(continuationError("header_busy", "This Antigravity request is still waiting for the source response.", 503), { retryAfterMs: 1000 });
const rejectionStatuses = new Set([400, 401, 403, 404, 409, 413, 422, 429]);
export const isAntigravitySourceRejection = status => rejectionStatuses.has(status);

function sourceRejection(row, source, dispatchIdentity) {
  if (row?.state !== "rejected") return null;
  const remaining = row.value.retryAt - Date.now();
  const status = remaining > 0 ? 429 : dispatchIdentity && row.value.dispatchIdentity === dispatchIdentity
    ? row.value.pendingRefusal : null;
  if (!isAntigravitySourceRejection(status)) return null;
  return Object.assign(continuationError(status === 429 ? "source_limited" : "source_refused",
    `${source} generation was refused (HTTP ${status})`, status), {
    origin: "upstream_http", reconnectRequestId: row.value.requestId,
    ...(status === 429 ? { retryAfterMs: remaining } : {}),
  });
}
const imageInput = part => {
  const image = part?.inlineData ?? part?.inline_data;
  return typeof image?.data === "string" && Boolean(image.data);
};
export const isAntigravityUserInput = item => item?.role === "user" && Array.isArray(item.parts) && item.parts.length
  && item.parts.every(part => part && Object.keys(part).length === 1 && (typeof part.text === "string" || imageInput(part)))
  && item.parts.some(part => typeof part.text === "string" ? part.text.trim() : imageInput(part));

function dispatchIsAlive(record) {
  const pid = record?.value?.workerPid;
  if (record?.state !== "sent" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0);return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function appendHistoryDigest(digest, item) {
  if (item?.role !== "model" || !Array.isArray(item.parts)) {
    digest.update(canonical(item) ?? "null").update("\0");
    return;
  }
  const parts = [];
  for (const part of item.parts) {
    if (!part || typeof part !== "object") { parts.push(part);continue; }
    const { thoughtSignature, thought_signature, ...payload } = part;
    const fields = Object.keys(payload);
    if (!fields.length && (thoughtSignature || thought_signature)) continue;
    if (typeof payload.text === "string" && fields.every(key => key === "text" || key === "thought")) {
      if (!payload.text) continue;
      const previous = parts.at(-1), thought = payload.thought === true;
      if (previous && Object.keys(previous).every(key => key === "text" || key === "thought") && typeof previous.text === "string" && Boolean(previous.thought) === thought)
        previous.text += payload.text;
      else parts.push({ text: payload.text, ...(thought ? { thought } : {}) });
    } else parts.push(payload);
  }
  digest.update(canonical({ ...item, parts })).update("\0");
}

// 1.5.7's digest is still used to read old checkpoint and batch positions.
function historyDigests(contents, lengths, project = item => item) {
  const digest = createHash("sha256");
  const result = new Map();
  let position = 0;
  for (const length of [...new Set(lengths)].filter(length => length <= contents.length).sort((a, b) => a - b)) {
    while (position < length) {
      appendHistoryDigest(digest, project(contents[position++]));
    }
    result.set(length, digest.copy().digest("hex"));
  }
  return result;
}

export function antigravityHistoryDigests(contents, lengths) {
  return historyDigests(contents, lengths);
}

const historyDigest = (contents, length = contents.length) => antigravityHistoryDigests(contents, [length]).get(length);
const nativeHistoryDigest = (contents, length = contents.length) =>
  createHash("sha256").update(canonical(contents.slice(0, length))).digest("hex");

export function prepareAntigravityCopilotHistory(raw, projected = copilotGatewayHistory(raw)) {
  return { ...projected, digest: historyDigest(projected.contents) };
}

const legacyToolHistory = "legacy-tool-history";
const maxLegacyMessages = 16_384;
const itemDigest = item => historyDigest([item]);
const userDigest = item => isAntigravityUserInput(item) ? itemDigest(item) : null;
const isLegacyRecoveryAttempt = (attempt, migration) => Boolean(attempt &&
  (attempt.value.legacyRecovery === true || migration && migration.confirmationGuard !== true));
const legacyRecoveryPending = id => continuationError("legacy_recovery_pending",
  "The old conversation recovery was interrupted. In CCDX WebUI → Antigravity → Interrupted conversations, select Continue from confirmed progress for recovery code "
  + id.slice(0, 8) + ". Then send a new message in the original conversation.");

const checkpointMarker = /<!--ccdx-pending:([a-f0-9]{32})-->/g;
const checkpointMarkerStart = "<!--ccdx-pending:";

function readCheckpointMarker(history) {
  let marker, changed = false;
  const contents = history.contents.map((item, position) => {
    if (item?.role !== "user" || !Array.isArray(item.parts)) return item;
    let replaced = false;
    const parts = item.parts.map(part => {
      if (typeof part?.text !== "string" || !part.text.includes(checkpointMarkerStart)) return part;
      const text = part.text.replace(checkpointMarker, (_full, id) => {
        if (position === history.contents.length - 1) marker = id;
        return "";
      });
      if (text === part.text) return part;
      changed = replaced = true;
      return { ...part, text };
    });
    return replaced ? { ...item, parts } : item;
  });
  return { marker, history: changed ? { ...history, contents, digest: historyDigest(contents) } : history };
}

function recoverLegacyToolHistory(history, saved, inspectOnly, confirmsProjection, codeAssist) {
  const { contents } = history, last = contents.length - 1;
  if (!saved) {
    if (contents.length > maxLegacyMessages) return null;
    const anchor = inspectOnly ? null : userDigest(contents[last]);
    if (!inspectOnly && !anchor) return null;
    const end = inspectOnly ? contents.length : last;
    const kept = omitLegacyAntigravityTools(contents, 0, end);
    if (!kept) return null;
    const migration = inspectOnly ? null : { anchor, digest: historyDigest(contents, end), prefix: contents.slice(0, end).map(itemDigest) };
    if (migration && codeAssist && nativeUserRequest(contents[last])) {
      migration.recoveryAnchor = itemDigest(recoveryHistoryItem(contents[last]));
      migration.recoveryPrefix = recoveryHistoryDigests(contents, [end]).get(end);
    }
    return { history: prepareAntigravityCopilotHistory(kept), initial: true, migration };
  }

  const { prefix, anchor } = saved;
  const matchesAnchor = item => userDigest(item) === anchor || Boolean(codeAssist && saved.recoveryAnchor
    && isAntigravityUserInput(item) && itemDigest(recoveryHistoryItem(item)) === saved.recoveryAnchor);
  let end = prefix.length, from = 0;
  // An exact prefix also distinguishes a later, deliberate repetition of the
  // recovery message. After compaction, accept only an unambiguous saved suffix.
  if (!matchesAnchor(contents[end]) || !(historyDigest(contents, end) === saved.digest
    || codeAssist && saved.recoveryPrefix && recoveryHistoryDigests(contents, [end]).get(end) === saved.recoveryPrefix)) {
    const anchors = contents.flatMap((item, i) => matchesAnchor(item) ? [i] : []);
    end = anchors.length === 1 ? anchors[0] : -1;
    from = end;
    for (let i = prefix.length - 1; i >= 0 && from > 0 && itemDigest(contents[from - 1]) === prefix[i]; i--) from--;
    if (from > 0) {
      // Another entry point can omit tool IDs from the legacy prefix. Verify
      // the history that this migration actually retained, through its anchor.
      const projected = omitLegacyAntigravityTools(contents.slice(0, end + 1), 0, end);
      if (projected && confirmsProjection(prepareAntigravityCopilotHistory(projected))) from = 0;
    }
  }
  if (!inspectOnly && matchesAnchor(contents[last]) && (end === -1 || end === last)) throw replay();
  if (end < 0) return null;
  const kept = omitLegacyAntigravityTools(contents, from, end);
  return kept ? { history: prepareAntigravityCopilotHistory(kept) } : null;
}

function checkpointTail(contents, digest = historyDigest) {
  const count = Math.min(3, contents.length);
  return count ? { count, digest: digest(contents.slice(-count)) } : undefined;
}

function durableRecoveryCut(contents, from, through) {
  const before = Math.min(3, from);
  return { from, through, fingerprint: historyDigest(contents, through), canonical: true,
    window: { before, digest: historyDigest(contents.slice(from - before, through + 1)),
      next: historyDigest(contents.slice(through, through + 1)) } };
}

function nativeUserRequest(item) {
  if (!Array.isArray(item?.parts) || !item.parts.length) return null;
  let found = null;
  for (let index = 0; index < item.parts.length; index++) {
    const raw = item.parts[index]?.text;
    if (typeof raw !== "string") continue;
    const text = raw.trimStart();
    if (!text.startsWith("<USER_REQUEST>")) continue;
    if (found) return null;
    const close = text.lastIndexOf("</USER_REQUEST>");
    const message = close > 0 && text.slice("<USER_REQUEST>".length, close).trim();
    if (!message) return null;
    const afterMessage = text.slice(close + "</USER_REQUEST>".length);
    const metadata = afterMessage.trimStart();
    const end = metadata.indexOf("</ADDITIONAL_METADATA>");
    if (!metadata.startsWith("<ADDITIONAL_METADATA>") || end < 0) return null;
    const suffix = metadata.slice(end + "</ADDITIONAL_METADATA>".length);
    found = { index, message, metadata: metadata.slice("<ADDITIONAL_METADATA>".length, end).trim(), suffix };
  }
  return found;
}

function recoveryHistoryItem(item) {
  if (!isAntigravityUserInput(item)) return item;
  const input = nativeUserRequest(item);
  // Antigravity can regenerate this display notice when a chat reopens.
  // Keep the user's request, their metadata and every other part in the proof.
  const notice = input?.suffix.trim();
  const open = "<USER_SETTINGS_CHANGE>", close = "</USER_SETTINGS_CHANGE>";
  if (!notice?.startsWith(open) || !notice.endsWith(close)
    || notice.indexOf(open, open.length) !== -1 || notice.indexOf(close) !== notice.length - close.length) return item;
  const part = item.parts[input.index];
  const parts = item.parts.slice();
  parts[input.index] = { ...part, text: part.text.slice(0, -input.suffix.length) };
  return { ...item, parts };
}

const recoveryHistoryDigests = (contents, lengths) => historyDigests(contents, lengths, recoveryHistoryItem);

function recoveryInputStart(contents, from, end) {
  // The App can split one user turn into the user's message and follow-up context.
  while (end > from && isAntigravityUserInput(contents[end - 1]) && !nativeUserRequest(contents[end])) end--;
  return end;
}

function locateRecoveryCut(contents, cut, window) {
  const size = cut.through - cut.from;
  if (!window || size <= 0) return null;
  let match;
  for (let from = window.before; from <= cut.from && from + size < contents.length; from++) {
    const through = from + size;
    if (!isAntigravityUserInput(contents[through])) continue;
    if (window.next && historyDigest(contents.slice(through, through + 1)) !== window.next) continue;
    if (historyDigest(contents.slice(from - window.before, through + 1)) !== window.digest) continue;
    if (match) throw historyUnverified();
    match = { from, through, parallel: cut.parallel };
  }
  return match ?? null;
}

function nativeRecoveryMatches(request, record) {
  const { turn } = record.value;
  if (appendsAntigravityUserMessage(request, turn)) return true;
  if (record.state !== "recovery" || !turn?.tail || !isAntigravityUserInput(request.contents.at(-1))) return false;
  // An explicitly armed recovery may retain a uniquely verifiable suffix of
  // the original input. Use the native digest, including all signed parts.
  const { count, digest } = turn.tail;
  let matches = 0;
  for (let end = count; end < Math.min(turn.count, request.contents.length); end++) {
    if (nativeHistoryDigest(request.contents.slice(end - count, end)) === digest && ++matches > 1) return false;
  }
  return matches === 1;
}

function verifiedReceiptTail(messages, boundary, results, previousResults) {
  let first = boundary, end = boundary + 1;
  while (messages[first - 1]?.role === "tool") first--;
  while (messages[end]?.role === "tool") end++;
  const receipts = [];
  for (let position = first; position < end; position++) {
    const call = messages[position].tool_call_id;
    const saved = previousResults.get(results.get(call)?.id);
    if (saved?.state !== "sent") return null;
    receipts.push(call);
  }
  return canonical([receipts.sort(), messages.slice(end)]);
}

function compactedBoundary(contents, end, checkpoint, toolProof) {
  const tail = checkpoint.tail;
  const matches = [];
  if (tail?.count > 0) {
    for (let at = tail.count; at <= end && at < checkpoint.checkpoint; at++) {
      if (historyDigest(contents.slice(at - tail.count, at)) === tail.digest) matches.push(at);
      if (matches.length > 1) return undefined;
    }
    if (matches.length) return matches[0];
  }
  // Legacy checkpoints may lack the tail proof. A uniquely placed, explicitly
  // identified issued group can anchor its own partial result recovery.
  if (!toolProof) return undefined;
  for (let at = 0; at <= end; at++) {
    const item = contents[at];
    if (item?.role !== "model" || !Array.isArray(item.parts)) continue;
    const calls = item.parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
    if (calls.length && calls.every(call => typeof call.id === "string" && call.id) && matchDurableToolTurn(toolProof, calls)) matches.push(at);
    if (matches.length > 1) return undefined;
  }
  return matches[0];
}

export function appendsAntigravityUserMessage(request, previous) {
  if (!previous || !Array.isArray(request.contents)) return false;
  const contents = previous.native ? request.contents : copilotGatewayHistory(request.contents).contents;
  const digest = previous.native ? nativeHistoryDigest : historyDigest;
  return contents.length > previous.count && isAntigravityUserInput(contents.at(-1))
    && digest(contents, previous.count) === previous.digest;
}

export function createAntigravityContinuation(store, { allowFamily = false } = {}) {
  const active = new Set();
  const ticket = (scope, fingerprint) => store.fingerprint("attempt", scope + "\0" + fingerprint);
  const index = (name, value) => store.fingerprint(name, value);
  const toolKey = ids => index("call-ids", JSON.stringify([...ids].sort()));
  function authoredRecoveryInput(contents, end) {
    if (!isAntigravityUserInput(contents[end])) return null;
    const position = recoveryInputStart(contents, 0, end);
    const input = nativeUserRequest(contents[position]);
    return input?.metadata ? { position, key: index("legacy-recovery-input", canonical([input.message, input.metadata])) } : null;
  }
  const readToolProof = (db, key) => {
    const row = db.get("tools", key);
    return row?.state === "verified" ? row.value : null;
  };

  function acknowledgeRefusal(scope, owner, id, dispatchIdentity) {
    store.change(scope, owner, db => {
      const current = db.get("attempt", id);
      if (current?.state === "rejected" && current.value.dispatchIdentity === dispatchIdentity && current.value.pendingRefusal) {
        const { pendingRefusal, ...rest } = current.value;
        db.put("attempt", id, "rejected", rest);
      }
    });
  }

  function prepareNative(scope, owner, request, aliases, requestId, dispatchIdentity) {
    if (!Array.isArray(request.contents)) return null;
    const turn = { count: request.contents.length, digest: nativeHistoryDigest(request.contents), native: true };
    const id = ticket(scope, "native\0" + turn.digest);
    const state = db => ({ existing: db.get("attempt", id), waiting: db.list("attempt", ["sent", "unknown", "recovery"]).at(-1) });
    const read = ({ existing, waiting }) => {
      const refused = sourceRejection(existing, "Gemini", dispatchIdentity);
      if (refused) throw refused;
      if (existing && existing.state !== "rejected") {
        const error = active.has(id) || dispatchIsAlive(existing) === true ? headerBusy()
          : existing.state === "complete" ? replay() : existing.value.replyNotDelivered ? undeliveredReply()
          : existing.value.awaitingHeaders ? headerTimeout() : unresolved(existing.id);
        error.reconnectRequestId = existing.value.requestId;
        throw error;
      }
      if (waiting) {
        if (active.has(waiting.id) || dispatchIsAlive(waiting) === true) throw withPriorRequest(stillRunning(), waiting);
        if (!nativeRecoveryMatches(request, waiting)) {
          if (waiting.state === "recovery") throw withPriorRequest(historyUnverified(), waiting);
          throw withPriorRequest(unresolved(waiting.id), waiting);
        }
      }
      return waiting;
    };
    let waiting;
    try { waiting = store.view(scope, owner, db => read(state(db))); }
    catch (error) {
      if (error.code === "ccdx_antigravity_continuation_source_refused") acknowledgeRefusal(scope, owner, id, dispatchIdentity);
      throw error;
    }
    let begun = false, settled = false, pendingRefusal = false;
    const update = (kind, fields) => {
      if (!begun || settled) return;
      store.change(scope, owner, db => {
        const row = db.get("attempt", id);
        if (row?.state !== "sent") throw turnChanged();
        if (kind === "rejected" && waiting) db.put("attempt", waiting.id, waiting.state, waiting.value);
        db.put("attempt", id, kind, { ...row.value, ...fields });
      });
      settled = kind !== "sent";
    };
    return {
      turn,
      recovering: Boolean(waiting),
      begin() {
        if (begun) return;
        store.change(scope, owner, db => {
          const current = read(state(db));
          if (current?.id !== waiting?.id || current?.state !== waiting?.state) throw turnChanged();
          if (current) db.put("attempt", current.id, "abandoned", current.value);
          db.put("attempt", id, "sent", { turn: { ...turn, tail: checkpointTail(request.contents, nativeHistoryDigest) },
            requestId, dispatchIdentity, at: Date.now(), workerPid: process.pid, awaitingHeaders: true });
          db.bindAliases(aliases);
        });
        begun = true;active.add(id);
      },
      headersReceived(fields) { update("sent", { awaitingHeaders: false, ...fields }); },
      rejected(status, retryAt) {
        pendingRefusal = status !== 429 && Boolean(dispatchIdentity);
        update("rejected", { retryAt, ...(pendingRefusal ? { pendingRefusal: status } : {}), awaitingHeaders: false });
      },
      rejectionDelivered() { if (pendingRefusal) acknowledgeRefusal(scope, owner, id, dispatchIdentity); },
      notSent() { update("rejected", { awaitingHeaders: false }); },
      finish() { update("complete", { awaitingHeaders: false }); },
      recoveryCode() { return begun && !settled ? id.slice(0, 8) : null; },
      end() { try { update("unknown"); } finally { active.delete(id); } },
    };
  }

  function prepare(scope, owner, request, aliases = [], allowInterruption = false, dispatchIdentity,
    { trackResponseHeaders = true, history, previousDispatchKey, inspectOnly = false, legacyRecovery = false,
      codeAssist = false, allowUnframedRecoveryTools = !codeAssist, model, upstreamModel, previousModel } = {}) {
    if (!Array.isArray(request.contents)) return { request };
    const raw = request.contents;
    history ??= prepareAntigravityCopilotHistory(raw);
    const containsTools = legacyRecovery && hasAntigravityToolHistory(history.contents);
    const legacyState = legacyRecovery && (containsTools || !inspectOnly) && store.view(scope, owner, db => {
      const saved = db.get("migration", legacyToolHistory)?.value;
      if (!saved && (!containsTools || db.hasHistory())) return null;
      if (saved && codeAssist && !inspectOnly) {
        const authored = authoredRecoveryInput(history.contents, history.contents.length - 1);
        const indexed = authored && db.get("attempt-index", authored.key);
        const prior = indexed && db.get("attempt", indexed.value.id);
        if (prior?.value.generationFailed) throw previousGenerationFailure(prior);
      }
      const projection = recoverLegacyToolHistory(history, saved, inspectOnly, prefix => {
        const attempt = db.get("attempt", ticket(scope, "canonical\0" + prefix.digest));
        return attempt && attempt.state !== "rejected" && attempt.value.canonical === true
          && attempt.value.checkpoint === prefix.contents.length && attempt.value.fingerprint === prefix.digest;
      }, codeAssist);
      return { saved, projection };
    });
    const legacy = legacyState?.projection;
    const checkpointInput = readCheckpointMarker(legacy?.history ?? history);
    const { contents, boundaries, digest } = checkpointInput.history;
    const checkpoint = contents.length, id = ticket(scope, "canonical\0" + digest);
    const recoveryInput = codeAssist && !inspectOnly ? authoredRecoveryInput(contents, checkpoint - 1) : null;
    const legacyId = ticket(scope, digest);
    const rawLegacy = raw.length !== contents.length || raw.some((item, i) => item?.role !== contents[i]?.role)
      ? ticket(scope, historyDigest(raw)) : null;
    const attemptKeys = rawLegacy ? [id, legacyId, rawLegacy] : [id, legacyId];
    const retryUnsent = row => dispatchIdentity && row?.value.dispatchIdentity === dispatchIdentity
      && row.value.beforeDispatch && row.value.replayAllowed && attemptKeys.includes(row.id) && !active.has(row.id)
      && (row.state === "unknown" || row.state === "sent" && dispatchIsAlive(row) === false);
    function checkRecoveryReplay(db) {
      const indexed = recoveryInput && db.get("attempt-index", recoveryInput.key);
      if (!indexed) return;
      const earlier = db.get("attempt", indexed.value.id);
      if (!earlier || earlier.state !== "rejected" && !retryUnsent(earlier))
        throw earlier?.value.generationFailed ? previousGenerationFailure(earlier)
          : earlier?.value.replyNotDelivered && ["unknown", "tool_wait"].includes(earlier.state) ? withPriorRequest(undeliveredReply(), earlier)
          : withPriorRequest(replay(), earlier);
    }
    const waitingAttempt = db => db.list("attempt", blockers).findLast(row => !retryUnsent(row));
    const priorAttempt = attempts => attemptKeys.map(key => attempts.get(key)).find(row => row && row.state !== "rejected" && !retryUnsent(row));
    const { existing, waiting, rewrites, batch, refused, refusedKey, savedCheckpoint } = store.view(scope, owner, db => {
      if (inspectOnly) return { waiting: waitingAttempt(db), rewrites: db.list("rewrite") };
      const attempts = db.getMany("attempt", attemptKeys);
      const current = attempts.get(id);
      const refused = sourceRejection(current, "Copilot", dispatchIdentity) ||
        (current?.state === "rejected" && current.value.pendingRefusal && previousDispatchKey
          ? sourceRejection(current, "Copilot", previousDispatchKey()) : null);
      if (refused) return { refused, refusedKey: current.value.dispatchIdentity };
      const existing = priorAttempt(attempts);
      if (!existing) checkRecoveryReplay(db);
      const waiting = waitingAttempt(db);
      return {
        existing, waiting,
        rewrites: db.list("rewrite"),
        batch: waiting?.state === "recovery" ? db.get("batch", waiting.id)?.value : null,
        savedCheckpoint: waiting?.state === "tool_wait" ? db.get("checkpoint", waiting.id)?.value : null,
      };
    });
    if (refused) {
      if (refused.statusCode !== 429) acknowledgeRefusal(scope, owner, id, refusedKey);
      throw refused;
    }
    if (existing) {
      if (existing.value.generationFailed) throw previousGenerationFailure(existing);
      if (existing.value.replyNotDelivered && ["unknown", "tool_wait"].includes(existing.state)) {
        throw withPriorRequest(undeliveredReply(), existing);
      }
      if (existing.value.awaitingHeaders && (existing.state === "unknown" || existing.state === "sent")) {
        throw withPriorRequest(active.has(existing.id) || dispatchIsAlive(existing) === true ? headerBusy() : headerTimeout(), existing);
      }
      if (existing.state === "unknown" || existing.state === "recovery") throw withPriorRequest(newMessageRequired(), existing);
      if (existing.state === "sent") throw withPriorRequest(dispatchIsAlive(existing) === true || active.has(existing.id) ? stillRunning() : newMessageRequired(), existing);
      throw withPriorRequest(replay(), existing);
    }
    const running = dispatchIsAlive(waiting);
    const unconfirmed = waiting?.state === "unknown" || waiting?.state === "sent" && running !== true && !active.has(waiting.id);
    const continuingLegacy = !inspectOnly && isLegacyRecoveryAttempt(waiting, legacyState?.saved);
    const canRecover = !inspectOnly && allowInterruption && unconfirmed;
    const manualRecovery = !inspectOnly && waiting?.state === "recovery";
    const locations = rewrites.map(({value:cut}) => cut.through);
    if (manualRecovery || canRecover || waiting?.state === "tool_wait") locations.push(waiting.value.checkpoint);
    const canonicalPrefixes = antigravityHistoryDigests(contents, locations);
    let recoveryPrefixes;
    const recoveryPrefix = position => (recoveryPrefixes ??= recoveryHistoryDigests(contents, [...locations, checkpoint])).get(position);
    const legacyPrefixes = antigravityHistoryDigests(raw, [
      ...rewrites.map(row=>row.value).filter(cut => !cut.canonical).map(cut => cut.through),
      ...(waiting && !waiting.value.canonical ? [waiting.value.checkpoint] : []),
    ]);
    function positions(from, through, proof) {
      if (canonicalPrefixes.get(through) === proof.fingerprint) return { from, through, parallel: proof.parallel, coalesced: proof.coalesced };
      if (codeAssist && proof.recoveryFingerprint && recoveryPrefix(through) === proof.recoveryFingerprint)
        return { from, through, parallel: proof.parallel, coalesced: proof.coalesced };
      if (!proof.canonical && legacyPrefixes.get(through) === proof.fingerprint)
        return { from: boundaries[from], through: boundaries[through] };
      return null;
    }
    let locatedCuts;
    const locateCuts = () => locatedCuts ??= rewrites.map(({id,value:cut}) => {
      const exact = positions(cut.from, cut.through, cut);
      if (exact) return exact;
      // Older records can use the recovery attempt's existing tail only
      // when it authenticates the whole removed segment and the new input.
      const window = cut.window ?? (cut.canonical && store.view(scope, owner, db => {
        const checkpoint = db.get("attempt", id)?.value;
        const span = cut.through - cut.from + 1;
        if (checkpoint?.canonical && checkpoint.checkpoint === cut.through + 1 && checkpoint.tail?.count >= span)
          return { before: checkpoint.tail.count - span, digest: checkpoint.tail.digest };
      }));
      const located = locateRecoveryCut(contents, cut, window);
      return located && { ...located, coalesced: cut.coalesced };
    }).filter(Boolean);
    const project = extra => {
      const cuts = extra ? [...locateCuts(), extra] : [...locateCuts()];
      if (!cuts.length) return contents;
      const projected = contents.slice();
      let next = contents.length, containingCut;
      for (const cut of cuts.sort((a,b)=>b.through-a.through||a.from-b.from)) {
        if (cut.through > next) {
          if (!cut.parallel && containingCut?.coalesced && cut.from >= next) continue;
          throw historyUnverified();
        }
        projected.splice(cut.from, cut.through - cut.from, ...projectParallelToolResults(contents, cut.from, cut.parallel));
        next = cut.from;
        containingCut = cut;
      }
      return projected;
    };
    const recoveryRequest = cut => ({ ...request, contents: project(cut), tools: [],
      toolConfig: { functionCallingConfig: { mode: "NONE" } } });
    const through = contents.length - 1;
    const checkpointResume = Boolean(!inspectOnly && checkpointInput.marker && checkpointInput.marker === savedCheckpoint?.marker);
    const newUserInput = Boolean(!inspectOnly && !checkpointResume && waiting && isAntigravityUserInput(contents[through]));
    const savedBoundary = waiting && positions(0, waiting.value.checkpoint, waiting.value)?.through;
    const noToolIssued = Boolean(waiting?.value.canonical && !continuingLegacy && !waiting.value.legacyRecovery && !waiting.value.ids?.length);
    const authoredRecovery = codeAssist && (manualRecovery || canRecover) && waiting.value.canonical
      && (continuingLegacy && waiting.value.legacyRecovery || waiting.value.generationFailed || noToolIssued) && !waiting.value.ids?.length;
    let confirmedCut;
    if (authoredRecovery && savedBoundary === undefined && manualRecovery && !waiting.value.recoveryFingerprint) {
      const cut = rewrites.find(row => row.id === waiting.id)?.value;
      const end = waiting.value.checkpoint;
      // Older attempts recorded the raw App notice. If the preceding cut is
      // still proved, explicit recovery can discard the unmatched user tail.
      if (cut?.canonical && !cut.parallel && cut.from <= cut.through && cut.through < end
        && end <= contents.length && positions(cut.from, cut.through, cut)
        && contents.slice(cut.through, end).every(isAntigravityUserInput)) confirmedCut = cut;
    }
    const priorInputAt = authoredRecovery && (savedBoundary ?? (confirmedCut && waiting.value.checkpoint));
    const previousRecoveryInput = priorInputAt > 0 && authoredRecoveryInput(contents, priorInputAt - 1);
    // Code Assist can append a retry instruction without a new user action.
    // Require a distinct App user message after the recorded checkpoint.
    const newRecoveryInput = previousRecoveryInput && recoveryInput && recoveryInput.position >= priorInputAt
      && recoveryInput.key !== previousRecoveryInput.key;
    const framedNewTurn = Boolean(recoveryInput && savedBoundary !== undefined && recoveryInput.position >= savedBoundary
      && (!previousRecoveryInput || recoveryInput.key !== previousRecoveryInput.key));
    if (continuingLegacy && unconfirmed && !(savedBoundary !== undefined && newRecoveryInput)) {
      if (savedBoundary !== undefined && previousRecoveryInput) {
        throw waiting.value.generationFailed ? previousGenerationFailure(waiting)
          : waiting.value.replyNotDelivered ? withPriorRequest(undeliveredReply(), waiting)
          : withPriorRequest(newMessageRequired(), waiting);
      }
      throw withPriorRequest(legacyRecoveryPending(waiting.id), waiting);
    }
    if (waiting?.value.generationFailed && previousRecoveryInput && !newRecoveryInput)
      throw previousGenerationFailure(waiting);
    if ((manualRecovery || canRecover && noToolIssued) && previousRecoveryInput && !newRecoveryInput)
      throw withPriorRequest(waiting.value.replyNotDelivered ? undeliveredReply() : newMessageRequired(), waiting);
    let boundary = savedBoundary ?? (newRecoveryInput ? confirmedCut?.through : undefined);
    if (boundary === undefined && (waiting?.state === "tool_wait" || newUserInput && allowInterruption && (manualRecovery || canRecover))) {
      const proof = waiting.value.ids?.length && store.view(scope, owner, db => db.get("batch", waiting.id) ? null
        : readToolProof(db, toolKey(waiting.value.ids)));
      boundary = compactedBoundary(contents, through, waiting.value, proof);
    }
    const userInterrupted = boundary !== undefined && through >= boundary && newUserInput;
    const inputStart = userInterrupted ? recoveryInputStart(contents, boundary, through) : through;
    const recoveryCut = from => {
      const cut = durableRecoveryCut(contents, from, Math.max(from, inputStart));
      if (authoredRecovery && newRecoveryInput) cut.recoveryFingerprint = recoveryPrefix(cut.through)
        ?? recoveryHistoryDigests(contents, [cut.through]).get(cut.through);
      return cut;
    };
    let recovering, value = legacy?.initial
      ? { ...request, contents, tools: [], toolConfig: { functionCallingConfig: { mode: "NONE" } } }
      : { ...request, contents };
    let parallelProof, parallelParts;
    const parallel = userInterrupted && (waiting?.state === "recovery" || waiting?.state === "tool_wait" && allowInterruption)
      && waiting.value.ids?.length && store.view(scope, owner, db => {
        if (db.get("batch", waiting.id)) return null;
        return inspectParallelInterruption(contents, boundary, inputStart, readToolProof(db, toolKey(waiting.value.ids)),
          { allowComplete: waiting.state === "recovery" });
      });
    if (parallel) {
      const cut = recoveryCut(boundary);
      if (parallel.plan) cut.parallel = parallel.plan;
      recovering = { id: waiting.id, cut, keep: 0 };
      value = recoveryRequest(cut);
      if (parallel.proof) {
        parallelProof = parallel.proof;
        parallelParts = value.contents.at(-3).parts;
      }
    }
    if (manualRecovery || canRecover) {
      if (!userInterrupted) throw withPriorRequest(newUserInput && boundary === undefined ? historyUnverified() : newMessageRequired(), waiting);
      if (!recovering) {
        const known = batch?.results.length || 0;
        const keep = contents.length >= boundary + known * 2 + 1 ? known : 0;
        // A dispatched text-only recovery proves identity, not a confirmed reply.
        // Keep the existing cut's start only when the whole old request is proved.
        let from = boundary + keep * 2, coalesced = false, legacyTextOnly = false;
        if (newRecoveryInput && savedBoundary !== undefined && !keep) {
          const prior = rewrites.find(row => row.id === waiting.id)?.value;
          if (prior?.canonical && !prior.parallel && prior.through <= previousRecoveryInput.position
            && positions(prior.from, prior.through, prior)
            && contents.slice(prior.through, boundary).every(isAntigravityUserInput)) {
            from = prior.from;
            coalesced = true;
            legacyTextOnly = prior.coalesced === true && waiting.value.recoveryToolsLive !== true;
            // Older writers left only user inputs between a previous cut and this one.
            for (const earlier of [...locateCuts()].sort((a, b) => b.through - a.through)) {
              if (earlier.through > from || earlier.through === earlier.from) continue;
              if (earlier.parallel || !contents.slice(earlier.through, from).every(isAntigravityUserInput)) break;
              from = earlier.from;
            }
          }
        }
        const cut = recoveryCut(from);
        if (coalesced) cut.coalesced = true;
        // Explicit generation failures and canonical non-legacy interruptions
        // without issued tool calls never sent a tool to Antigravity. A verified
        // coalesced legacy cut also proves the previous attempt was text-only.
        const normalTools = (waiting.value.generationFailed || legacyTextOnly || noToolIssued) && savedBoundary !== undefined
          && !waiting.value.ids?.length && !keep && !batch
          && (newRecoveryInput || noToolIssued && framedNewTurn || allowUnframedRecoveryTools && !previousRecoveryInput);
        recovering = { id: waiting.id, cut, keep, normalTools, toolMayHaveRun: Boolean(waiting.value.ids?.length) };
        value = normalTools ? { ...request, contents: project(cut) } : recoveryRequest(cut);
      }
    } else {
      if (!inspectOnly && waiting && waiting.state !== "tool_wait") throw withPriorRequest(running === true || active.has(waiting.id) ? stillRunning() : unresolved(waiting.id), waiting);
      if (!recovering && rewrites.length) value.contents = project();
    }

    let interruptionHistory = waiting?.state === "tool_wait" ? { contents, recoveryRequest } : null;
    const reasoning = new Map(), inspected = new WeakMap(), verifiedCalls = new Set(), sourceIds = new Map();
    let historicalToolAnchors, historicalReceipts, verifiedToolGroups, verifiedPayloads, omittedIds, repeatedPayload = false;
    let compactedAttempts, compactedMatches, compactedHistoryShift;
    const hasOmittedIds = () => omittedIds ??= contents.some(item => Array.isArray(item?.parts) && item.parts.some(part =>
      part?.functionCall && !part.functionCall.id || part?.functionResponse && !part.functionResponse.id));
    let restoredDigest, restoredPosition = 0, restoredIds = false;
    function restorePair(db, position, group, submitted) {
      const restored = restoreSubmittedToolIds(contents[position], contents[position + 1], group, ids => {
        const keys = ids.map(id => index("submitted-call", id));
        const rows = submitted ?? db.getMany("submitted", keys);
        return new Map(ids.flatMap((id, i) => {
          const row = rows.get(keys[i]);
          return row?.state === "sent" ? [[id, row.value.digest]] : [];
        }));
      }, value => index("tool-result", canonical(value)));
      if (restored && !submitted) for (const call of group.calls) (historicalReceipts ??= new Set()).add(call.id || group.recovered.get(call));
      return restored;
    }
    function restoredPrefix(db, end, submitted) {
      if (!verifiedToolGroups || end < restoredPosition) return null;
      restoredDigest ??= createHash("sha256");
      while (restoredPosition < end) {
        const item = contents[restoredPosition];
        const group = verifiedToolGroups.get(item?.parts);
        const verified = group && restoredPosition + 1 < end && restorePair(db, restoredPosition, group, submitted);
        if (verified) {
          for (const restored of verified) appendHistoryDigest(restoredDigest, restored);
          restoredPosition += verified.length;
          restoredIds = true;
        } else {
          appendHistoryDigest(restoredDigest, item);
          restoredPosition++;
        }
      }
      return restoredIds ? restoredDigest.copy().digest("hex") : null;
    }
    function historyTails(db, end, submitted) {
      const start = end - 3;
      if (start < 0) return new Set();
      const tail = contents.slice(start, end);
      const digests = new Set([historyDigest(tail)]);
      let restoredTail = false;
      for (let position = Math.max(0, start - 1); position + 1 < end; position++) {
        const group = verifiedToolGroups?.get(contents[position]?.parts);
        const pair = group && restorePair(db, position, group, submitted);
        if (!pair) continue;
        if (position >= start) tail[position - start] = pair[0];
        tail[position + 1 - start] = pair[1];
        restoredTail = true;
      }
      if (restoredTail) digests.add(historyDigest(tail));
      return digests;
    }
    function compactedToolProof(db, rows, position, calls, submitted) {
      return matchCompactedToolAttempt(rows, position, historyTails(db, position, submitted), saved => {
        if (!Array.isArray(saved.ids) || saved.ids.length !== calls.length) return null;
        const proof = readToolProof(db, toolKey(saved.ids));
        const recovered = matchDurableToolTurn(proof, calls);
        return recovered && restorePair(db, position, { calls, recovered }, submitted) ? proof : null;
      });
    }
    function historicalToolProof(db, parts, calls) {
      if (!historicalToolAnchors) {
        const checkpoints = [];
        for (const [position, item] of contents.entries()) {
          if (item?.role === "model" && Array.isArray(item.parts) && item.parts.some(part => part?.functionCall))
            checkpoints.push(position);
        }
        const prefixes = antigravityHistoryDigests(contents, checkpoints);
        historicalToolAnchors = new WeakMap(checkpoints.map(checkpoint =>
          [contents[checkpoint].parts, { checkpoint, fingerprint: prefixes.get(checkpoint) }]));
      }
      const anchor = historicalToolAnchors.get(parts);
      if (!anchor) return null;
      const { checkpoint } = anchor;
      let fingerprint = anchor.fingerprint;
      // Canonical attempts are already keyed by the exact history before the
      // tool group. Open only that record within the current conversation.
      let attempt = db.get("attempt", ticket(scope, "canonical\0" + fingerprint));
      if (!attempt) {
        fingerprint = restoredPrefix(db, checkpoint);
        if (fingerprint) attempt = db.get("attempt", ticket(scope, "canonical\0" + fingerprint));
      }
      if (!attempt && !waiting && isAntigravityUserInput(contents.at(-1)) && checkpoint >= 3) {
        if (compactedAttempts === undefined) compactedAttempts = legacyHistoryAttempts(db);
        if (!compactedAttempts) throw historyUnverified();
        const match = compactedToolProof(db, compactedAttempts, checkpoint, calls);
        if (!match || compactedHistoryShift !== undefined && compactedHistoryShift !== match.shift) return null;
        compactedHistoryShift = match.shift;
        (compactedMatches ??= []).push({ position: checkpoint, calls, id: match.id });
        return match.proof;
      }
      if (attempt?.state !== "complete" && attempt?.state !== "tool_wait") return null;
      const saved = attempt.value;
      if (saved.canonical !== true || saved.checkpoint !== checkpoint || saved.fingerprint !== fingerprint
        || !Array.isArray(saved.ids) || !saved.ids.length) return null;
      return readToolProof(db, toolKey(saved.ids));
    }
    const waitingParts = waiting?.state === "tool_wait" && contents[boundary]?.parts;
    let finished = false, pendingRefusal = false, reversible;
    function reasoningMatchesModel(db, proof) {
      if (!proof?.value) return false;
      if (!upstreamModel) return true;
      if (proof.model) return compatibleOpaqueReasoningModel(proof.model, upstreamModel, allowFamily);
      const marker = db.get("wire-model", "model")?.value;
      if (marker?.upstreamModel) return compatibleOpaqueReasoningModel(marker.upstreamModel, upstreamModel, allowFamily);
      if (marker?.id) return !model || compatibleOpaqueReasoningModel(marker.id, model, allowFamily);
      return !previousModel || !model || compatibleOpaqueReasoningModel(previousModel, model, allowFamily);
    }
    function verifyTools(parts, verifiedBatch = false) {
      if (inspected.has(parts)) return inspected.get(parts);
      const calls = parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
      const match = store.view(scope, owner, db => {
        if (!calls.length) return null;
        const ids = durableToolIds(calls);
        let proof, fromHistory = false;
        if (parts === parallelParts) proof = parallelProof;
        else if (ids) proof = readToolProof(db, index("call-ids", ids));
        else {
          const explicit = calls.filter(call => typeof call.id === "string" && call.id).map(call => index("issued-call", call.id));
          const refs = new Set([...db.getMany("issued", explicit).values()].map(row => row.value.ref).filter(Boolean));
          if (refs.size === 1) proof = readToolProof(db, refs.values().next().value);
          if (!proof && parts === waitingParts) {
            const waitingProof = readToolProof(db, toolKey(waiting.value.ids));
            if (matchDurableToolTurn(waitingProof, calls)) proof = waitingProof;
          }
          if (!proof) {
            const payloads = durableToolPayloads(calls);
            const indexed = payloads && db.get("tool-index", index("call-payload", payloads))?.value;
            if (indexed?.ref) proof = readToolProof(db, indexed.ref);
            else if (indexed?.ref === null) {
              proof = historicalToolProof(db, parts, calls);
              fromHistory = Boolean(proof);
            }
          }
        }
        const tools = matchDurableToolTurn(proof, calls);
        if (tools) {
          if (hasOmittedIds()) {
            (verifiedToolGroups ??= new WeakMap()).set(parts, { calls, recovered: tools });
            if (!repeatedPayload) {
              const payload = proof.issued.length === 1 ? proof.issued[0].payload : JSON.stringify(proof.issued.map(call => call.payload).sort());
              verifiedPayloads ??= new Set();
              repeatedPayload = verifiedPayloads.has(payload);
              verifiedPayloads.add(payload);
            }
          }
          for (const call of proof.issued) {
            verifiedCalls.add(call.id);
            if (fromHistory) (historicalReceipts ??= new Set()).add(call.id);
            if (call.sourceId) sourceIds.set(call.id, call.sourceId);
          }
          if (reasoningMatchesModel(db, proof)) reasoning.set(JSON.stringify(proof.issued.map(call => call.id).sort()), proof.value);
        }
        if (!tools && verifiedBatch) for (const call of calls) verifiedCalls.add(call.id);
        return tools || verifiedBatch || null;
      });
      inspected.set(parts, match);
      return match;
    }

    function unwindDispatch(fields) {
      if (finished || !active.has(id)) return;
      store.change(scope, owner, db => {
        const attempt = db.get("attempt", id);
        if (attempt?.state !== "sent") throw turnChanged();
        for (const { kind, record, before } of reversible?.values() || []) {
          if (before) db.put(kind, record, before.state, before.value);
          else db.remove(kind, record);
        }
        db.put("attempt", id, "rejected", { ...attempt.value, ...fields, awaitingHeaders: false });
      });
      finished = true;reversible = null;
    }

    const prepared = {
      id, request: value, recovering, legacyProjection: Boolean(legacy), verifyTools, turn: { count: checkpoint, digest },
      legacyHistory: value.contents === contents ? { contents: raw, boundaries } : null,
      anchor: { start: value.contents.length, prefix: value.contents === contents ? digest : historyDigest(value.contents),
        canonical: true, get tail() { return checkpointTail(value.contents); } },
      interruptSerialBatch({ fromItem, ...decision }) {
        if (!interruptionHistory || decision.id !== waiting.id) throw unresolved(waiting?.id);
        const history = interruptionHistory.contents;
        const from = history.indexOf(fromItem), through = history.length - 1;
        if (from < 0 || from > through || !isAntigravityUserInput(history[through])) throw unresolved(waiting.id);
        const cut = durableRecoveryCut(history, from, recoveryInputStart(history, from, through));
        this.recovering = recovering = { ...decision, cut };
        return interruptionHistory.recoveryRequest(cut);
      },
      releaseHistory() {
        interruptionHistory = this.legacyHistory = null;
      },
      restoreSettledHistory(request) {
        let proof;
        const pending = new Set(waiting?.value.ids || []);
        return restoreSettledToolGroups(request, id => {
          if (pending.has(id)) return 0;
          proof = store.view(scope, owner, db => {
            const ref = db.get("issued", index("issued-call", id))?.value.ref;
            return ref && readToolProof(db, ref);
          });
          return proof?.issued.length || 0;
        }, pairs => {
          if (pairs.some(pair => pending.has(pair.call.id))
            || !matchDurableToolTurn(proof, pairs.map(pair => pair.call))) return false;
          const ids = pairs.map(pair => index("submitted-call", pair.call.id));
          return store.view(scope, owner, db => {
            const receipts = db.getMany("submitted", ids);
            return pairs.every(({ result }, n) => {
              const receipt = receipts.get(ids[n]);
              return receipt?.state === "sent" && receipt.value.digest === index("tool-result", canonical(result.response));
            });
          });
        });
      },
      recoveryCode() { return !finished && active.has(id) ? id.slice(0, 8) : null; },
      waitingRecoveryCode: waiting?.state === "tool_wait" && boundary !== undefined ? waiting.id.slice(0, 8) : null,
      markToolRecoveryNeeded() {
        if (waiting?.state !== "tool_wait") return;
        store.change(scope, owner, db => {
          const current = db.get("attempt", waiting.id);
          if (current?.state === "tool_wait" && current.value.toolRecoveryRequested !== true) {
            db.put("attempt", waiting.id, "tool_wait", { ...current.value, toolRecoveryRequested: true });
          }
        });
      },
      attachReasoning(chat) {
        if (!reasoning.size && !sourceIds.size) return chat;
        const messages = reasoning.size ? chat.messages.map(message => {
          if (message.role !== "assistant" || !message.tool_calls?.length || message.reasoning_opaque) return message;
          const value = reasoning.get(JSON.stringify(message.tool_calls.map(call => call.id).sort()));
          return value ? { ...message, reasoning_opaque: value } : message;
        }) : chat.messages;
        return { ...chat, messages: restoreAntigravityToolIds(messages, sourceIds) };
      },
      resumeCheckpoint(chat) {
        if (!checkpointResume || chat.messages.some(message => message.tool_calls?.some(call => waiting.value.ids.includes(call.id)))) return chat;
        const { proof, attach } = store.view(scope, owner, db => {
          const proof = readToolProof(db, toolKey(waiting.value.ids));
          return { proof, attach: reasoningMatchesModel(db, proof) };
        });
        if (!proof) throw historyUnverified();
        for (const call of proof.issued) {
          verifiedCalls.add(call.id);
          if (call.sourceId) sourceIds.set(call.id, call.sourceId);
        }
        if (attach) reasoning.set(JSON.stringify([...waiting.value.ids].sort()), proof.value);
        return { ...chat, messages: [...chat.messages, ...savedCheckpoint.messages] };
      },
      begin(chat, claim, { atDispatch = false, requestId } = {}) {
        const results = new Map(), waitingIds = new Set(waiting?.state === "tool_wait" ? waiting.value.ids : []);
        const hasNewUserInput = isAntigravityUserInput(contents.at(-1));
        let trailing = true;
        for (let position = chat.messages.length - 1; position >= 0; position--) {
          const message = chat.messages[position];
          if (message.role !== "tool") { trailing = false;continue; }
          const call = message.tool_call_id;
          if (!verifiedCalls.has(call))
            throw continuationError("tool_origin", "CCDX could not verify that this tool was issued by the selected Antigravity conversation.");
          if (results.has(call))
            throw continuationError("tool_result_conflict", "Antigravity reported the same tool result more than once in its history.");
          results.set(call, { id: index("submitted-call", call), content: message.content, position, trailing });
        }
        let idless = false, submitted = [];
        const tail = checkpointTail(contents);
        store.change(scope, owner, db => {
          const attempts = db.getMany("attempt", attemptKeys);
          const refused = sourceRejection(attempts.get(id), "Copilot", dispatchIdentity);
          if (refused) throw refused;
          const previous = priorAttempt(attempts);
          if (previous) throw withPriorRequest(replay(), previous);
          checkRecoveryReplay(db);
          if (legacy?.migration && db.hasHistory()) throw turnChanged();
          const latest = waitingAttempt(db);
          if (latest?.id !== waiting?.id || latest?.state !== waiting?.state) {
            throw withPriorRequest(latest?.state === "sent" && (active.has(latest.id) || dispatchIsAlive(latest) === true) ? stillRunning() : turnChanged(), latest || waiting);
          }
          const previousResults = db.getMany("submitted", [...results.values()].map(result => result.id));
          const staged = latest?.state === "tool_wait" && db.get("checkpoint", latest.id)?.value;
          const pendingResults = new Map((staged?.messages || []).filter(message => message.role === "tool")
            .map(message => [message.tool_call_id, index("tool-result", canonical(parseAntigravityJSON(message.content)))]));
          let receiptBoundary;
          for (const [call, result] of results) {
            const prior = previousResults.get(result.id), fresh = result.trailing || waitingIds.has(call);
          if (historicalReceipts?.has(call) && prior?.state !== "sent")
            throw continuationError("tool_receipt_missing", "CCDX could not verify the submitted result of this earlier Antigravity tool call.");
            if (!prior && !fresh) continue;
            const digest = index("tool-result", canonical(parseAntigravityJSON(result.content)));
            if (pendingResults.has(call) && pendingResults.get(call) !== digest)
              throw continuationError("tool_result_conflict", "Antigravity changed a tool result retained by the checkpoint.");
            if (prior) {
              if (prior.value.digest !== digest)
                throw continuationError("tool_result_conflict", "Antigravity changed an already submitted tool result.");
              if (result.trailing) throw replay();
              if (prior.state === "sent") receiptBoundary ??= result.position;
            } else submitted.push({ id: result.id, digest });
          }
          if (!recovering && ![...waitingIds].every(call => results.has(call))) throw withPriorRequest(unresolved(latest?.id), latest);
          // A verified, previously submitted result identifies a concrete
          // occurrence even when the App replaces the history before it.
          const suffix = hasNewUserInput && receiptBoundary !== undefined
            && verifiedReceiptTail(chat.messages, receiptBoundary, results, previousResults);
          const receiptTail = suffix && ticket(scope, "receipt-tail\0" + suffix);
          const indexed = receiptTail && db.get("attempt-index", receiptTail);
          if (indexed) {
            const earlier = db.get("attempt", indexed.value.id);
            if (!earlier || earlier.state !== "rejected" && !retryUnsent(earlier)) throw withPriorRequest(replay(), earlier);
          }
          const restored = receiptTail && (restoredIds || repeatedPayload) && restoredPrefix(db, contents.length, previousResults);
          if (restored && restored !== digest) {
            const earlier = db.get("attempt", ticket(scope, "canonical\0" + restored));
            if (earlier && earlier.state !== "rejected") throw withPriorRequest(replay(), earlier);
          }
          if (compactedMatches) {
            const rows = legacyHistoryAttempts(db);
            if (!rows || !receiptTail || submitted.length) throw historyUnverified();
            for (const { position, calls, id } of compactedMatches) {
              const match = compactedToolProof(db, rows, position, calls, previousResults);
              if (match?.id !== id || match.shift !== compactedHistoryShift) throw historyUnverified();
            }
            const position = contents.length - 2, reply = contents[position];
            if (reply?.role !== "model" || !reply.parts?.length || reply.parts.some(part => typeof part?.text !== "string")
              || !reply.parts.some(part => !part.thought && part.text.trim())) throw historyUnverified();
            const previous = { position, tails: historyTails(db, position, previousResults) };
            const current = { position: contents.length, tails: historyTails(db, contents.length, previousResults) };
            const state = compactedDispatchStatus(rows, compactedHistoryShift, previous, current);
            if (state === "replay") throw replay();
            if (state !== "new") throw historyUnverified();
          }
          // A definitive source refusal can unwind only this dispatch's changes.
          const previousRows = atDispatch && (latest || claim || results.size || legacy?.migration) ? new Map() : null;
          function remember(kind, record) {
            if (!previousRows) return;
            const key = kind + "\0" + record;
            if (!previousRows.has(key)) previousRows.set(key, { kind, record, before: db.get(kind, record) });
          }
          const put = (kind, record, state, value) => {
            remember(kind, record);
            db.put(kind, record, state, value);
          };
          if (model && !db.get("wire-model", "model")) put("wire-model", "model", "verified", { id: model, ...(upstreamModel ? { upstreamModel } : {}) });
          if (legacy?.migration) put("migration", legacyToolHistory, "verified", { ...legacy.migration, confirmationGuard: true });
          if (latest) {
            put("attempt", latest.id, recovering ? "abandoned" : "complete", latest.value);
            if (staged) { remember("checkpoint", latest.id);db.remove("checkpoint", latest.id); }
            if (recovering) {
              if (latest.value.ids?.some(id => !results.has(id))) {
                const key = toolKey(latest.value.ids);
                if (readToolProof(db, key)) put("tools", key, "abandoned", {});
              }
              if (parallelProof) put("tools", toolKey(parallelProof.issued.map(call => call.id)), "verified", parallelProof);
              const batch = db.get("batch", latest.id);
              if (recovering.commitProofs && batch?.state !== "pending") throw unresolved(latest.id);
              if (batch?.state === "pending") {
                const retained = recovering.keep;
                // Fence a concurrent tool delivery in the same transaction that retires the batch.
                recovering.commitProofs?.(batch.value);
                put("batch", latest.id, retained ? "submitted" : "abandoned", {
                  ...batch.value, calls: null, members: batch.value.members.slice(0, retained),
                  reasoning: retained === batch.value.members.length ? batch.value.reasoning : null,
                });
              }
              if (recovering.cut.through > recovering.cut.from) put("rewrite", id, "verified", recovering.cut);
            }
          }
          idless = claim?.(previousRows ? { ...db, put } : db) === true;
          const replayAllowed=dispatchIdentity&&!recovering&&!submitted.length&&!db.get("attempt",id)?.value.dispatchIdentity;
          db.put("attempt", id, "sent", { checkpoint, fingerprint: digest, canonical: true, tail, at: Date.now(), workerPid: process.pid,
            ...(recovering?.normalTools ? { recoveryToolsLive: true } : {}),
            ...(legacy?.migration || continuingLegacy && recovering ? { legacyRecovery: true,
              ...(recoveryInput ? { recoveryFingerprint: recoveryPrefix(checkpoint) } : {}) } : {}),
            ...(compactedMatches ? { compactedHistoryShift } : {}),
            ...(typeof requestId === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId) ? { requestId } : {}),
            ...(dispatchIdentity ? { awaitingHeaders: trackResponseHeaders, beforeDispatch: !atDispatch, dispatchIdentity, replayAllowed: Boolean(replayAllowed) } : {}) });
          if (receiptTail) put("attempt-index", receiptTail, "verified", { id });
          if (previousRecoveryInput && recovering && savedBoundary !== undefined)
            put("attempt-index", previousRecoveryInput.key, "verified", { id: latest.id });
          if (recoveryInput) put("attempt-index", recoveryInput.key, "verified", { id });
          db.bindAliases(aliases);
          for (const result of submitted) put("submitted", result.id, "sent", { digest: result.digest });
          reversible = previousRows;
        });
        active.add(id);
        return idless;
      },
      dispatched() {
        store.change(scope, owner, db => {
          const current = db.get("attempt", id);
          if (current?.state !== "sent") throw turnChanged();
          db.put("attempt", id, "sent", { ...current.value, beforeDispatch: false });
        });
      },
      headersReceived({ replyNotDelivered = false } = {}) {
        store.change(scope, owner, db => {
          const current = db.get("attempt", id);
          if (current?.state !== "sent") throw turnChanged();
          if (current.value.awaitingHeaders || replyNotDelivered) db.put("attempt", id, "sent", { ...current.value, awaitingHeaders: false,
            ...(replyNotDelivered ? { replyNotDelivered: true } : {}) });
        });
      },
      deliveryLost() {
        store.change(scope, owner, db => {
          const current = db.get("attempt", id);
          if (!current || !["sent", "complete", "tool_wait"].includes(current.state)) return;
          db.put("attempt", id, current.state === "tool_wait" ? "tool_wait" : "unknown",
            { ...current.value, awaitingHeaders: false, replyNotDelivered: true });
        });
      },
      finish(calls, opaque, stage) {
        if (calls.length > 256 || calls.some(call => typeof call.id !== "string" || !call.id || call.id.length > 256))
          throw continuationError("evidence", "Antigravity could not record the complete outbound tool call.");
        let issued = calls;
        const next = store.change(scope, owner, db => {
          const attempt = db.get("attempt", id);
          if (attempt?.state !== "sent") throw turnChanged();
          let issuedOpaque = opaque;
          if (calls.length) {
            const indices = calls.map(call => index("issued-call", call.id));
            const recorded = db.getMany("issued", indices);
            const taken = recorded.size ? calls.filter((_, n) => recorded.has(indices[n])).map(call => call.id) : [];
            const normalized = distinguishAntigravityToolIds(calls, taken, opaque);
            issued = normalized.calls;
            issuedOpaque = normalized.opaque;
            const proof = durableToolTurn(issued, issuedOpaque);
            if (!proof) throw continuationError("evidence", "Antigravity could not record the complete outbound tool call.");
            for (const member of proof.issued) {
              if (normalized.sourceIds?.has(member.id)) member.sourceId = normalized.sourceIds.get(member.id);
            }
            const key = index("call-ids", JSON.stringify(proof.issued.map(call => call.id)));
            const issuedKeys = proof.issued.map(call => index("issued-call", call.id));
            if (normalized.sourceIds && db.getMany("issued", [...normalized.sourceIds.keys()].map(alias => index("issued-call", alias))).size)
              throw continuationError("tool_already_issued", "The model reused an Antigravity tool call ID.");
            for (const issued of issuedKeys) {
              db.put("issued", issued, "verified", { ref: key });
            }
            db.put("tools", key, "verified", proof);
            const payload = index("call-payload", JSON.stringify(proof.issued.map(call => call.payload).sort()));
            const previous = db.get("tool-index", payload);
            db.put("tool-index", payload, "verified", { ref: previous && previous.value.ref !== key ? null : key });
          }
          const next = stage?.(db, id, issued, issuedOpaque);
          db.put("attempt", id, calls.length ? "tool_wait" : "complete",
            { ...attempt.value, ...(calls.length ? { ids: issued.map(call => call.id), finishedAt: Date.now() } : {}) });
          return next;
        });
        if (issued !== calls) issued.forEach((call, n) => { if (call !== calls[n]) calls[n].id = call.id; });
        finished = true;
        return next;
      },
      rejected(status, retryAt) {
        pendingRefusal = status !== 429 && Boolean(dispatchIdentity);
        unwindDispatch({ retryAt, ...(pendingRefusal ? { pendingRefusal: status } : {}) });
      },
      rejectionDelivered() { if (pendingRefusal) acknowledgeRefusal(scope, owner, id, dispatchIdentity); },
      notSent() { unwindDispatch({}); },
      generationFailed() {
        if (!active.has(id) || finished) return;
        store.change(scope, owner, db => {
          const entry = db.get("attempt", id);
          if (entry?.state === "sent") db.put("attempt", id, "unknown",
            { ...entry.value, awaitingHeaders: false, generationFailed: true });
        });
        finished = true;
      },
      end() {
        if (!active.delete(id) || finished) return;
        store.change(scope, owner, db => {
          const entry = db.get("attempt", id);
          if (entry?.state === "sent") db.put("attempt", id, "unknown", entry.value);
        });
      },
    };
    if (!inspectOnly) return prepared;
    const pendingIds = new Set(waiting?.state === "tool_wait" ? waiting.value.ids : []);
    return {
      request: value, legacyProjection: Boolean(legacy), verifyTools, restoreSettledHistory: prepared.restoreSettledHistory, attachReasoning: prepared.attachReasoning,
      allowsUnansweredTool(id) { return pendingIds.has(id) && verifiedCalls.has(id); },
      checkpointChat(chat, compacting) {
        const receipts = chat.messages.filter(message => message.role === "tool");
        if (receipts.length) store.view(scope, owner, db => {
          const keys = receipts.map(message => index("submitted-call", message.tool_call_id));
          const submitted = db.getMany("submitted", keys);
          const stillPending = pendingIds.size && db.get("attempt", waiting.id)?.state === "tool_wait";
          if (new Set(keys).size !== keys.length) throw continuationError("tool_result_conflict", "Antigravity reported the same tool result more than once in its history.");
          for (const [position, message] of receipts.entries()) {
            const receipt = submitted.get(keys[position]);
            const currentResult = stillPending && pendingIds.has(message.tool_call_id) && !receipt;
            if (!verifiedCalls.has(message.tool_call_id) || !currentResult && receipt?.state !== "sent")
              throw continuationError("tool_receipt_missing", "CCDX could not verify the submitted result of this earlier Antigravity tool call.");
            if (!currentResult && receipt.value.digest !== index("tool-result", canonical(parseAntigravityJSON(message.content))))
              throw continuationError("tool_result_conflict", "Antigravity changed an already submitted tool result.");
          }
        });
        if (!pendingIds.size) return { chat };
        const completed = [], pending = [];
        for (const message of chat.messages) {
          const belongs = pendingIds.has(message.tool_call_id) || message.tool_calls?.some(call => pendingIds.has(call.id));
          (belongs ? pending : completed).push(message);
        }
        if (!compacting) return { chat: { ...chat, messages: completed } };
        if ([...pendingIds].some(id => !verifiedCalls.has(id) || !receipts.some(message => message.tool_call_id === id)))
          throw continuationError("checkpoint_pending_tools", "Wait for the issued tools to return their results before compressing this conversation.");
        return { chat: { ...chat, messages: completed }, pending };
      },
      saveCheckpoint(messages) {
        return store.change(scope, owner, db => {
          const current = db.get("attempt", waiting.id);
          if (current?.state !== "tool_wait") throw turnChanged();
          const previous = db.get("checkpoint", waiting.id)?.value;
          if (previous && canonical(previous.messages) !== canonical(messages))
            throw continuationError("tool_result_conflict", "Antigravity changed a tool result retained by the checkpoint.");
          const marker = previous?.marker ?? randomUUID().replaceAll("-", "");
          if (!previous) db.put("checkpoint", waiting.id, "verified", { marker, messages });
          return `\n${checkpointMarkerStart}${marker}-->`;
        });
      },
    };
  }

  return {
    prepare,
    prepareNative,
    scopeForChat(owner, model, groups, { missingAllowed = false, acceptCopilotModel = false } = {}) {
      if (!groups.length) return null;
      const first = groups[0][0], issued = index("issued-call", first.id);
      const candidates = store.issuedScopes(owner, first.id);
      if (!candidates.length && missingAllowed) return null;
      if (candidates.length > 2) throw historyUnverified();
      const matches = candidates.filter(scope => store.view(scope, owner, db => {
        const marker = db.get("wire-model", "model");
        if (marker?.value.id !== model && !(acceptCopilotModel && typeof marker?.value.id === "string" && marker.value.id.startsWith(ANTIGRAVITY_MODEL_PREFIX))) return false;
        return groups.every(calls => {
          const reference = db.get("issued", calls === groups[0] ? issued : index("issued-call", calls[0].id))?.value.ref;
          return reference && matchDurableToolTurn(readToolProof(db, reference), calls) === true;
        });
      }));
      if (matches.length !== 1) throw historyUnverified();
      return matches[0];
    },
    recoveryRows(owner, { legacyOnly = false } = {}) {
      return store.recoveryRows(owner, (record, readScope) => !active.has(record.id) && dispatchIsAlive(record) !== true
        && (!legacyOnly || isLegacyRecoveryAttempt(record, readScope("migration", legacyToolHistory)?.value)), legacyOnly ? legacyToolHistory : null).map(({ record }) => ({
        id: record.id, at: record.value.at, state: record.state === "tool_wait" ? "tool" : record.state === "recovery" ? "ready" : "upstream",
        interrupted: record.state !== "tool_wait" || record.value.replyNotDelivered === true || record.value.toolRecoveryRequested === true,
        ...(record.state === "tool_wait" && record.value.finishedAt ? { waiting_since: record.value.finishedAt } : {}),
      }));
    },
    arm(owner, id, { legacyOnly = false } = {}) {
      if (active.has(id)) throw stillRunning();
      store.arm(owner, id, (record, readScope) => {
        if (legacyOnly && !isLegacyRecoveryAttempt(record, readScope("migration", legacyToolHistory)?.value))
          throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        if (dispatchIsAlive(record) === true) throw stillRunning();
      });
    },
  };
}
