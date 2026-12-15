import {
  applyCopilotResponsesRequestPolicies,
  cloneJson,
  finalizeEncryptedHistoryRebase,
  hasEncryptedResponseState,
  RELEASE_HISTORY_INPUT,
  sanitizeEncryptedReasoningRequest,
} from "./copilot-responses-policy.mjs";
import { debugLog } from "./log.mjs";
import {
  materializeResponseHistory,
  rememberResponseHistoryNode,
  responseHistoryRootId,
} from "./response-history.mjs";
import { enforceResponsesImageLimit, MAX_UPSTREAM_IMAGES } from "./responses-image-limit.mjs";
import { routePlanAffinity, sameRoutePlanAffinity } from "./route-plan.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { httpError } from "./http-errors.mjs";

export {
  finalizeEncryptedHistoryRebase,
  hasEncryptedResponseState,
  isEncryptedContentVerificationError,
  isImageNamespaceCollisionError,
  sanitizeConnectionOwnedReasoningRequest,
  sanitizeEncryptedReasoningRequest,
  sanitizeImageNamespaceCollisionRequest,
} from "./copilot-responses-policy.mjs";
export { openCopilotResponse } from "./copilot-responses-compat.mjs";

const RELEASED_MATERIALIZED_HISTORY = Symbol("released-materialized-history");
const RELEASED_MATERIALIZED_START = Symbol("released-materialized-start");
const HISTORY_PRESSURE_ROOT = Symbol("history-pressure-root");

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
  const pressureRootId = responseHistoryPressureRootId(next);
  const rebased = finalizeEncryptedHistoryRebase(sanitized);
  if (pressureRootId) rebased[HISTORY_PRESSURE_ROOT] = pressureRootId;
  return rebased;
}

export function responseHistoryPressureRootId(reqContext) {
  return reqContext?.[HISTORY_PRESSURE_ROOT] || reqContext?.historyRootId || null;
}

export function setResponseHistoryPressureRoot(reqContext, rootId) {
  if (!reqContext || typeof reqContext !== "object") return;
  if (typeof rootId === "string" && rootId) reqContext[HISTORY_PRESSURE_ROOT] = rootId;
}

export function enforcePreparedResponsesImageLimit(reqContext, {
  assertActive,
  maxImages,
} = {}) {
  if (!Array.isArray(reqContext?.body?.input)) {
    return { total: 0, kept: 0, omitted: 0, duplicates: 0, historicalOmitted: 0, currentOmitted: 0 };
  }
  const limit = Number.isSafeInteger(maxImages) && maxImages > 0
    ? Math.min(maxImages, MAX_UPSTREAM_IMAGES)
    : MAX_UPSTREAM_IMAGES;
  if (limit < MAX_UPSTREAM_IMAGES) reqContext.maxPromptImages = limit;
  if (limit >= MAX_UPSTREAM_IMAGES) {
    return { total: 0, kept: 0, omitted: 0, duplicates: 0, historicalOmitted: 0, currentOmitted: 0 };
  }
  const imageLimit = enforceResponsesImageLimit(reqContext.body.input, {
    assertActive,
    currentInputStart: reqContext.currentInputStart ?? 0,
    maxImages: limit,
    beforeMutate: ({ currentOmitted }) => {
      if (currentOmitted > 0 && Array.isArray(reqContext.historyInputItems)) {
        const cloned = cloneJson(reqContext.historyInputItems);
        reqContext.historyInputItems = cloned;
        if (Object.hasOwn(reqContext, RELEASE_HISTORY_INPUT)) reqContext[RELEASE_HISTORY_INPUT] = cloned;
      }
    },
  });
  if (imageLimit.omitted > 0) {
    debugLog(`responses model image window limit=${limit} total=${imageLimit.total} kept=${imageLimit.kept} omitted=${imageLimit.omitted} duplicates=${imageLimit.duplicates} historical=${imageLimit.historicalOmitted} current=${imageLimit.currentOmitted}`);
  }
  return imageLimit;
}

export function prepareResponsesRequest(reqBody, {
  assertActive,
  copilotBoundary = true,
  historySnapshot,
  maxImages,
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
    ...(Number.isSafeInteger(maxImages) && maxImages > 0 ? { maxImages: Math.min(maxImages, MAX_UPSTREAM_IMAGES) } : {}),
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
  if (expanded && !hasEncryptedResponseState(body.input)) for (const metadata of historyRouteMetadata) metadata.hasOpaque = false;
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
    ...(reqContext.maxPromptImages ? { maxImages: reqContext.maxPromptImages } : {}),
    mutate: true,
    resolveCompaction,
  });
  if (reqContext.maxPromptImages) restored.maxPromptImages = reqContext.maxPromptImages;
  if (reqContext[HISTORY_PRESSURE_ROOT]) restored[HISTORY_PRESSURE_ROOT] = reqContext[HISTORY_PRESSURE_ROOT];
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
    hasOpaque: hasEncryptedResponseState([sourceInputItems, sourceOutputItems]),
    routeAffinity: routePlanAffinity(reqContext.routePlan),
    takeOwnership: reqContext.takeHistoryOwnership,
  });
  if (responseJson.status === "completed" || compacted) {
    try { currentRequestContext()?.onHistoryStored?.(); } catch {}
  }
}
