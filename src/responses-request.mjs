import { applyCopilotResponsesRequestPolicies } from "./copilot-responses-policy.mjs";
import { debugLog } from "./log.mjs";
import {
  materializeResponseHistory,
  rememberResponseHistoryNode,
  responseHistoryRootId,
} from "./response-history.mjs";
import { isResponsesToolOutputItem, readResponsesToolOutputParts } from "./responses-content.mjs";
import { enforceResponsesImageLimit } from "./responses-image-limit.mjs";
import { routePlanAffinity, sameRoutePlanAffinity } from "./route-plan.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { httpError } from "./http-errors.mjs";

export {
  isEncryptedContentVerificationError,
  isImageNamespaceCollisionError,
  sanitizeImageNamespaceCollisionRequest,
} from "./copilot-responses-policy.mjs";

// Compatibility export for consumers that imported this helper before the
// Copilot retry boundary moved into its provider-owned module.
export async function openCopilotResponse(...args) {
  const compatibility = await import("./copilot-responses-compat.mjs");
  return compatibility.openCopilotResponse(...args);
}

function cloneJson(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function responsesInputItems(input, { assertActive, clone = true } = {}) {
  if (input === undefined || input === null) return [];
  if (typeof input === "string") {
    return [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }];
  }
  if (Array.isArray(input)) {
    assertActive?.();
    const items = clone ? cloneJson(input) : input;
    assertActive?.();
    return items;
  }
  assertActive?.();
  const item = clone ? cloneJson(input) : input;
  assertActive?.();
  return [item];
}

export function stripInternalResponsesInputFields(inputItems, { assertActive, resolveCompaction } = {}) {
  if (!Array.isArray(inputItems)) return inputItems;
  for (let index = 0; index < inputItems.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    let item = inputItems[index];
    if (!item || typeof item !== "object") continue;
    if (resolveCompaction && item.type === "compaction") item = inputItems[index] = resolveCompaction(item);
    for (const key of Object.keys(item)) {
      if (key.startsWith("internal_")) delete item[key];
    }
  }
  return inputItems;
}

function responsesOutputItems(output) {
  if (!Array.isArray(output)) return [];
  return output.filter((item) => item && typeof item === "object");
}

function isCompactedResponsesOutput(output) {
  return Array.isArray(output) && output.some((item) => item?.type === "compaction");
}

function isSuccessfulCompactionResponse(response) {
  if (!isCompactedResponsesOutput(response?.output)) return false;
  if (Object.prototype.hasOwnProperty.call(response, "status") && response.status !== "completed") {
    return false;
  }
  return response.object === "response.compaction" || response.status === "completed";
}

function replayableResponsesOutputItems(output) {
  return responsesOutputItems(output);
}

function isEncryptedContentPart(value) {
  return value && typeof value === "object" && value.type === "encrypted_content";
}

const OMIT_ENCRYPTED_CONTENT = Symbol("omit-encrypted-content");
const ENCRYPTED_HISTORY_REBASE = Symbol("encrypted-history-rebase");
const RELEASE_HISTORY_INPUT = Symbol("release-history-input");
const RELEASED_MATERIALIZED_HISTORY = Symbol("released-materialized-history");
const RELEASED_MATERIALIZED_START = Symbol("released-materialized-start");
const HISTORY_PRESSURE_ROOT = Symbol("history-pressure-root");
const ENCRYPTED_TOOL_OUTPUT_MARKER = "[CCDX: encrypted tool output omitted because upstream could not decrypt it.]";

function stripEncryptedReasoningValue(value, state) {
  if (isEncryptedContentPart(value)) {
    state.changed = true;
    return OMIT_ENCRYPTED_CONTENT;
  }

  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const stripped = stripEncryptedReasoningValue(item, state);
      if (stripped !== OMIT_ENCRYPTED_CONTENT) out.push(stripped);
    }
    return out;
  }

  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "encrypted_content") {
      state.changed = true;
      return OMIT_ENCRYPTED_CONTENT;
    }
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "encrypted_content") {
        state.changed = true;
        continue;
      }
      const stripped = stripEncryptedReasoningValue(child, state);
      if (stripped !== OMIT_ENCRYPTED_CONTENT) out[key] = stripped;
    }
    return out;
  }

  return value;
}

