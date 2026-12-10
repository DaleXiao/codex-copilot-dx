import { errorEvidenceText } from "./operation-error.mjs";
import { isResponsesToolOutputItem, readResponsesToolOutputParts } from "./responses-content.mjs";
import { removeNativeImageTools as applyCopilotResponsesRequestPolicies } from "./responses-image-tools.mjs";
export { removeNativeImageTools as applyCopilotResponsesRequestPolicies } from "./responses-image-tools.mjs";

export function cloneJson(value) {
  return value === undefined ? undefined : structuredClone(value);
}

const OMIT_ENCRYPTED_CONTENT = Symbol("omit-encrypted-content");
const ENCRYPTED_HISTORY_REBASE = Symbol("encrypted-history-rebase");
export const RELEASE_HISTORY_INPUT = Symbol("release-history-input");
const ENCRYPTED_TOOL_OUTPUT_MARKER = "[CCDX: encrypted tool output omitted because upstream could not decrypt it.]";

function isEncryptedContentPart(value) {
  return value && typeof value === "object" && value.type === "encrypted_content";
}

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

export function hasEncryptedResponseState(value) {
  if (Array.isArray(value)) return value.some(hasEncryptedResponseState);
  if (!value || typeof value !== "object") return false;
  if (isEncryptedReasoningInputItem(value)
    || Object.prototype.hasOwnProperty.call(value, "encrypted_content")) {
    return true;
  }
  if (isResponsesToolOutputItem(value) && typeof value.output === "string") {
    const parsed = readResponsesToolOutputParts(value);
    if (parsed?.parts.some(hasEncryptedResponseState)) return true;
  }
  return Object.values(value).some(hasEncryptedResponseState);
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

export function stripUnsupportedGpt6ServiceTier(body, requestedModel, upstreamModel, priorityTierModel) {
  if (requestedModel.startsWith("gpt-6-")
    && upstreamModel === requestedModel
    && !priorityTierModel
    && body.service_tier === "priority") {
    delete body.service_tier;
  }
}

export function isConnectionOwnedInputError(statusCode, text) {
  if (statusCode !== 400 || !text) return false;
  try {
    const error = JSON.parse(text)?.error;
    return typeof error?.message === "string"
      && error.message.trim().toLowerCase() === "input item does not belong to this connection";
  } catch { return false; }
}

export function isEncryptedContentVerificationError(statusCode, text) {
  if (statusCode < 400 || !text) return false;
  const lower = errorEvidenceText(text).toLowerCase();
  const reasoningFailure = lower.includes("encrypted content")
    && lower.includes("could not be verified")
    && (lower.includes("could not be decrypted") || lower.includes("could not be parsed"));
  const functionOutputFailure = lower.includes("encrypted function output content")
    && lower.includes("could not be decrypted or decoded");
  const missingEncryptedContent = statusCode < 500
    && /missing required parameter:\s*(['"]?)input\[\d+\](?:\.[a-z0-9_]+|\[\d+\])*\.encrypted_content\1(?=\.?(?:\s|$|["},\]]))/.test(lower);
  return reasoningFailure || functionOutputFailure || missingEncryptedContent || isConnectionOwnedInputError(statusCode, text);
}

export function isImageNamespaceCollisionError(statusCode, text) {
  if (statusCode < 400 || !text) return false;
  const lower = errorEvidenceText(text).toLowerCase();
  return lower.includes("namespace")
    && lower.includes("image_gen")
    && lower.includes("collid");
}

export function sanitizeImageNamespaceCollisionRequest(reqContext) {
  if (!Array.isArray(reqContext?.body?.tools)) return null;
  const body = cloneJson(reqContext.body);
  if (!applyCopilotResponsesRequestPolicies(body, { collisionFallback: true })) return null;
  return { ...reqContext, body };
}
