import { prepareResponsesPayload, resolveMaxUpstreamBodyBytes } from "./image-optimization.mjs";
import {
  enforceResponsesPayloadByteBudget,
  resolveResponsesHistoricalBoundary,
  trimResponsesHistoricalImages,
  trimResponsesHistoryToByteBudget,
} from "./responses-byte-budget.mjs";
import { responsesToChat } from "./responses-bridge.mjs";
import { readResponsesImagePart, readResponsesToolOutputParts } from "./responses-content.mjs";
import { withChatStreamUsage } from "./stream-contract.mjs";
import { markRequestObservation, measureRequestStage } from "./stream-performance.mjs";

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, Number.MAX_SAFE_INTEGER) : fallback;
}

function configuredBodyLimit(payloadOptions, useSavedLimit) {
  const explicit = positiveInt(payloadOptions?.maxBytes, 0);
  if (explicit > 0) return explicit;
  return resolveMaxUpstreamBodyBytes({
    env: payloadOptions.env,
    home: payloadOptions.home,
    useSavedLimit,
  });
}

function jsonPayload(value, assertActive) {
  return measureRequestStage("serialization", () => {
    assertActive?.();
    const bodyText = JSON.stringify(value);
    assertActive?.();
    return { bodyText, bodyBytes: Buffer.byteLength(bodyText) };
  });
}

function chatRequest(responsesBody, stream, reasoningEfforts, cacheSupport, flattenSystemText, audioSupport) {
  const chatReq = responsesToChat(responsesBody, { reasoningEfforts, cacheSupport, audioSupport, flattenSystemText, stream: Boolean(stream) });
  delete chatReq.max_tokens;
  return stream ? withChatStreamUsage(chatReq) : chatReq;
}

function adjustedResponsesTarget(limit, responsesBytes, chatBytes) {
  return Math.max(1, limit - (chatBytes - responsesBytes));
}

function partsHaveInlineImage(parts, assertActive) {
  if (!Array.isArray(parts)) return false;
  for (let index = 0; index < parts.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    if (readResponsesImagePart(parts[index])?.identity) return true;
  }
  return false;
}

function bodyHasInlineImage(body, assertActive) {
  if (!Array.isArray(body?.input)) return false;
  for (let index = 0; index < body.input.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    const item = body.input[index];
    if (readResponsesImagePart(item)?.identity) return true;
    if (item?.type === "message" && partsHaveInlineImage(item.content, assertActive)) return true;
    const toolOutput = readResponsesToolOutputParts(item);
    if (toolOutput && partsHaveInlineImage(toolOutput.parts, assertActive)) return true;
  }
  return false;
}

function checkedChatPayload(chatReq, payload, limit, stage, adapted, assertActive, meta = {}) {
  enforceResponsesPayloadByteBudget(chatReq, {
    ...payload,
    adapted,
    currentInputStart: 0,
    overBudget: payload.bodyBytes > limit,
    stage: stage === "chat" ? stage : `${stage}+chat`,
    targetBytes: limit,
  }, { assertActive });
  markRequestObservation({ payload_bytes: payload.bodyBytes });
  return { chatReq, ...payload, adapted, stage, ...meta };
}