function stripEncryptedReasoningInputValue(item, state) {
  // A sealed agent message may contain the entire delegated task. Removing
  // opaque parts would turn a rejected task into an unrelated plaintext ask.
  if (item?.type === "agent_message") return item;
  if (!isResponsesToolOutputItem(item)) {
    const out = stripEncryptedReasoningValue(item, state);
    if (item?.type === "message"
      && Array.isArray(item.content)
      && item.content.length > 0
      && Array.isArray(out?.content)
      && out.content.length === 0) {
      return OMIT_ENCRYPTED_CONTENT;
    }
    return out;
  }
  const hasOutput = Object.prototype.hasOwnProperty.call(item, "output");
  const withoutOutput = { ...item };
  delete withoutOutput.output;
  const out = stripEncryptedReasoningValue(withoutOutput, state);
  if (!hasOutput) return out;
  if (isEncryptedContentPart(item.output)) {
    state.changed = true;
    out.output = ENCRYPTED_TOOL_OUTPUT_MARKER;
    return out;
  }
  out.output = typeof item.output === "string" ? item.output : cloneJson(item.output);
  if (typeof item.output === "string" && !item.output.includes("encrypted_content")) return out;
  const parsed = readResponsesToolOutputParts(out);
  if (parsed) {
    const outputState = { changed: false };
    const parts = stripEncryptedReasoningValue(parsed.parts, outputState);
    if (!outputState.changed) return out;
    state.changed = true;
    if (!parts.length) {
      out.output = ENCRYPTED_TOOL_OUTPUT_MARKER;
      return out;
    }
    parsed.parts.splice(0, parsed.parts.length, ...parts);
    parsed.commit?.();
    return out;
  }
  const output = stripEncryptedReasoningValue(out.output, state);
  out.output = output === OMIT_ENCRYPTED_CONTENT ? ENCRYPTED_TOOL_OUTPUT_MARKER : output;
  return out;
}

function isEncryptedReasoningInputItem(item) {
  if (!item || typeof item !== "object") return false;
  if (["reasoning", "encrypted_content", "compaction"].includes(item.type)) return true;
  const keys = Object.keys(item);
  return keys.length === 1 && keys[0] === "encrypted_content";
}

function responseValueHasOpaqueState(value) {
  if (Array.isArray(value)) return value.some(responseValueHasOpaqueState);
  if (!value || typeof value !== "object") return false;
  if (isEncryptedReasoningInputItem(value)
    || Object.prototype.hasOwnProperty.call(value, "encrypted_content")) {
    return true;
  }
  if (isResponsesToolOutputItem(value) && typeof value.output === "string") {
    const parsed = readResponsesToolOutputParts(value);
    if (parsed?.parts.some(responseValueHasOpaqueState)) return true;
  }
  return Object.values(value).some(responseValueHasOpaqueState);
}

export function hasEncryptedResponseState(value) {
  return responseValueHasOpaqueState(value);
}

// Ownership rejection is ambiguous: compaction may be the only surviving
// memory of earlier turns. Never infer that nearby plaintext replaces it.
export function sanitizeConnectionOwnedReasoningRequest(reqContext) {
  const input = reqContext.body?.input;
  if (!Array.isArray(input)) return null;
  const compactions = input.filter(item => item?.type === "compaction" && item.encrypted_content);
  const reasoning = input.filter(item => item?.type === "reasoning" && item.encrypted_content);
  if (compactions.length) {
    const message = "The request contains encrypted compaction and upstream rejected saved state. Verified local recovery was unavailable; restore the full plaintext conversation history before retrying. CCDX has not modified the original history.";
    throw Object.assign(new Error(message), { statusCode: 400, code: "ccdx_history_rebuild_required",
      jsonBody: { error: { type: "invalid_request_error", code: "ccdx_history_rebuild_required", message,
        recoverable: true, recovery: { action: "restore_plaintext_history", compaction_items: compactions.length, reasoning_items: reasoning.length } } } });
  }
  if (!reasoning.length) return null;
  // Restrict this recovery to unavailable reasoning; visible messages and
  // opaque tool results are left untouched, including call/result pairing.
  const keep = item => !(item?.type === "reasoning" && item.encrypted_content);
  const body = cloneJson(reqContext.body);
  body.input = body.input.filter(keep);
  const historicalRemoved = Number.isFinite(reqContext.currentInputStart)
    ? input.slice(0, reqContext.currentInputStart).filter(item => !keep(item)).length : 0;
  const historyInputItems = Array.isArray(reqContext.historyInputItems)
    ? cloneJson(reqContext.historyInputItems.filter(keep))
    : reqContext.historyInputItems;
  return { ...reqContext, body, inputItems: body.input, historyInputItems,
    currentInputStart: Number.isFinite(reqContext.currentInputStart) ? reqContext.currentInputStart - historicalRemoved : reqContext.currentInputStart,
    ...(historicalRemoved && reqContext.historyParentId ? { [ENCRYPTED_HISTORY_REBASE]: true } : {}),
    [RELEASE_HISTORY_INPUT]: historyInputItems };
}

