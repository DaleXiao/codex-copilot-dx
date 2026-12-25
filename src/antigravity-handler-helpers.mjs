import { parseAntigravityJSON } from "./antigravity-chat-bridge.mjs";
import { httpError, writeOrDrain } from "./http-transport.mjs";
import { upstreamRejectionHeaders } from "./upstream-headers.mjs";

export const PREFIX = "/antigravity";
export const MAX_REPLY = 64 * 1024 * 1024;
export const NATIVE_USAGE_TRAILER_MS = 250;
export const NEON_TOOL_STREAM_IDLE_MS = 300_000;
export const GOOGLE_ORIGIN = "https://daily-cloudcode-pa.googleapis.com";
export const COPILOT_CONTINUATION_CHANNEL = "github-copilot";
export const CONTROL_BODY_BYTES = 8 * 1024;
// Reserve a full slot so many tiny bodies cannot fan out unbounded upstream calls.
export const controlSlot = { headers: { "content-length": String(CONTROL_BODY_BYTES) } };

export const controlMethods = new Set([
  "loadCodeAssist",
  "fetchUserInfo",
  "fetchAdminControls",
  "fetchAvailableModels",
  "retrieveUserQuotaSummary",
  "listExperiments",
  "buildWithGooglePlugins",
  "writeTrajectoryAcls",
  "cascadeNuxes",
]);
export const smallReadControls = new Set([
  "loadCodeAssist",
  "fetchUserInfo",
  "fetchAdminControls",
  "fetchAvailableModels",
  "retrieveUserQuotaSummary",
  "listExperiments",
]);
export const recoverableToolErrors = new Set([
  "ccdx_antigravity_incomplete_tool_turn",
  "ccdx_antigravity_ambiguous_tool_result",
  "ccdx_antigravity_tool_batch_issued_step",
  "ccdx_antigravity_tool_batch_issued_call",
  "ccdx_antigravity_tool_batch_advanced",
]);
export const terminalContinuationErrors = new Set(
  ["header_timeout", "reply_not_delivered", "already_sent", "previous_generation_failed", "history_unverified", "legacy_recovery_pending"]
    .map(reason => "ccdx_antigravity_continuation_" + reason),
);

// Bare picker enums in the gateway's allocation range have no stable source or model identity.
export const isGatewayPlaceholder = model => typeof model === "string" && /^MODEL_PLACEHOLDER_M5\d{2}$/i.test(model);

export const passthroughPrivacySession = body => ({
  body,
  count: 0,
  restoreText: value => value,
  restoreValue: value => value,
  restoreToolValue: value => value,
  release() {},
});

export const nativeHeaders = req => Object.fromEntries(
  ["authorization", "user-agent", "x-goog-api-client", "x-goog-user-project", "accept"]
    .filter(key => typeof req.headers[key] === "string")
    .map(key => [key, req.headers[key]]),
);

export function parseBody(text) {
  try {
    return parseAntigravityJSON(text);
  } catch {
    throw httpError("Invalid Antigravity JSON", 400);
  }
}

export function restoreChatGatewayFrame(frame, { text, refusal, reasoningFragments, reasoningRestorer, session }) {
  if (!Array.isArray(frame?.choices)) return { ...frame };
  const choices = frame.choices.map(choice => {
    if (!choice?.delta) return choice;
    const delta = { ...choice.delta };
    delete delta.reasoning_opaque;
    delete delta.tool_calls;
    if (typeof delta.content === "string") delta.content = text.push(delta.content);
    else if (Array.isArray(delta.content) && session.count) {
      delta.content = delta.content.map(part => part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? { ...part, text: text.push(part.text) }
        : session.restoreValue(part));
    }
    if (refusal && typeof delta.refusal === "string") delta.refusal = refusal.push(delta.refusal);
    if (reasoningFragments) {
      for (const field of ["reasoning_content", "reasoning_text", "reasoning"]) {
        if (typeof delta[field] === "string") delta[field] = reasoningRestorer(field).push(delta[field]);
      }
    }
    return { ...choice, ...(choice.finish_reason ? { finish_reason: null } : {}), delta };
  });
  return { ...frame, choices };
}