export async function prepareResponsesChatPayload(reqContext, {
  adaptiveTargetBytes,
  assertActive,
  onHistoryMutate,
  payloadOptions = {},
  skipBaseOptimization = false,
  useSavedLimit = false,
  reasoningEfforts,
  cacheSupport,
  audioSupport,
  flattenSystemText,
  signal,
  stream = false,
} = {}) {
  assertActive?.();
  const resolvedAudioSupport = audioSupport ?? cacheSupport?.audio === true;
  const limit = configuredBodyLimit(payloadOptions, useSavedLimit);
  const softTarget = positiveInt(adaptiveTargetBytes, 0);
  const historicalBoundary = resolveResponsesHistoricalBoundary(reqContext.body?.input, reqContext.currentInputStart);
  let finalChatReq = chatRequest(reqContext.body, stream, reasoningEfforts, cacheSupport, flattenSystemText, resolvedAudioSupport);
  assertActive?.();
  let finalChat = jsonPayload(finalChatReq, assertActive);
  const hasInlineImage = bodyHasInlineImage(reqContext.body, assertActive);
  const targetLimit = hasInlineImage && softTarget > 0 && softTarget < limit ? softTarget : limit;
  if (!hasInlineImage && (finalChat.bodyBytes <= targetLimit || !(historicalBoundary > 0))) {
    return checkedChatPayload(finalChatReq, finalChat, limit, "chat", false, assertActive, {
      hasInlineImage,
      historicalBoundary,
      imagesOmitted: 0,
      toolOutputsOmitted: 0,
    });
  }

  let responsesPayload = jsonPayload(reqContext.body, assertActive);
  let adapted = false;
  let stage = "chat";
  let imagesOmitted = 0;
  let toolOutputsOmitted = 0;
  if (hasInlineImage) {
    const prepared = await prepareResponsesPayload(reqContext.body, {
      ...payloadOptions,
      assertActive,
      currentInputStart: historicalBoundary,
      maxBytes: adjustedResponsesTarget(targetLimit, responsesPayload.bodyBytes, finalChat.bodyBytes),
      ...(skipBaseOptimization && !payloadOptions?.skipInitialOptimization ? { skipBaseOptimization: true } : {}),
      signal,
    });
    responsesPayload = { bodyText: prepared.bodyText, bodyBytes: prepared.bodyBytes };
    adapted = prepared.adapted;
    stage = prepared.stage;
    if (prepared.adapted) {
      finalChatReq = chatRequest(reqContext.body, stream, reasoningEfforts, cacheSupport, flattenSystemText, resolvedAudioSupport);
      assertActive?.();
      finalChat = jsonPayload(finalChatReq, assertActive);
    }
  }

  let historySnapshotNotified = false;
  while (finalChat.bodyBytes > targetLimit) {
    assertActive?.();
    if (!(historicalBoundary > 0)) break;
    const exceedsHardLimit = finalChat.bodyBytes > limit;
    const stepLimit = exceedsHardLimit ? limit : targetLimit;
    const targetBytes = adjustedResponsesTarget(
      stepLimit,
      responsesPayload.bodyBytes,
      finalChat.bodyBytes,
    );
    const bodyBeforeTrim = structuredClone(reqContext.body);
    assertActive?.();
    const responsesBeforeTrim = responsesPayload;
    const trimmed = exceedsHardLimit
      ? trimResponsesHistoryToByteBudget(reqContext.body, {
        assertActive,
        currentInputStart: historicalBoundary,
        targetBytes,
        initialBodyText: responsesPayload.bodyText,
        initialBodyBytes: responsesPayload.bodyBytes,
      })
      : trimResponsesHistoricalImages(reqContext.body, {
        assertActive,
        currentInputStart: historicalBoundary,
        targetBytes,
        initialBodyText: responsesPayload.bodyText,
        initialBodyBytes: responsesPayload.bodyBytes,
      });
    if (!trimmed.adapted) break;
    const candidateChatReq = chatRequest(reqContext.body, stream, reasoningEfforts, cacheSupport, flattenSystemText, resolvedAudioSupport);
    assertActive?.();
    const candidateChat = jsonPayload(candidateChatReq, assertActive);
    if (candidateChat.bodyBytes >= finalChat.bodyBytes) {
      reqContext.body = bodyBeforeTrim;
      responsesPayload = responsesBeforeTrim;
      break;
    }
    if (!historySnapshotNotified) {
      historySnapshotNotified = true;
      onHistoryMutate?.(bodyBeforeTrim.input);
    }
    imagesOmitted += trimmed.imagesOmitted || 0;
    toolOutputsOmitted += trimmed.toolOutputsOmitted || 0;
    responsesPayload = trimmed;
    finalChatReq = candidateChatReq;
    finalChat = candidateChat;
    adapted = true;
    if (!stage.endsWith("+history")) stage += "+history";
  }

  assertActive?.();
  const remainingInlineImage = hasInlineImage && (imagesOmitted === 0 || bodyHasInlineImage(reqContext.body, assertActive));
  return checkedChatPayload(finalChatReq, finalChat, limit, stage, adapted, assertActive, {
    hasInlineImage: remainingInlineImage,
    historicalBoundary,
    imagesOmitted,
    toolOutputsOmitted,
  });
}