export function sanitizeEncryptedReasoningRequest(reqContext, { historicalOnly = false } = {}) {
  const state = { changed: false };
  let body = cloneJson(reqContext.body);
  let currentInputStart = reqContext.currentInputStart;
  let historicalInputChanged = false;
  if (Array.isArray(body.input)) {
    const input = [];
    let retainedBeforeCurrent = 0;
    for (let index = 0; index < body.input.length; index += 1) {
      const item = body.input[index];
      const historical = Number.isFinite(currentInputStart) && index < currentInputStart;
      if (historicalOnly && !historical) {
        input.push(item);
        continue;
      }
      if (isEncryptedReasoningInputItem(item)) {
        state.changed = true;
        if (historical) historicalInputChanged = true;
        continue;
      }
      const itemState = { changed: false };
      const stripped = stripEncryptedReasoningInputValue(item, itemState);
      if (stripped !== OMIT_ENCRYPTED_CONTENT) input.push(stripped);
      if (itemState.changed) {
        state.changed = true;
        if (historical) historicalInputChanged = true;
      }
      if (stripped !== OMIT_ENCRYPTED_CONTENT
        && Number.isFinite(currentInputStart)
        && index < currentInputStart) retainedBeforeCurrent += 1;
    }
    body.input = input;
    if (Number.isFinite(currentInputStart)) currentInputStart = retainedBeforeCurrent;
  } else if (!historicalOnly) {
    body = stripEncryptedReasoningValue(body, state);
  }
  if (!state.changed) return null;
  const historyInputItems = historicalOnly
    ? reqContext.historyInputItems
    : Array.isArray(reqContext.historyInputItems)
    ? reqContext.historyInputItems.flatMap((item) => {
      if (isEncryptedReasoningInputItem(item)) return [];
      const stripped = stripEncryptedReasoningInputValue(item, { changed: false });
      return stripped === OMIT_ENCRYPTED_CONTENT ? [] : [stripped];
    })
    : reqContext.historyInputItems;
  const shouldRebaseHistory = historicalInputChanged
    && Number.isFinite(reqContext.currentInputStart)
    && reqContext.historyParentId !== undefined
    && reqContext.historyParentId !== null;
  return {
    ...reqContext,
    ...(shouldRebaseHistory ? { [ENCRYPTED_HISTORY_REBASE]: true } : {}),
    body,
    currentInputStart,
    inputItems: Array.isArray(body.input) ? body.input : reqContext.inputItems,
    historyInputItems,
    [RELEASE_HISTORY_INPUT]: historicalOnly
      ? reqContext[RELEASE_HISTORY_INPUT]
      : historyInputItems,
  };
}

export function finalizeEncryptedHistoryRebase(reqContext) {
  if (!reqContext[ENCRYPTED_HISTORY_REBASE]) return reqContext;
  const finalized = {
    ...reqContext,
    historyParentId: null,
    historyRootId: null,
    historyInputItems: reqContext.body.input,
    inputItems: reqContext.body.input,
  };
  delete finalized[ENCRYPTED_HISTORY_REBASE];
  return finalized;
}