export function searchQuery(request) {
  const contents = request?.contents;
  if (!Array.isArray(contents) || contents.some(item => !Array.isArray(item.parts) || item.parts.some(part => typeof part.text !== "string"))) {
    throw httpError("Unsupported Antigravity search request", 400);
  }
  const query = contents.flatMap(item => item.parts.map(part => part.text)).join("\n");
  if (!query.trim() || query.length > 4096) throw httpError("Antigravity search query exceeds the Copilot search limit", 400);
  return query;
}

export function groundedSearch(result, query) {
  if (typeof result?.output !== "string" || !Array.isArray(result.results)) throw httpError("Invalid Copilot search response", 502);
  const sources = result.results.filter(item => item?.type === "text_result" && typeof item.url === "string");
  return {
    candidates: [{
      index: 0,
      content: { role: "model", parts: [{ text: result.output }] },
      finishReason: "STOP",
      groundingMetadata: {
        webSearchQueries: [query],
        groundingChunks: sources.map(item => ({ web: { uri: item.url, title: item.title || item.url } })),
      },
    }],
  };
}

export function geminiTerminalDetails(finish, { hasToolCalls = false, origin } = {}) {
  const base = origin ? { origin } : {};
  if (finish === "MAX_TOKENS") return { ...base, stopReason: "max_tokens", reason: "max_output_tokens" };
  if (["content_filter", "SAFETY", "RECITATION", "PROHIBITED_CONTENT"].includes(finish)) {
    return { ...base, stopReason: "content_filter", reason: "content_filter" };
  }
  if (finish === "STOP") return { ...base, stopReason: hasToolCalls ? "tool_use" : "end_turn" };
  return origin ? base : undefined;
}

export function geminiStreamFailureDetails(streamError, { origin = "upstream_event" } = {}) {
  return {
    origin,
    ...(streamError?.code !== undefined ? { upstreamCode: streamError.code } : {}),
    ...(streamError?.status ? { upstreamStatus: streamError.status } : {}),
  };
}

export function geminiFinish(candidates) {
  return candidates.find(candidate => candidate.finishReason && candidate.finishReason !== "STOP")?.finishReason
    || candidates.find(candidate => candidate.finishReason)?.finishReason;
}

export function geminiPromptBlocked(response) {
  const reason = response?.promptFeedback?.blockReason;
  return typeof reason === "string" && reason !== "" && reason !== "BLOCK_REASON_UNSPECIFIED" && reason !== "BLOCKED_REASON_UNSPECIFIED";
}

export const emptyNativeReply = () => Object.assign(
  httpError("Gemini ended without a reply or tool call", 502),
  { code: "ccdx_gemini_no_visible_output" },
);

export function visibleGeminiPart(part) {
  const file = part?.fileData ?? part?.file_data;
  return part?.functionCall?.name || part && !part.thought && (typeof part.text === "string" && part.text
    || (part.inlineData ?? part.inline_data)?.data || file?.fileUri || file?.file_uri
    || part.executableCode?.code || part.codeExecutionResult?.output);
}

export function carriesGeminiState(candidate) {
  return candidate?.finishReason || candidate?.content?.parts?.some(part => part
    && (part.text || Object.keys(part).some(key => key !== "text" && key !== "thought")));
}

export async function writeInformationalFrame(handoff, wire, keepalive, signal) {
  // Use the physical recipient so an optional frame waiting for drain does
  // not keep the original flight blocked after that socket closes.
  const recipient = handoff.recipient;
  if (!recipient) return false;
  keepalive?.activity();
  return await writeOrDrain(recipient, wire, { signal });
}

export function rejectionRetryAt(upstream) {
  if (upstream.status !== 429) return null;
  const retry = upstreamRejectionHeaders(429, upstream.headers).get("retry-after");
  return retry === null ? null : /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
}
