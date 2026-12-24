import { createHash } from "node:crypto";
import { continuationError, STALE_RECOVERY_AGE_MS } from "./antigravity-continuation-store.mjs";
import { durableToolTurn, matchDurableToolTurn } from "./antigravity-opaque-reasoning.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { canonicalAntigravityJSON as canonical, hasAntigravityToolHistory } from "./antigravity-history.mjs";
import { distinguishAntigravityToolIds } from "./antigravity-tool-ids.mjs";
import { inspectParallelInterruption, projectParallelToolResults } from "./antigravity-parallel-recovery.mjs";
import { legacyHistoryAttempts, compactedDispatchStatus } from "./antigravity-legacy-history.mjs";
import { ANTIGRAVITY_MODEL_PREFIX } from "./antigravity-models.mjs";
import {
  CONTINUATION_BLOCKERS,
  CONTINUATION_WORKER_INSTANCE,
  dispatchIsAlive,
  headerBusy,
  headerTimeout,
  historyUnverified,
  isAntigravitySourceRejection,
  legacyRecoveryPending,
  newMessageRequired,
  previousGenerationFailure,
  replay,
  sourceRejection,
  stillRunning,
  turnChanged,
  undeliveredReply,
  unresolved,
  unresolvedUnmatched,
  withPriorRequest,
} from "./antigravity-continuation-errors.mjs";
import {
  antigravityHistoryDigests,
  appendedSystemMessageCandidates,
  appendsAntigravityUserMessage,
  applySplitSystemMessage,
  checkpointTail,
  compactedBoundary,
  createHistoryDigestTape,
  durableRecoveryCut,
  historyDigest,
  historyDigestTape,
  isAntigravityUserInput,
  LEGACY_TOOL_HISTORY,
  locateRecoveryCut,
  nativeUserRequest,
  prepareAntigravityCopilotHistory,
  readCheckpointMarker,
  recoverLegacyToolHistory,
  recoveryHistoryDigests,
  recoveryInputStart,
  verifiedReceiptTail,
} from "./antigravity-continuation-digest.mjs";
import { createNativeContinuationPreparer } from "./antigravity-continuation-native.mjs";
import { createInspectOnlyContinuation, createToolProofSession, restoreVerifiedSettledToolHistory } from "./antigravity-continuation-tools.mjs";

export {
  isAntigravitySourceRejection,
  isAntigravityUserInput,
  antigravityHistoryDigests,
  prepareAntigravityCopilotHistory,
  appendsAntigravityUserMessage,
};

export const DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES = 2;
const MAX_ANTIGRAVITY_ZERO_DELIVERY_RETRIES = 5;

export function parseAntigravityZeroDeliveryRetries(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && value <= MAX_ANTIGRAVITY_ZERO_DELIVERY_RETRIES
      ? value
      : DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_ANTIGRAVITY_ZERO_DELIVERY_RETRIES) return parsed;
  }
  return DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES;
}

const MAX_TOOL_RESULT_DIGEST_CACHE = 2048;
const INLINE_TOOL_RESULT_KEY_MAX_CHARS = 2048;

const isLegacyRecoveryAttempt = (attempt, migration) => Boolean(attempt &&
  (attempt.value.legacyRecovery === true || migration && migration.confirmationGuard !== true));

function recoveryActivityAt(record, scopeAccessed = null) {
  let latest = null;
  for (const candidate of [
    record?.value?.armedAt,
    record?.value?.toolRecoveryRequestedAt,
    record?.value?.finishedAt,
    record?.value?.at,
  ]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && (latest === null || candidate > latest)) {
      latest = candidate;
    }
  }
  if (latest !== null) return latest;
  return typeof scopeAccessed === "number" && Number.isFinite(scopeAccessed) ? scopeAccessed : null;
}

function canonicalToolResultContent(content) {
  let parsed;
  try { parsed = parseAntigravityJSON(content); } catch {}
  return canonical(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { output: content });
}

function awaitingHeadersError(attempt, active, now = Date.now) {
  if (!attempt?.value.awaitingHeaders || attempt.state !== "unknown" && attempt.state !== "sent") return null;
  return withPriorRequest(
    active.has(attempt.id) || dispatchIsAlive(attempt, { now }) === true ? headerBusy() : headerTimeout(attempt.value.preHeaderFailure),
    attempt,
  );
}

function throwExistingAttemptError(existing, active, now = Date.now) {
  if (existing.value.generationFailed) throw previousGenerationFailure(existing);
  if (existing.value.replyNotDelivered && ["unknown", "tool_wait"].includes(existing.state)) {
    throw withPriorRequest(undeliveredReply(), existing);
  }
  const preHeader = awaitingHeadersError(existing, active, now);
  if (preHeader) throw preHeader;
  if (existing.state === "unknown" || existing.state === "recovery") throw withPriorRequest(newMessageRequired(), existing);
  if (existing.state === "sent") {
    throw withPriorRequest(dispatchIsAlive(existing, { now }) === true || active.has(existing.id) ? stillRunning() : newMessageRequired(), existing);
  }
  throw withPriorRequest(replay(), existing);
}