export function applyResponseHistoryRoutePlan(reqContext, routePlan) {
  const next = reqContext;
  next.routePlan = routePlan;
  const context = currentRequestContext();
  if (!next.historyParentId && !context?.historyTransferNamespace && !next.historyRouteMetadata?.length) return next;
  const affinity = routePlanAffinity(routePlan);
  const routeMetadata = next.historyRouteMetadata || [];
  const knownHistory = routeMetadata.length > 0 && routeMetadata.every(metadata => metadata.affinity && affinity);
  const providerChanged = (Boolean(context?.historyTransferNamespace) && !knownHistory)
    || routeMetadata.some(metadata => metadata.affinity && affinity
      && (metadata.affinity.origin !== affinity.origin || metadata.affinity.profile !== affinity.profile));
  if (providerChanged) {
    const input = next.body.input || [];
    if (input.some(item => item?.type !== "reasoning" && hasEncryptedResponseState(item))) {
      const message = "This conversation contains opaque state owned by another provider. Restore complete plaintext history before switching; earlier context was preserved.";
      throw Object.assign(httpError(message, 400), { code: "ccdx_provider_history_rebuild_required", jsonBody: {
        error: { message, type: "invalid_request_error", code: "ccdx_provider_history_rebuild_required", recovery: { action: "restore_plaintext_history" } },
      } });
    }
    const plaintext = input.filter(item => !(item?.type === "reasoning" && item.encrypted_content));
    return { ...next, body: { ...next.body, input: plaintext }, historyParentId: null, historyRootId: null,
      inputItems: plaintext, historyInputItems: plaintext, currentInputStart: 0 };
  }
  if (!next.historyParentId) return next;
  const currentAffinity = routePlanAffinity(routePlan);
  const historyMetadata = next.historyRouteMetadata;
  if (!currentAffinity
    || !Array.isArray(historyMetadata)
    || historyMetadata.length === 0
    || historyMetadata.some((metadata) => metadata.affinity === null)) {
    return next;
  }
  const hasMismatchedOpaqueState = historyMetadata.some((metadata) => (
    metadata.hasOpaque && !sameRoutePlanAffinity(metadata.affinity, currentAffinity)
  ));
  if (!hasMismatchedOpaqueState) {
    return next;
  }

  const sanitized = sanitizeEncryptedReasoningRequest(next, { historicalOnly: true });
  if (!sanitized) return next;
  sanitized.routePlan = routePlan;
  const historyRootId = next.historyRootId;
  const rebased = finalizeEncryptedHistoryRebase(sanitized);
  if (historyRootId) rebased[HISTORY_PRESSURE_ROOT] = historyRootId;
  return rebased;
}

export function responseHistoryPressureRootId(reqContext) {
  return reqContext?.[HISTORY_PRESSURE_ROOT] || reqContext?.historyRootId || null;
}

export function prepareResponsesRequest(reqBody, {
  assertActive,
  copilotBoundary = true,
  historySnapshot,
  mutate = false,
  resolveCompaction,
} = {}) {
  assertActive?.();
  const body = mutate ? reqBody : cloneJson(reqBody);
  assertActive?.();
  // body is already an owned clone unless the caller explicitly allows mutation.
  const currentInputItems = responsesInputItems(body.input, { assertActive, clone: false });
  const currentInputRefs = new Set(
    currentInputItems.filter((item) => item && typeof item === "object"),
  );
  const previousId = body.previous_response_id;
  let historyItems = [];
  let historyRootId = null;
  const historyRouteMetadata = [];

  if (previousId !== undefined && previousId !== null) {
    if (historySnapshot) {
      if (historySnapshot.responseId !== previousId) {
        throw new TypeError("Response history snapshot does not match previous_response_id");
      }
      historyItems = historySnapshot.materialize({
        assertActive,
        routeMetadata: historyRouteMetadata,
      });
      historyRootId = historySnapshot.rootId;
    } else {
      historyItems = materializeResponseHistory(previousId, {
        assertActive,
        routeMetadata: historyRouteMetadata,
      });
      historyRootId = responseHistoryRootId(previousId);
    }
    body.input = [...historyItems, ...currentInputItems];
  } else {
    body.input = currentInputItems;
  }

  let historyInputItems = currentInputItems;
  const imageLimit = enforceResponsesImageLimit(body.input, {
    assertActive,
    currentInputStart: historyItems.length,
    beforeMutate: ({ currentOmitted }) => {
      if (currentOmitted > 0) historyInputItems = cloneJson(currentInputItems);
    },
  });
  if (imageLimit.omitted > 0) {
    debugLog(`responses image window total=${imageLimit.total} kept=${imageLimit.kept} omitted=${imageLimit.omitted} duplicates=${imageLimit.duplicates} historical=${imageLimit.historicalOmitted} current=${imageLimit.currentOmitted}`);
  }

  delete body.previous_response_id;
  delete body.store;
  // Preserve the historical helper contract for embedders. Runtime handlers
  // pass copilotBoundary:false and apply the policy only after selecting a
  // concrete Copilot RoutePlan.
  if (copilotBoundary) applyCopilotResponsesRequestPolicies(body);
  let expanded = false;
  const resolve = resolveCompaction ? item => {
    const next = resolveCompaction(item);if (next !== item) { expanded = true;if (currentInputRefs.delete(item)) currentInputRefs.add(next); }return next;
  } : undefined;
  stripInternalResponsesInputFields(body.input, { assertActive, resolveCompaction: resolve });
  // The first pass already covers shared current items. Only an independent
  // pre-adaptation snapshot needs another pass.
  if (historyInputItems !== currentInputItems) stripInternalResponsesInputFields(historyInputItems, { assertActive, resolveCompaction: resolve });
  if (expanded && !responseValueHasOpaqueState(body.input)) for (const metadata of historyRouteMetadata) metadata.hasOpaque = false;
  assertActive?.();
  const retainedCurrentInputStart = body.input.findIndex((item) => currentInputRefs.has(item));

  return {
    body,
    inputItems: body.input,
    currentInputStart: retainedCurrentInputStart < 0 ? body.input.length : retainedCurrentInputStart,
    historyParentId: previousId ?? null,
    historyRootId,
    historyRouteMetadata,
    historyInputItems,
    ...(previousId !== undefined && previousId !== null
      ? { [RELEASE_HISTORY_INPUT]: historyInputItems }
      : {}),
    takeHistoryOwnership: mutate,
  };
}

