import { createHash, randomUUID } from "node:crypto";
import { continuationError } from "./antigravity-continuation-store.mjs";
import {
  compatibleOpaqueReasoningModel,
  durableToolIds,
  durableToolPayloads,
  matchDurableToolTurn,
} from "./antigravity-opaque-reasoning.mjs";
import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import {
  canonicalAntigravityJSON as canonical,
  restoreSettledToolGroups,
  restoreSubmittedToolIds,
} from "./antigravity-history.mjs";
import { restoreAntigravityToolIds } from "./antigravity-tool-ids.mjs";
import { legacyHistoryAttempts, matchCompactedToolAttempt } from "./antigravity-legacy-history.mjs";
import { historyUnverified, turnChanged } from "./antigravity-continuation-errors.mjs";
import {
  appendHistoryDigest,
  CHECKPOINT_MARKER_START,
  historyDigest,
  isAntigravityUserInput,
} from "./antigravity-continuation-digest.mjs";

export function restoreVerifiedSettledToolHistory(request, { store, scope, owner, waiting, index, readToolProof }, boundaries) {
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
  }, boundaries);
}

export function createToolProofSession({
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
}) {
  const reasoning = new Map();
  const inspected = new WeakMap();
  const verifiedCalls = new Set();
  const sourceIds = new Map();
  let historicalToolAnchors;
  let historicalReceipts;
  let verifiedToolGroups;
  let verifiedPayloads;
  let omittedIds;
  let repeatedPayload = false;
  let compactedAttempts;
  let compactedMatches;
  let compactedHistoryShift;
  let restoredDigest;
  let restoredPosition = 0;
  let restoredIds = false;
  let wireModelLoaded = false;
  let wireModel;
  let prefetchedTools;

  const waitingParts = waiting?.state === "tool_wait" && contents[boundary]?.parts;

  const hasOmittedIds = () => omittedIds ??= contents.some(item => Array.isArray(item?.parts) && item.parts.some(part =>
    part?.functionCall && !part.functionCall.id || part?.functionResponse && !part.functionResponse.id));

  function restorePair(db, position, group, submitted) {
    const restored = restoreSubmittedToolIds(contents[position], contents[position + 1], group, ids => {
      const keys = ids.map(id => index("submitted-call", id));
      const rows = submitted ?? db.getMany("submitted", keys);
      return new Map(ids.flatMap((id, i) => {
        const row = rows.get(keys[i]);
        return row?.state === "sent" ? [[id, row.value.digest]] : [];
      }));
    }, value => index("tool-result", canonical(value)));
    if (restored && !submitted) {
      for (const call of group.calls) {
        (historicalReceipts ??= new Set()).add(call.id || group.recovered.get(call));
      }
    }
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
        restoredDigest.update(tape.itemCanonical(restoredPosition)).update("\0");
        restoredPosition++;
      }
    }
    return restoredIds ? restoredDigest.copy().digest("hex") : null;
  }

  function historyTails(db, end, submitted) {
    const start = end - 3;
    if (start < 0) return new Set();
    const tail = contents.slice(start, end);
    const digests = new Set([tape.sliceDigest(start, end)]);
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
        if (item?.role === "model" && Array.isArray(item.parts) && item.parts.some(part => part?.functionCall)) {
          checkpoints.push(position);
        }
      }
      const prefixes = tape.digests(checkpoints);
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

  function readWireModel(db) {
    if (!wireModelLoaded) {
      wireModel = db.get("wire-model", "model")?.value ?? null;
      wireModelLoaded = true;
    }
    return wireModel;
  }

  function reasoningMatchesModel(db, proof) {
    if (!proof?.value) return false;
    if (!upstreamModel) return true;
    if (proof.model) return compatibleOpaqueReasoningModel(proof.model, upstreamModel, allowFamily);
    const marker = wireModelLoaded ? wireModel : readWireModel(db);
    if (marker?.upstreamModel) return compatibleOpaqueReasoningModel(marker.upstreamModel, upstreamModel, allowFamily);
    if (marker?.id) return !model || compatibleOpaqueReasoningModel(marker.id, model, allowFamily);
    return !previousModel || !model || compatibleOpaqueReasoningModel(previousModel, model, allowFamily);
  }

  function prefetchToolProofs(extraKey) {
    if (prefetchedTools) return;
    const keys = new Set();
    if (extraKey) keys.add(extraKey);
    for (const item of contents) {
      if (item?.role !== "model" || !Array.isArray(item.parts) || item.parts === parallelParts) continue;
      const calls = item.parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
      const ids = calls.length ? durableToolIds(calls) : null;
      if (ids) keys.add(index("call-ids", ids));
    }
    prefetchedTools = new Map();
    if (!keys.size) return;
    store.view(scope, owner, db => {
      readWireModel(db);
      const rows = db.getMany("tools", [...keys]);
      for (const key of keys) {
        const row = rows.get(key);
        prefetchedTools.set(key, row?.state === "verified" ? row.value : null);
      }
    });
  }

  function recordVerifiedTools(db, parts, calls, proof, fromHistory, verifiedBatch) {
    const tools = matchDurableToolTurn(proof, calls);
    if (tools) {
      if (hasOmittedIds()) {
        (verifiedToolGroups ??= new WeakMap()).set(parts, { calls, recovered: tools });
        if (!repeatedPayload) {
          const payload = proof.issued.length === 1
            ? proof.issued[0].payload
            : JSON.stringify(proof.issued.map(call => call.payload).sort());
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
      if (reasoningMatchesModel(db, proof)) {
        reasoning.set(JSON.stringify(proof.issued.map(call => call.id).sort()), proof.value);
      }
    }
    if (!tools && verifiedBatch) for (const call of calls) verifiedCalls.add(call.id);
    return tools || verifiedBatch || null;
  }

  function verifyTools(parts, verifiedBatch = false) {
    if (inspected.has(parts)) return inspected.get(parts);
    const calls = parts.flatMap(part => part?.functionCall ? [part.functionCall] : []);
    if (!calls.length) {
      inspected.set(parts, null);
      return null;
    }
    const ids = durableToolIds(calls);
    let match;
    if (parts !== parallelParts && ids) {
      const key = index("call-ids", ids);
      prefetchToolProofs(key);
      if (prefetchedTools.has(key)) {
        match = recordVerifiedTools(null, parts, calls, prefetchedTools.get(key), false, verifiedBatch);
      }
    }
    if (match === undefined) {
      match = store.view(scope, owner, db => {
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
        return recordVerifiedTools(db, parts, calls, proof, fromHistory, verifiedBatch);
      });
    }
    inspected.set(parts, match);
    return match;
  }

  function restoreSettledHistory(request) {
    return restoreVerifiedSettledToolHistory(request, { store, scope, owner, waiting, index, readToolProof });
  }

  function attachReasoning(chat) {
    if (!reasoning.size && !sourceIds.size) return chat;
    let changed = false;
    const messages = reasoning.size ? chat.messages.map(message => {
      if (message.role !== "assistant" || !message.tool_calls?.length || message.reasoning_opaque) return message;
      const value = reasoning.get(JSON.stringify(message.tool_calls.map(call => call.id).sort()));
      if (!value) return message;
      changed = true;
      return { ...message, reasoning_opaque: value };
    }) : chat.messages;
    const restored = restoreAntigravityToolIds(messages, sourceIds);
    if (!changed && restored === chat.messages) return chat;
    return { ...chat, messages: restored };
  }

  function resumeCheckpoint(chat) {
    if (!checkpointResume || chat.messages.some(message => message.tool_calls?.some(call => waiting.value.ids.includes(call.id)))) {
      return chat;
    }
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
  }

  return {
    verifiedCalls,
    verifyTools,
    restoredPrefix,
    historyTails,
    compactedToolProof,
    restoreSettledHistory,
    attachReasoning,
    resumeCheckpoint,
    getState: () => ({
      historicalReceipts,
      restoredIds,
      repeatedPayload,
      compactedMatches,
      compactedHistoryShift,
    }),
  };
}

export function createInspectOnlyContinuation({
  store,
  scope,
  owner,
  waiting,
  request,
  legacyProjection,
  toolSession,
  index,
  toolResultDigest,
}) {
  const { verifiedCalls, verifyTools, restoreSettledHistory, attachReasoning } = toolSession;
  const pendingIds = new Set(waiting?.state === "tool_wait" ? waiting.value.ids : []);
  const digestResult = toolResultDigest || (content => {
    let parsed;
    try { parsed = parseAntigravityJSON(content); } catch {}
    return index("tool-result", canonical(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { output: content }));
  });
  return {
    request,
    legacyProjection,
    verifyTools,
    restoreSettledHistory,
    attachReasoning,
    allowsUnansweredTool(id) { return pendingIds.has(id) && verifiedCalls.has(id); },
    checkpointChat(chat, compacting) {
      const receipts = chat.messages.filter(message => message.role === "tool");
      if (receipts.length) {
        store.view(scope, owner, db => {
          const keys = receipts.map(message => index("submitted-call", message.tool_call_id));
          const submitted = db.getMany("submitted", keys);
          const stillPending = pendingIds.size && db.get("attempt", waiting.id)?.state === "tool_wait";
          if (new Set(keys).size !== keys.length) {
            throw continuationError("tool_result_conflict", "Antigravity reported the same tool result more than once in its history.");
          }
          for (const [position, message] of receipts.entries()) {
            const receipt = submitted.get(keys[position]);
            const currentResult = stillPending && pendingIds.has(message.tool_call_id) && !receipt;
            if (!verifiedCalls.has(message.tool_call_id) || !currentResult && receipt?.state !== "sent") {
              throw continuationError("tool_receipt_missing", "CCDX could not verify the submitted result of this earlier Antigravity tool call.");
            }
            if (!currentResult && receipt.value.digest !== digestResult(message.content)) {
              throw continuationError("tool_result_conflict", "Antigravity changed an already submitted tool result.");
            }
          }
        });
      }
      if (!pendingIds.size) return { chat };
      const completed = [], pending = [];
      for (const message of chat.messages) {
        const belongs = pendingIds.has(message.tool_call_id) || message.tool_calls?.some(call => pendingIds.has(call.id));
        (belongs ? pending : completed).push(message);
      }
      if (!compacting) return { chat: { ...chat, messages: completed } };
      if ([...pendingIds].some(id => !verifiedCalls.has(id) || !receipts.some(message => message.tool_call_id === id))) {
        throw continuationError("checkpoint_pending_tools", "Wait for the issued tools to return their results before compressing this conversation.");
      }
      return { chat: { ...chat, messages: completed }, pending };
    },
    saveCheckpoint(messages) {
      return store.change(scope, owner, db => {
        const current = db.get("attempt", waiting.id);
        if (current?.state !== "tool_wait") throw turnChanged();
        const previous = db.get("checkpoint", waiting.id)?.value;
        if (previous && canonical(previous.messages) !== canonical(messages)) {
          throw continuationError("tool_result_conflict", "Antigravity changed a tool result retained by the checkpoint.");
        }
        const marker = previous?.marker ?? randomUUID().replaceAll("-", "");
        if (!previous) db.put("checkpoint", waiting.id, "verified", { marker, messages });
        return `\n${CHECKPOINT_MARKER_START}${marker}-->`;
      });
    },
  };
}