export function createAntigravityContinuation(store, { allowFamily = false, zeroDeliveryRetries = DEFAULT_ANTIGRAVITY_ZERO_DELIVERY_RETRIES, now = Date.now } = {}) {
  const zeroDeliveryRetryCap = parseAntigravityZeroDeliveryRetries(zeroDeliveryRetries);
  const active = new Set();
  const toolResultDigestCache = new Map();
  const staleCountCache = new Map();
  const ticket = (scope, fingerprint) => store.fingerprint("attempt", scope + "\0" + fingerprint);
  const index = (name, value) => store.fingerprint(name, value);
  const toolKey = ids => index("call-ids", JSON.stringify([...ids].sort()));

  function toolResultDigest(content) {
    if (typeof content !== "string") return index("tool-result", canonicalToolResultContent(content));
    const cacheKey = content.length <= INLINE_TOOL_RESULT_KEY_MAX_CHARS
      ? "s:" + content
      : "h:" + createHash("sha256").update(content, "utf16le").digest("base64");
    const cached = toolResultDigestCache.get(cacheKey);
    if (cached !== undefined) {
      toolResultDigestCache.delete(cacheKey);
      toolResultDigestCache.set(cacheKey, cached);
      return cached;
    }
    const digest = index("tool-result", canonicalToolResultContent(content));
    if (toolResultDigestCache.size >= MAX_TOOL_RESULT_DIGEST_CACHE) {
      toolResultDigestCache.delete(toolResultDigestCache.keys().next().value);
    }
    toolResultDigestCache.set(cacheKey, digest);
    return digest;
  }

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

  const prepareNative = createNativeContinuationPreparer({ store, active, ticket, acknowledgeRefusal, now });

  function loadLegacyState(scope, owner, history, { legacyRecovery, codeAssist, inspectOnly }) {
    const containsTools = legacyRecovery && hasAntigravityToolHistory(history.contents);
    if (!legacyRecovery || (!containsTools && inspectOnly)) return null;
    return store.view(scope, owner, db => {
      const saved = db.get("migration", LEGACY_TOOL_HISTORY)?.value;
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
  }

  function resolveRecoveryPlan({
    scope,
    owner,
    request,
    contents,
    boundaries,
    tape,
    checkpoint,
    checkpointInput,
    rawDigestTape,
    legacy,
    legacyState,
    waiting,
    rewrites,
    batch,
    savedCheckpoint,
    recoveryInput,
    inspectOnly,
    allowInterruption,
    codeAssist,
    allowUnframedRecoveryTools,
  }) {
    const running = dispatchIsAlive(waiting, { now });
    const unconfirmed = waiting?.state === "unknown" || waiting?.state === "sent" && running !== true && !active.has(waiting.id);
    const continuingLegacy = !inspectOnly && isLegacyRecoveryAttempt(waiting, legacyState?.saved);
    const canRecover = !inspectOnly && allowInterruption && unconfirmed;
    const manualRecovery = !inspectOnly && waiting?.state === "recovery";
    const locations = rewrites.map(({ value: cut }) => cut.through);
    if (manualRecovery || canRecover || waiting?.state === "tool_wait") locations.push(waiting.value.checkpoint);
    const canonicalPrefixes = tape.digests(locations);
    let recoveryPrefixes;
    const recoveryPrefix = position => (recoveryPrefixes ??= recoveryHistoryDigests(contents, [...locations, checkpoint], tape)).get(position);
    const legacyLocations = [
      ...rewrites.map(row => row.value).filter(cut => !cut.canonical).map(cut => cut.through),
      ...(waiting && !waiting.value.canonical ? [waiting.value.checkpoint] : []),
    ];
    const legacyPrefixes = legacyLocations.length ? rawDigestTape().digests(legacyLocations) : new Map();

    function positions(from, through, proof) {
      const split = proof.splitSystemMessage ? { splitSystemMessage: proof.splitSystemMessage } : {};
      if (canonicalPrefixes.get(through) === proof.fingerprint) return { from, through, parallel: proof.parallel, coalesced: proof.coalesced, ...split };
      if (codeAssist && proof.recoveryFingerprint && recoveryPrefix(through) === proof.recoveryFingerprint) {
        return { from, through, parallel: proof.parallel, coalesced: proof.coalesced, ...split };
      }
      if (!proof.canonical && legacyPrefixes.get(through) === proof.fingerprint) {
        return { from: boundaries[from], through: boundaries[through] };
      }
      return null;
    }

    let locatedCuts;
    const locateCuts = () => locatedCuts ??= rewrites.map(({ id: cutId, value: cut }) => {
      const exact = positions(cut.from, cut.through, cut);
      if (exact) return exact;
      // Older records can use the recovery attempt's existing tail only
      // when it authenticates the whole removed segment and the new input.
      const window = cut.window ?? (cut.canonical && store.view(scope, owner, db => {
        const savedAttempt = db.get("attempt", cutId)?.value;
        const span = cut.through - cut.from + 1;
        if (savedAttempt?.canonical && savedAttempt.checkpoint === cut.through + 1 && savedAttempt.tail?.count >= span) {
          return { before: savedAttempt.tail.count - span, digest: savedAttempt.tail.digest };
        }
      }));
      const located = locateRecoveryCut(contents, cut, window, tape);
      return located && { ...located, coalesced: cut.coalesced };
    }).filter(Boolean);

    const project = extra => {
      const cuts = extra ? [...locateCuts(), extra] : [...locateCuts()];
      if (!cuts.length) return contents;
      const projected = contents.slice();
      let next = contents.length, containingCut;
      for (const cut of cuts.sort((a, b) => b.through - a.through || a.from - b.from)) {
        if (cut.through > next) {
          if (!cut.parallel && !cut.splitSystemMessage && containingCut?.coalesced && cut.from >= next) continue;
          throw historyUnverified();
        }
        let replacement;
        if (cut.splitSystemMessage) {
          const split = applySplitSystemMessage(contents[cut.from], cut.splitSystemMessage);
          if (!split) throw historyUnverified();
          replacement = [split.strippedItem, { role: "user", parts: [{ text: split.systemMessage }] }];
        } else {
          replacement = projectParallelToolResults(contents, cut.from, cut.parallel);
        }
        projected.splice(cut.from, cut.through - cut.from, ...replacement);
        next = cut.from;
        containingCut = cut;
      }
      return projected;
    };

    const recoveryRequest = cut => ({
      ...request,
      contents: project(cut),
      tools: [],
      toolConfig: { functionCallingConfig: { mode: "NONE" } },
    });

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
          : awaitingHeadersError(waiting, active, now) ?? withPriorRequest(newMessageRequired(), waiting);
      }
      throw withPriorRequest(legacyRecoveryPending(waiting.id), waiting);
    }
    if (waiting?.value.generationFailed && previousRecoveryInput && !newRecoveryInput) {
      throw previousGenerationFailure(waiting);
    }
    if ((manualRecovery || canRecover && noToolIssued) && previousRecoveryInput && !newRecoveryInput) {
      throw waiting.value.replyNotDelivered ? withPriorRequest(undeliveredReply(), waiting)
        : awaitingHeadersError(waiting, active, now) ?? withPriorRequest(newMessageRequired(), waiting);
    }

    let boundary = savedBoundary ?? (newRecoveryInput ? confirmedCut?.through : undefined);
    let verifiedBoundary = savedBoundary;
    if (boundary === undefined && (waiting?.state === "tool_wait" || newUserInput && allowInterruption && (manualRecovery || canRecover))) {
      const proof = waiting.value.ids?.length && store.view(scope, owner, db => db.get("batch", waiting.id) ? null
        : readToolProof(db, toolKey(waiting.value.ids)));
      boundary = compactedBoundary(contents, through, waiting.value, proof, tape);
    }
    if (boundary === undefined && newUserInput && codeAssist && !legacy && noToolIssued && waiting.value.replyNotDelivered
      && (manualRecovery || canRecover)) {
      // Reopening can turn a settled parallel batch into alternating single pairs.
      // Require the original checkpoint after regrouping or restoring verified receipts.
      const indices = [0];
      const grouped = restoreVerifiedSettledToolHistory({ contents }, { store, scope, owner, waiting, index, readToolProof }, indices).contents;
      const groupedTape = grouped === contents ? tape : createHistoryDigestTape(grouped);
      if (grouped !== contents) {
        const tail = compactedBoundary(grouped, grouped.length - 1, waiting.value, null, groupedTape);
        boundary = indices[tail];
      }
      const end = waiting.value.checkpoint;
      const position = grouped === contents ? end : indices[end];
      if (boundary === undefined && position !== undefined && end < grouped.length) {
        let fingerprint = groupedTape.digestAt(end);
        if (fingerprint !== waiting.value.fingerprint && grouped.slice(0, end).some(item => Array.isArray(item?.parts) && item.parts.some(part =>
          part?.functionCall && !part.functionCall.id || part?.functionResponse && !part.functionResponse.id))) {
          const proof = createToolProofSession({ store, scope, owner, contents: grouped, tape: groupedTape, waiting,
            ticket, index, toolKey, readToolProof });
          for (const item of grouped.slice(0, end)) if (item?.role === "model" && Array.isArray(item.parts)) proof.verifyTools(item.parts);
          fingerprint = store.view(scope, owner, db => proof.restoredPrefix(db, end));
        }
        if (fingerprint === waiting.value.fingerprint) {
          boundary = position;
          verifiedBoundary = position;
        }
      }
    }
    let appendedSystemMessage;
    if (boundary === undefined && newUserInput && codeAssist && !legacy && noToolIssued && !batch
      && (manualRecovery || canRecover)) {
      const verifyStrippedReceipts = strippedItem => store.view(scope, owner, db => {
        const responses = strippedItem.parts.map(part => part?.functionResponse).filter(Boolean);
        if (!responses.length || responses.length !== strippedItem.parts.length) return false;
        const identified = responses.filter(response => typeof response.id === "string" && response.id);
        if (!identified.length) return true;
        const ids = identified.map(response => index("submitted-call", response.id));
        const receipts = db.getMany("submitted", ids);
        return identified.every((response, n) => {
          const receipt = receipts.get(ids[n]);
          return receipt?.state === "sent" && receipt.value.digest === index("tool-result", canonical(response.response));
        });
      });
      const end = waiting.value.checkpoint;
      if (end > 0 && end <= through) {
        for (const candidate of appendedSystemMessageCandidates(contents[end - 1])) {
          if (tape.digestWithReplacedLast(end, candidate.strippedItem) === waiting.value.fingerprint
            && verifyStrippedReceipts(candidate.strippedItem)) {
            boundary = end;
            verifiedBoundary = end;
            appendedSystemMessage = { at: end - 1, spec: candidate.spec };
            break;
          }
        }
      }
      if (boundary === undefined && waiting.value.tail?.count > 0) {
        const { count, digest: tailDigest } = waiting.value.tail;
        const matches = [];
        for (let at = count; at <= through && at < waiting.value.checkpoint; at++) {
          for (const candidate of appendedSystemMessageCandidates(contents[at - 1])) {
            if (tape.sliceDigestWithReplacedLast(at - count, at, candidate.strippedItem) === tailDigest
              && verifyStrippedReceipts(candidate.strippedItem)) {
              matches.push({ at, spec: candidate.spec });
              break;
            }
          }
          if (matches.length > 1) break;
        }
        if (matches.length === 1) {
          boundary = matches[0].at;
          appendedSystemMessage = { at: matches[0].at - 1, spec: matches[0].spec };
        }
      }
    }
    const effectivePriorInputAt = authoredRecovery && (verifiedBoundary ?? (confirmedCut && waiting.value.checkpoint));
    const effectivePreviousRecoveryInput = verifiedBoundary === savedBoundary
      ? previousRecoveryInput
      : (effectivePriorInputAt > 0 && authoredRecoveryInput(contents, effectivePriorInputAt - 1));
    const effectiveNewRecoveryInput = verifiedBoundary === savedBoundary
      ? newRecoveryInput
      : Boolean(effectivePreviousRecoveryInput && recoveryInput && recoveryInput.position >= effectivePriorInputAt
        && recoveryInput.key !== effectivePreviousRecoveryInput.key);
    const effectiveFramedNewTurn = verifiedBoundary === savedBoundary
      ? framedNewTurn
      : Boolean(recoveryInput && verifiedBoundary !== undefined && recoveryInput.position >= verifiedBoundary
        && (!effectivePreviousRecoveryInput || recoveryInput.key !== effectivePreviousRecoveryInput.key));
    if (verifiedBoundary !== undefined && savedBoundary === undefined
      && (manualRecovery || canRecover && noToolIssued)
      && effectivePreviousRecoveryInput && !effectiveNewRecoveryInput) {
      throw waiting.value.replyNotDelivered ? withPriorRequest(undeliveredReply(), waiting)
        : awaitingHeadersError(waiting, active, now) ?? withPriorRequest(newMessageRequired(), waiting);
    }

    let confirmedToolPrefix;
    if (boundary === undefined && newUserInput && codeAssist && !legacy && noToolIssued && manualRecovery
      && waiting.value.replyNotDelivered && !batch && recoveryInput?.position >= waiting.value.checkpoint) {
      const start = waiting.value.checkpoint - 2;
      const [issued, returned] = contents.slice(start, start + 2);
      const calls = issued?.role === "model" && Array.isArray(issued.parts) && issued.parts.map(part => part?.functionCall);
      const results = returned?.role === "user" && Array.isArray(returned.parts) && returned.parts.map(part => part?.functionResponse);
      if (start > 0 && calls?.length && results?.length === calls.length
        && calls.every(call => typeof call?.id === "string" && call.id)
        && results.every(result => typeof result?.id === "string" && result.id)) {
        const fingerprint = tape.digestAt(start);
        const previousId = ticket(scope, "canonical\0" + fingerprint);
        const returnedById = new Map(results.map(result => [result.id, result.name]));
        if (returnedById.size === calls.length && calls.every(call => returnedById.get(call.id) === call.name)) {
          const matches = db => {
            const previous = db.get("attempt", previousId);
            if (previous?.state !== "complete" || previous.value.canonical !== true || previous.value.checkpoint !== start
              || previous.value.fingerprint !== fingerprint || !previous.value.ids?.length) return false;
            const proof = readToolProof(db, toolKey(previous.value.ids));
            if (!matchDurableToolTurn(proof, calls)) return false;
            const ids = proof.issued.map(call => index("submitted-call", call.id));
            const receipts = db.getMany("submitted", ids);
            return ids.every(id => receipts.get(id)?.state === "sent");
          };
          // Explicit recovery can leave the last settled tool group out. Never
          // adopt a changed result or resume tool execution from that group.
          if (store.view(scope, owner, matches)) {
            boundary = start;
            confirmedToolPrefix = matches;
          }
        }
      }
    }

    const userInterrupted = boundary !== undefined && through >= boundary && newUserInput;
    const inputStart = userInterrupted ? recoveryInputStart(contents, boundary, through) : through;
    const recoveryCut = from => {
      const cut = durableRecoveryCut(contents, from, Math.max(from, inputStart), tape);
      if (authoredRecovery && newRecoveryInput) {
        cut.recoveryFingerprint = recoveryPrefix(cut.through)
          ?? recoveryHistoryDigests(contents, [cut.through], tape).get(cut.through);
      }
      return cut;
    };

    let recovering;
    let value = legacy?.initial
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
        parallelParts = value.contents[value.contents.length - (contents.length - cut.through) - 2]?.parts;
      }
    }
    if (manualRecovery || canRecover) {
      if (!userInterrupted) {
        throw newUserInput && boundary === undefined ? withPriorRequest(historyUnverified(), waiting)
          : waiting.value.replyNotDelivered ? withPriorRequest(undeliveredReply(), waiting)
          : awaitingHeadersError(waiting, active, now) ?? withPriorRequest(newMessageRequired(), waiting);
      }
      if (!recovering) {
        const known = batch?.results.length || 0;
        const keep = contents.length >= boundary + known * 2 + 1 ? known : 0;
        // A dispatched text-only recovery proves identity, not a confirmed reply.
        // Keep the existing cut's start only when the whole old request is proved.
        let from = appendedSystemMessage ? appendedSystemMessage.at : boundary + keep * 2, coalesced = false, legacyTextOnly = false;
        if (!appendedSystemMessage && newRecoveryInput && savedBoundary !== undefined && !keep) {
          const prior = rewrites.find(row => row.id === waiting.id)?.value;
          if (prior?.canonical && !prior.parallel && !prior.splitSystemMessage && prior.through <= previousRecoveryInput.position
            && positions(prior.from, prior.through, prior)
            && contents.slice(prior.through, boundary).every(isAntigravityUserInput)) {
            from = prior.from;
            coalesced = true;
            legacyTextOnly = prior.coalesced === true && waiting.value.recoveryToolsLive !== true;
            // Older writers left only user inputs between a previous cut and this one.
            for (const earlier of [...locateCuts()].sort((a, b) => b.through - a.through)) {
              if (earlier.through > from || earlier.through === earlier.from) continue;
              if (earlier.parallel || earlier.splitSystemMessage || !contents.slice(earlier.through, from).every(isAntigravityUserInput)) break;
              from = earlier.from;
            }
          }
        }
        const cut = recoveryCut(from);
        if (appendedSystemMessage) cut.splitSystemMessage = appendedSystemMessage.spec;
        if (coalesced) cut.coalesced = true;
        // Explicit generation failures and canonical non-legacy interruptions
        // without issued tool calls never sent a tool to Antigravity. A verified
        // coalesced legacy cut also proves the previous attempt was text-only.
        const normalTools = (waiting.value.generationFailed || legacyTextOnly || noToolIssued) && verifiedBoundary !== undefined
          && !waiting.value.ids?.length && !keep && !batch
          && (effectiveNewRecoveryInput || noToolIssued && effectiveFramedNewTurn || allowUnframedRecoveryTools && !effectivePreviousRecoveryInput);
        recovering = { id: waiting.id, cut, keep, normalTools,
          toolMayHaveRun: Boolean(confirmedToolPrefix || waiting.value.ids?.length), confirmedToolPrefix };
        value = normalTools ? { ...request, contents: project(cut) } : recoveryRequest(cut);
      }
    } else {
      if (!inspectOnly && waiting && waiting.state !== "tool_wait") {
        throw withPriorRequest(running === true || active.has(waiting.id) ? stillRunning() : unresolved(waiting.id), waiting);
      }
      if (!recovering && rewrites.length) value.contents = project();
    }

    return {
      boundary,
      checkpointResume,
      continuingLegacy,
      previousRecoveryInput: effectivePreviousRecoveryInput,
      savedBoundary: verifiedBoundary,
      recoveryPrefix,
      parallelProof,
      parallelParts,
      recovering,
      value,
      interruptionHistory: waiting?.state === "tool_wait" ? { contents, recoveryRequest } : null,
    };
  }

  function collectSubmittedToolResults(messages, verifiedCalls) {
    const results = new Map();
    let trailing = true;
    for (let position = messages.length - 1; position >= 0; position--) {
      const message = messages[position];
      if (message.role !== "tool") { trailing = false; continue; }
      const call = message.tool_call_id;
      if (!verifiedCalls.has(call)) {
        throw continuationError("tool_origin", "CCDX could not verify that this tool was issued by the selected Antigravity conversation.");
      }
      if (results.has(call)) {
        throw continuationError("tool_result_conflict", "Antigravity reported the same tool result more than once in its history.");
      }
      results.set(call, { id: index("submitted-call", call), content: message.content, position, trailing });
    }
    return results;
  }

  function prepare(scope, owner, request, aliases = [], allowInterruption = false, dispatchIdentity,
    { trackResponseHeaders = Boolean(dispatchIdentity), history, previousDispatchKey, inspectOnly = false, legacyRecovery = false,
      codeAssist = false, allowUnframedRecoveryTools = !codeAssist, model, upstreamModel, previousModel } = {}) {
    if (!Array.isArray(request.contents)) return { request };
    const raw = request.contents;
    history ??= prepareAntigravityCopilotHistory(raw);
    const legacyState = loadLegacyState(scope, owner, history, { legacyRecovery, codeAssist, inspectOnly });

    const legacy = legacyState?.projection;
    const checkpointInput = readCheckpointMarker(legacy?.history ?? history);
    const { contents, boundaries, digest } = checkpointInput.history;
    const tape = historyDigestTape(checkpointInput.history) ?? createHistoryDigestTape(contents);
    const checkpoint = contents.length;
    const id = ticket(scope, "canonical\0" + digest);
    const recoveryInput = codeAssist && !inspectOnly ? authoredRecoveryInput(contents, checkpoint - 1) : null;
    const legacyId = ticket(scope, digest);
    const rawDiffers = raw.length !== contents.length || raw.some((item, i) => item?.role !== contents[i]?.role);
    let rawTape;
    const rawDigestTape = () => rawTape ??= createHistoryDigestTape(raw, { cacheKey: scope, cacheGroup: "raw" });
    const rawLegacy = rawDiffers ? ticket(scope, rawDigestTape().digestAt(raw.length)) : null;
    const attemptKeys = rawLegacy ? [id, legacyId, rawLegacy] : [id, legacyId];

    const retryUnsent = row => dispatchIdentity && row?.value.dispatchIdentity === dispatchIdentity
      && row.value.beforeDispatch && row.value.replayAllowed && attemptKeys.includes(row.id) && !active.has(row.id)
      && (row.state === "unknown" || row.state === "sent" && dispatchIsAlive(row, { now }) === false);

    function checkRecoveryReplay(db) {
      const indexed = recoveryInput && db.get("attempt-index", recoveryInput.key);
      if (!indexed) return;
      const earlier = db.get("attempt", indexed.value.id);
      if (!earlier || earlier.state !== "rejected" && !retryUnsent(earlier)) {
        throw earlier?.value.generationFailed ? previousGenerationFailure(earlier)
          : earlier?.value.replyNotDelivered && ["unknown", "tool_wait"].includes(earlier.state) ? withPriorRequest(undeliveredReply(), earlier)
          : awaitingHeadersError(earlier, active, now) ?? withPriorRequest(replay(), earlier);
      }
    }

    const waitingAttempt = db => db.list("attempt", CONTINUATION_BLOCKERS).findLast(row => !retryUnsent(row));
    const priorAttempt = attempts => attemptKeys.map(key => attempts.get(key)).find(row => row && row.state !== "rejected" && !retryUnsent(row));

    const { existing, waiting, rewrites, batch, refused, refusedKey, savedCheckpoint } = store.view(scope, owner, db => {
      if (inspectOnly) return { waiting: waitingAttempt(db), rewrites: db.list("rewrite") };
      const attempts = db.getMany("attempt", attemptKeys);
      const current = attempts.get(id);
      const refused = sourceRejection(current, "Copilot", dispatchIdentity)
        || (current?.state === "rejected" && current.value.pendingRefusal && previousDispatchKey
          ? sourceRejection(current, "Copilot", previousDispatchKey()) : null);
      if (refused) return { refused, refusedKey: current.value.dispatchIdentity };
      const existing = priorAttempt(attempts);
      if (!existing) checkRecoveryReplay(db);
      const waiting = waitingAttempt(db);
      return {
        existing,
        waiting,
        rewrites: db.list("rewrite"),
        batch: waiting?.state === "recovery" ? db.get("batch", waiting.id)?.value : null,
        savedCheckpoint: waiting?.state === "tool_wait" ? db.get("checkpoint", waiting.id)?.value : null,
      };
    });

    if (refused) {
      if (refused.statusCode !== 429) acknowledgeRefusal(scope, owner, id, refusedKey);
      throw refused;
    }
    if (existing) throwExistingAttemptError(existing, active, now);

    const plan = resolveRecoveryPlan({
      scope, owner, request, contents, boundaries, tape, checkpoint, checkpointInput, rawDigestTape,
      legacy, legacyState, waiting, rewrites, batch, savedCheckpoint, recoveryInput,
      inspectOnly, allowInterruption, codeAssist, allowUnframedRecoveryTools,
    });
    const {
      boundary, checkpointResume, continuingLegacy, previousRecoveryInput,
      savedBoundary, recoveryPrefix, parallelProof, parallelParts, value,
    } = plan;
    let { recovering, interruptionHistory } = plan;
    const toolSession = createToolProofSession({
      store,
      scope,
      owner,
      contents,
      tape,
      waiting,
      boundary,
      checkpointResume,
      savedCheckpoint,
      parallelProof,
      parallelParts,
      ticket,
      index,
      toolKey,
      readToolProof,
      allowFamily,
      model,
      upstreamModel,
      previousModel,
    });
    const {
      verifiedCalls,
      verifyTools,
      restoredPrefix,
      historyTails,
      compactedToolProof,
      restoreSettledHistory,
      attachReasoning,
      resumeCheckpoint,
      getState,
    } = toolSession;

    if (inspectOnly) {
      return createInspectOnlyContinuation({
        store,
        scope,
        owner,
        waiting,
        request: value,
        legacyProjection: Boolean(legacy),
        toolSession,
        index,
        toolResultDigest,
      });
    }

    let finished = false, pendingRefusal = false, reversible;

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
      finished = true;
      reversible = null;
    }

    return {
      id,
      request: value,
      recovering,
      legacyProjection: Boolean(legacy),
      verifyTools,
      turn: { count: checkpoint, digest },
      legacyHistory: value.contents === contents ? { contents: raw, boundaries } : null,
      anchor: {
        start: value.contents.length,
        prefix: value.contents === contents ? digest : historyDigest(value.contents),
        canonical: true,
        get tail() {
          return value.contents === contents ? checkpointTail(contents, historyDigest, tape) : checkpointTail(value.contents);
        },
      },
      interruptSerialBatch({ fromItem, ...decision }) {
        if (!interruptionHistory || decision.id !== waiting.id) throw unresolved(waiting?.id);
        const historyList = interruptionHistory.contents;
        const from = historyList.indexOf(fromItem), end = historyList.length - 1;
        if (from < 0 || from > end || !isAntigravityUserInput(historyList[end])) throw unresolved(waiting.id);
        const cut = durableRecoveryCut(historyList, from, recoveryInputStart(historyList, from, end), tape);
        this.recovering = recovering = { ...decision, cut };
        return interruptionHistory.recoveryRequest(cut);
      },
      releaseHistory() {
        interruptionHistory = this.legacyHistory = null;
      },
      restoreSettledHistory,
      recoveryCode() { return !finished && active.has(id) ? id.slice(0, 8) : null; },
      waitingRecoveryCode: waiting?.state === "tool_wait" && boundary !== undefined ? waiting.id.slice(0, 8) : null,
      markToolRecoveryNeeded() {
        if (waiting?.state !== "tool_wait") return;
        store.change(scope, owner, db => {
          const current = db.get("attempt", waiting.id);
          if (current?.state === "tool_wait") {
            const requestedAt = now();
            if (current.value.toolRecoveryRequested !== true || !Number.isFinite(current.value.toolRecoveryRequestedAt) || requestedAt - current.value.toolRecoveryRequestedAt >= 60_000) {
              db.put("attempt", waiting.id, "tool_wait", {
                ...current.value,
                toolRecoveryRequested: true,
                toolRecoveryRequestedAt: requestedAt,
              });
            }
          }
        });
      },
      attachReasoning,
      resumeCheckpoint,
      begin(chat, claim, { atDispatch = false, requestId } = {}) {
        const results = collectSubmittedToolResults(chat.messages, verifiedCalls);
        const waitingIds = new Set(waiting?.state === "tool_wait" ? waiting.value.ids : []);
        const hasNewUserInput = isAntigravityUserInput(contents.at(-1));
        const { historicalReceipts, restoredIds, repeatedPayload, compactedMatches, compactedHistoryShift } = getState();
        let idless = false, submitted = [];
        const tail = checkpointTail(contents, historyDigest, tape);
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
            throw withPriorRequest(latest?.state === "sent" && (active.has(latest.id) || dispatchIsAlive(latest, { now }) === true) ? stillRunning() : turnChanged(), latest || waiting);
          }
          if (recovering?.confirmedToolPrefix && !recovering.confirmedToolPrefix(db)) throw turnChanged();
          const previousResults = db.getMany("submitted", [...results.values()].map(result => result.id));
          const staged = latest?.state === "tool_wait" && db.get("checkpoint", latest.id)?.value;
          const pendingResults = new Map((staged?.messages || []).filter(message => message.role === "tool")
            .map(message => [message.tool_call_id, toolResultDigest(message.content)]));
          let receiptBoundary;
          for (const [call, result] of results) {
            const prior = previousResults.get(result.id), fresh = result.trailing || waitingIds.has(call);
            if (historicalReceipts?.has(call) && prior?.state !== "sent") {
              throw continuationError("tool_receipt_missing", "CCDX could not verify the submitted result of this earlier Antigravity tool call.");
            }
            if (!prior && !fresh) continue;
            const resultDigest = toolResultDigest(result.content);
            if (pendingResults.has(call) && pendingResults.get(call) !== resultDigest) {
              throw continuationError("tool_result_conflict", "Antigravity changed a tool result retained by the checkpoint.");
            }
            if (prior) {
              if (prior.value.digest !== resultDigest) {
                throw continuationError("tool_result_conflict", "Antigravity changed an already submitted tool result.");
              }
              if (result.trailing) throw replay();
              if (prior.state === "sent") receiptBoundary ??= result.position;
            } else {
              submitted.push({ id: result.id, digest: resultDigest });
            }
          }
          if (!recovering && ![...waitingIds].every(call => results.has(call))) {
            throw withPriorRequest(boundary !== undefined ? unresolved(latest?.id) : unresolvedUnmatched(), latest);
          }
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
            for (const { position, calls, id: matchId } of compactedMatches) {
              const match = compactedToolProof(db, rows, position, calls, previousResults);
              if (match?.id !== matchId || match.shift !== compactedHistoryShift) throw historyUnverified();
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
          const put = (kind, record, state, val) => {
            remember(kind, record);
            db.put(kind, record, state, val);
          };
          if (model && !db.get("wire-model", "model")) {
            put("wire-model", "model", "verified", { id: model, ...(upstreamModel ? { upstreamModel } : {}) });
          }
          if (legacy?.migration) {
            put("migration", LEGACY_TOOL_HISTORY, "verified", { ...legacy.migration, confirmationGuard: true });
          }
          if (latest) {
            put("attempt", latest.id, recovering ? "abandoned" : "complete", latest.value);
            if (staged) { remember("checkpoint", latest.id); db.remove("checkpoint", latest.id); }
            if (recovering) {
              if (latest.value.ids?.some(callId => !results.has(callId))) {
                const key = toolKey(latest.value.ids);
                const proof = readToolProof(db, key);
                if (proof) put("tools", key, "abandoned", { issued: proof.issued, fingerprint: proof.fingerprint });
              }
              if (parallelProof) put("tools", toolKey(parallelProof.issued.map(call => call.id)), "verified", parallelProof);
              const savedBatch = db.get("batch", latest.id);
              if (recovering.commitProofs && savedBatch?.state !== "pending") throw unresolved(latest.id);
              if (savedBatch?.state === "pending") {
                const retained = recovering.keep;
                // Fence a concurrent tool delivery in the same transaction that retires the batch.
                recovering.commitProofs?.(savedBatch.value);
                put("batch", latest.id, retained ? "submitted" : "abandoned", {
                  ...savedBatch.value,
                  calls: null,
                  members: savedBatch.value.members.slice(0, retained),
                  reasoning: retained === savedBatch.value.members.length ? savedBatch.value.reasoning : null,
                });
              }
              if (recovering.cut.through > recovering.cut.from) put("rewrite", id, "verified", recovering.cut);
            }
          }
          idless = claim?.(previousRows ? { ...db, put } : db) === true;
          const currentAttempt = attempts.get(id);
          const priorZeroDeliveryRetries = currentAttempt?.state === "rejected"
            && Number.isSafeInteger(currentAttempt.value?.zeroDeliveryRetries)
            && currentAttempt.value.zeroDeliveryRetries > 0
            ? currentAttempt.value.zeroDeliveryRetries
            : 0;
          const replayAllowed = dispatchIdentity && !recovering && !submitted.length && !currentAttempt?.value.dispatchIdentity;
          db.put("attempt", id, "sent", {
            checkpoint,
            fingerprint: digest,
            canonical: true,
            tail,
            at: now(),
            workerPid: process.pid,
            workerInstance: CONTINUATION_WORKER_INSTANCE,
            ...(priorZeroDeliveryRetries > 0 ? { zeroDeliveryRetries: priorZeroDeliveryRetries } : {}),
            ...(recovering?.normalTools ? { recoveryToolsLive: true } : {}),
            ...(legacy?.migration || continuingLegacy && recovering ? {
              legacyRecovery: true,
              ...(recoveryInput ? { recoveryFingerprint: recoveryPrefix(checkpoint) } : {}),
            } : {}),
            ...(compactedMatches ? { compactedHistoryShift } : {}),
            ...(typeof requestId === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId) ? { requestId } : {}),
            ...(trackResponseHeaders ? { awaitingHeaders: true } : {}),
            ...(dispatchIdentity ? { beforeDispatch: !atDispatch, dispatchIdentity, replayAllowed: Boolean(replayAllowed) } : {}),
          });
          if (receiptTail) put("attempt-index", receiptTail, "verified", { id });
          if (previousRecoveryInput && recovering && savedBoundary !== undefined) {
            put("attempt-index", previousRecoveryInput.key, "verified", { id: latest.id });
          }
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
          if (current.value.awaitingHeaders || replyNotDelivered) {
            db.put("attempt", id, "sent", {
              ...current.value,
              awaitingHeaders: false,
              ...(replyNotDelivered ? { replyNotDelivered: true } : {}),
            });
          }
        });
      },
      deliveryLost() {
        store.change(scope, owner, db => {
          const current = db.get("attempt", id);
          if (!current || !["sent", "complete", "tool_wait"].includes(current.state)) return;
          db.put("attempt", id, current.state === "tool_wait" ? "tool_wait" : "unknown", {
            ...current.value,
            awaitingHeaders: false,
            replyNotDelivered: true,
          });
        });
      },
      finish(calls, opaque, stage) {
        if (calls.length > 256 || calls.some(call => typeof call.id !== "string" || !call.id || call.id.length > 256)) {
          throw continuationError("evidence", "Antigravity could not record the complete outbound tool call.");
        }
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
            if (normalized.sourceIds && db.getMany("issued", [...normalized.sourceIds.keys()].map(alias => index("issued-call", alias))).size) {
              throw continuationError("tool_already_issued", "The model reused an Antigravity tool call ID.");
            }
            for (const issuedKey of issuedKeys) {
              db.put("issued", issuedKey, "verified", { ref: key });
            }
            db.put("tools", key, "verified", proof);
            const payload = index("call-payload", JSON.stringify(proof.issued.map(call => call.payload).sort()));
            const previous = db.get("tool-index", payload);
            db.put("tool-index", payload, "verified", { ref: previous && previous.value.ref !== key ? null : key });
          }
          const staged = stage?.(db, id, issued, issuedOpaque);
          db.put("attempt", id, calls.length ? "tool_wait" : "complete", {
            ...attempt.value,
            ...(calls.length ? { ids: issued.map(call => call.id), finishedAt: now() } : {}),
          });
          return staged;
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
      zeroDeliveryTransportFailed({ maxRetries = zeroDeliveryRetryCap } = {}) {
        const cap = Number.isSafeInteger(maxRetries) && maxRetries > 0 ? maxRetries : 0;
        if (!cap || finished || !active.has(id)) return false;
        const unwound = store.change(scope, owner, db => {
          const attempt = db.get("attempt", id);
          if (attempt?.state !== "sent") return false;
          const prior = Number.isSafeInteger(attempt.value?.zeroDeliveryRetries) && attempt.value.zeroDeliveryRetries > 0
            ? attempt.value.zeroDeliveryRetries
            : 0;
          if (prior >= cap) return false;
          for (const { kind, record, before } of reversible?.values() || []) {
            if (before) db.put(kind, record, before.state, before.value);
            else db.remove(kind, record);
          }
          db.put("attempt", id, "rejected", {
            ...attempt.value,
            awaitingHeaders: false,
            zeroDeliveryRetries: prior + 1,
          });
          return true;
        });
        if (!unwound) return false;
        finished = true;
        reversible = null;
        return true;
      },
      generationFailed() {
        if (!active.has(id) || finished) return false;
        let recorded = false;
        store.change(scope, owner, db => {
          const entry = db.get("attempt", id);
          if (entry?.state === "sent") {
            db.put("attempt", id, "unknown", { ...entry.value, awaitingHeaders: false, generationFailed: true });
            recorded = true;
          }
        });
        finished = true;
        return recorded;
      },
      end({ preHeaderFailure } = {}) {
        if (!active.delete(id) || finished) return;
        store.change(scope, owner, db => {
          const entry = db.get("attempt", id);
          if (entry?.state === "sent") {
            db.put("attempt", id, "unknown", {
              ...entry.value,
              ...(entry.value.awaitingHeaders && preHeaderFailure ? { preHeaderFailure } : {}),
            });
          }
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
        if (marker?.value.id !== model && !(acceptCopilotModel && typeof marker?.value.id === "string" && marker.value.id.startsWith(ANTIGRAVITY_MODEL_PREFIX))) {
          return false;
        }
        return groups.every(calls => {
          const reference = db.get("issued", calls === groups[0] ? issued : index("issued-call", calls[0].id))?.value.ref;
          const row = reference && db.get("tools", reference);
          const proof = row && (row.state === "verified" || row.state === "abandoned") ? row.value : null;
          return reference && matchDurableToolTurn(proof, calls) === true;
        });
      }));
      if (matches.length !== 1) throw historyUnverified();
      return matches[0];
    },
    recoveryRows(owner, { legacyOnly = false, staleAgeMs = STALE_RECOVERY_AGE_MS } = {}) {
      const currentTime = now();
      return store.recoveryRows(owner, (record, readScope) => !active.has(record.id) && dispatchIsAlive(record, { now }) !== true
        && (!legacyOnly || isLegacyRecoveryAttempt(record, readScope("migration", LEGACY_TOOL_HISTORY)?.value)), legacyOnly ? LEGACY_TOOL_HISTORY : null)
        .map(({ record, accessed }) => {
          const activityAt = recoveryActivityAt(record, accessed);
          const stale = activityAt !== null && currentTime - activityAt >= staleAgeMs;
          return {
            id: record.id,
            at: record.value.at,
            state: record.state === "tool_wait" ? "tool" : record.state === "recovery" ? "ready" : "upstream",
            interrupted: record.state !== "tool_wait" || record.value.replyNotDelivered === true || record.value.toolRecoveryRequested === true,
            stale,
            ...(record.state === "tool_wait" && record.value.finishedAt ? { waiting_since: record.value.finishedAt } : {}),
          };
        });
    },
    countStaleRecoveries(owner, { legacyOnly = false, staleAgeMs = STALE_RECOVERY_AGE_MS } = {}) {
      const currentTime = now();
      const versionBefore = typeof store.readVersion === "function" ? store.readVersion() : null;
      const cacheKey = `${owner}\0${legacyOnly ? 1 : 0}\0${staleAgeMs}`;
      const cached = versionBefore !== null ? staleCountCache.get(cacheKey) : undefined;
      if (cached && cached.version === versionBefore && currentTime >= cached.at && currentTime < cached.validUntil) {
        return cached.count;
      }
      let validUntil = Infinity;
      let cacheable = versionBefore !== null;
      const count = store.countStaleRecoveries(owner, (record, readScope, accessed) => {
        if (active.has(record.id) || dispatchIsAlive(record, { now }) === true) {
          cacheable = false;
          return false;
        }
        if (legacyOnly && !isLegacyRecoveryAttempt(record, readScope("migration", LEGACY_TOOL_HISTORY)?.value)) return false;
        const activityAt = recoveryActivityAt(record, accessed);
        if (activityAt === null) return false;
        const staleAt = activityAt + staleAgeMs;
        if (currentTime >= staleAt) return true;
        if (staleAt < validUntil) validUntil = staleAt;
        return false;
      }, legacyOnly ? LEGACY_TOOL_HISTORY : null);
      const versionAfter = cacheable && typeof store.readVersion === "function" ? store.readVersion() : null;
      if (cacheable && versionAfter !== null && versionAfter === versionBefore) {
        if (staleCountCache.size >= 16) staleCountCache.clear();
        staleCountCache.set(cacheKey, { version: versionBefore, at: currentTime, validUntil, count });
      } else {
        staleCountCache.delete(cacheKey);
      }
      return count;
    },
    arm(owner, id, { legacyOnly = false } = {}) {
      if (active.has(id)) throw stillRunning();
      store.arm(owner, id, (record, readScope) => {
        if (legacyOnly && !isLegacyRecoveryAttempt(record, readScope("migration", LEGACY_TOOL_HISTORY)?.value)) {
          throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        }
        if (dispatchIsAlive(record, { now }) === true) throw stillRunning();
      });
    },
    dismiss(owner, id, { legacyOnly = false } = {}) {
      if (active.has(id)) throw stillRunning();
      store.dismiss(owner, id, (record, readScope) => {
        if (legacyOnly && !isLegacyRecoveryAttempt(record, readScope("migration", LEGACY_TOOL_HISTORY)?.value)) {
          throw continuationError("recovery_expired", "This Antigravity recovery is no longer available.");
        }
        if (dispatchIsAlive(record, { now }) === true) throw stillRunning();
      });
    },
    dismissStale(owner, { legacyOnly = false, staleAgeMs = STALE_RECOVERY_AGE_MS } = {}) {
      const currentTime = now();
      return store.dismissStale(owner, (record, readScope, accessed) => {
        if (active.has(record.id) || dispatchIsAlive(record, { now }) === true) return false;
        if (legacyOnly && !isLegacyRecoveryAttempt(record, readScope("migration", LEGACY_TOOL_HISTORY)?.value)) return false;
        const activityAt = recoveryActivityAt(record, accessed);
        return activityAt !== null && currentTime - activityAt >= staleAgeMs;
      }, legacyOnly ? LEGACY_TOOL_HISTORY : null);
    },
  };
}