export function dropMaterializedResponseHistory(reqContext) {
  const releaseInput = reqContext?.[RELEASE_HISTORY_INPUT];
  if (!Array.isArray(releaseInput)) return false;
  reqContext[RELEASED_MATERIALIZED_START] = reqContext.currentInputStart;
  reqContext.body = { ...reqContext.body, input: releaseInput };
  reqContext.inputItems = releaseInput;
  delete reqContext[RELEASE_HISTORY_INPUT];
  reqContext[RELEASED_MATERIALIZED_HISTORY] = true;
  reqContext.currentInputStart = 0;
  return true;
}

export function restoreMaterializedResponseHistoryForRetry(reqContext, { assertActive, historySnapshot, resolveCompaction } = {}) {
  assertActive?.();
  if (!reqContext?.[RELEASED_MATERIALIZED_HISTORY]) return reqContext;
  if (!reqContext.historyParentId) {
    if (!Array.isArray(reqContext.historyInputItems)) return reqContext;
    const restored = {
      ...reqContext,
      body: { ...reqContext.body, input: cloneJson(reqContext.historyInputItems) },
      inputItems: reqContext.historyInputItems,
      currentInputStart: reqContext[RELEASED_MATERIALIZED_START] ?? 0,
    };
    delete restored[RELEASED_MATERIALIZED_HISTORY];
    delete restored[RELEASED_MATERIALIZED_START];
    return restored;
  }
  const body = cloneJson(reqContext.body);
  body.previous_response_id = reqContext.historyParentId;
  body.input = cloneJson(reqContext.historyInputItems || reqContext.body.input);
  let restored = prepareResponsesRequest(body, {
    assertActive,
    copilotBoundary: false,
    historySnapshot,
    mutate: true,
    resolveCompaction,
  });
  restored.surface = reqContext.surface;
  restored.privacyRestore = reqContext.privacyRestore;
  restored.protectCompactionResult = reqContext.protectCompactionResult;
  if (reqContext.routePlan) {
    restored = applyResponseHistoryRoutePlan(restored, reqContext.routePlan);
  }
  return restored;
}

export function rememberResponseHistory(reqContext, responseJson) {
  if (!responseJson?.id || !Array.isArray(reqContext?.historyInputItems || reqContext?.inputItems)) return;
  const compacted = isSuccessfulCompactionResponse(responseJson);
  const sourceInputItems = compacted ? [] : reqContext.historyInputItems || reqContext.inputItems;
  const sourceOutputItems = compacted
    ? replayableResponsesOutputItems(responseJson.output)
    : responsesOutputItems(responseJson.output);
  rememberResponseHistoryNode({
    id: responseJson.id,
    parentId: compacted ? null : reqContext.historyParentId,
    inputItems: sourceInputItems,
    outputItems: sourceOutputItems,
    hasOpaque: responseValueHasOpaqueState([sourceInputItems, sourceOutputItems]),
    routeAffinity: routePlanAffinity(reqContext.routePlan),
    takeOwnership: reqContext.takeHistoryOwnership,
  });
  if (responseJson.status === "completed" || compacted) {
    try { currentRequestContext()?.onHistoryStored?.(); } catch {}
  }
}
