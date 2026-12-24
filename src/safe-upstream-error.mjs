import { isMissingCallIdError } from "./responses-tool-output.mjs";
import { isRootToolSchemaError } from "./messages-tool-schema.mjs";
import { isGeminiThinkingBudgetError, isGeminiTypeListError } from "./gemini-compat.mjs";
import { parseSamplingRefusal } from "./sampling-compat.mjs";
import { redactDiagnosticText, boundedDiagnosticText } from "./diagnostic-text.mjs";
import { sourceResponseReader, observeSourceRead, failSourceRead, cancelSourceReader, releaseSourceReader, cancelSourceResponse } from "./source-response.mjs";

// Default evidence contains only fixed categories. A separately authorized
// one-shot capture can retain a bounded, redacted technical message.
const reasons = new Map([
  ["credit_balance_exhausted", { statuses: [429], message: "The source account has no remaining credits." }],
  ["insufficient_quota", { statuses: [429], message: "The source account has insufficient quota." }],
  ["quota_exceeded", { statuses: [429], message: "The source account has exceeded its quota." }],
  ["quota_exhausted", { statuses: [429], message: "The source account quota is exhausted." }],
  ["model_quota_exceeded", { statuses: [429], message: "The source model quota has been exceeded." }],
  ["enforced_spend_limit_reached", { statuses: [429], message: "The source account spend limit has been reached." }],
  ["rate_limit_exceeded", { statuses: [429], message: "The source request rate limit was reached." }],
  ["rate_limit_error", { statuses: [429], message: "The source request rate limit was reached." }],
  ["context_length_exceeded", { statuses: [400, 413, 422], message: "The source reports that the context is too long." }],
  ["context_window_exceeded", { statuses: [400, 413, 422], message: "The source reports that the context is too long." }],
  ["content_policy_violation", { statuses: [400, 403, 422], message: "The source rejected the request under its content policy." }],
  ["invalid_request_error", { statuses: [400, 422], message: "The source rejected the request parameters." }],
  ["input_length_invalid", { statuses: [400, 413, 422], message: "The source rejected the input length." }],
  ["compaction_unavailable", { statuses: [400, 404, 405, 501], message: "The source does not support this compression operation." }],
  ["unsupported_parameter", { statuses: [400, 422], message: "The source does not support a requested parameter." }],
  ["output_limit_invalid", { statuses: [400, 422], message: "The source rejected the output token limit." }],
  ["tool_limit_exceeded", { statuses: [400, 422], message: "The source rejected the number of tool definitions." }],
  ["reasoning_parameter_unsupported", { statuses: [400, 422], message: "The source does not support the requested reasoning parameter." }],
  ["thinking_binding_mismatch", { statuses: [400, 422], message: "The source rejected thinking blocks bound to a different conversation." }],
  ["authentication_error", { statuses: [401], message: "The source rejected authentication." }],
  ["permission_denied", { statuses: [403], message: "The source denied access to this model or operation." }],
]);
const MAX_ACTIVE_READS = 4;
let activeReads = 0;

export const SAFE_UPSTREAM_REASON_CODES = new Set(reasons.keys());

export function safeUpstreamReason(code, status, { stream = false } = {}) {
  if (code === "model_max_prompt_tokens_exceeded") code = "context_length_exceeded";
  const reason = typeof code === "string" ? reasons.get(code) : null;
  return reason && (stream || reason.statuses.includes(status)) ? { code, message: reason.message } : null;
}

function safeUpstreamParameter(value){
  return typeof value==="string"&&value.length<=160&&/^(?:model|messages|input|tools|tool_choice|reasoning|output_config|thinking|temperature|top_p|max_tokens|max_output_tokens|max_completion_tokens|response_format|text|stream|stream_options|stop|stop_sequences)(?:\.[a-z_][a-z\d_]*|\[\d+\])*$/i.test(value)&&redactDiagnosticText(value)===value?value:undefined;
}

function extractUpstreamErrorMessage(text) {
  if (typeof text !== "string" || !text) return "";
  let message = text;
  try {
    const parsed = JSON.parse(text);
    const err = parsed?.error ?? parsed;
    if (typeof err === "string") message = err;
    else if (typeof err?.message === "string") message = err.message;
  } catch {}
  return typeof message === "string" ? message : "";
}

const THINKING_BOUND_TO_OTHER_CONVERSATION = /(?:\b(?:redacted_thinking|thinking|thought|signature)s?\b.{0,120}bound to a different conversation|bound to a different conversation.{0,60}\b(?:redacted_thinking|thinking|thought|signature)s?\b)/i;

export function isAnthropicThinkingBindingMismatchError(status, text) {
  if (![400, 422].includes(status)) return false;
  const message = extractUpstreamErrorMessage(text);
  if (!message || message.length > 65536) return false;
  return THINKING_BOUND_TO_OTHER_CONVERSATION.test(message)
    || /invalid\s+[`'" ]?signature[`'" ]?\s+in\s+[`'" ]?thinking[`'" ]?\s+block/i.test(message);
}

export function isAnthropicAdaptiveThinkingRequiredError(status, text) {
  if (![400, 422].includes(status) || isAnthropicThinkingBindingMismatchError(status, text)) return false;
  const message = extractUpstreamErrorMessage(text);
  if (!message || message.length > 65536 || /\btool_choice\b/i.test(message)) return false;
  const lower = message.toLowerCase();
  const requiresAdaptive = lower.includes("requires adaptive thinking");
  return (requiresAdaptive && lower.includes("omit thinking or use"))
    || (lower.includes("thinking") && lower.includes("disabled")
      && (lower.includes("not allowed") || requiresAdaptive));
}

export function classifyUpstreamError(value,status){
  const error=value?.error??value,text=typeof error==="string"?error:typeof error?.message==="string"?error.message:"";
  if(text.length>65536)return null;
  const param=safeUpstreamParameter(error?.param||error?.parameter);
  const range = /^Range of input length should be\s*\[\s*1\s*,\s*(\d{1,9})\s*\]\.?\s*$/i.exec(text.trim());
  let code;
  if(isAnthropicThinkingBindingMismatchError(status,text))code="thinking_binding_mismatch";
  else if([400,404,405,501].includes(status)&&(["unsupported_compaction","compaction_not_supported"].includes(error?.code)
    || /^(?:unsupported|unknown|unrecognized) (?:input item(?: type)?|parameter|type)\s*[:=]?\s*["']?compaction_trigger["']?\.?$/i.test(text.trim())
    || param?.endsWith(".type")&&/compaction_trigger/i.test(text)&&/unsupported|not supported|supported values|unknown type/i.test(text)
    || /invalid url.*\/responses\/compact|(?:compaction|\/responses\/compact).{0,40}(?:not supported|unsupported|not implemented|unavailable)/i.test(text)))code="compaction_unavailable";
  else if([400,413,422].includes(status)&&range&&Number(range[1])>0&&Number(range[1])<=100000000)code="input_length_invalid";
  else if([400,413,422].includes(status)&&/(context (?:length|window)|input tokens?|input token count|上下文).{0,80}(?:exceed|too (?:long|large)|超|超过)|(?:exceed|超).{0,60}(?:context|上下文)/i.test(text))code="context_length_exceeded";
  else if([400,422].includes(status)&&/max_(?:completion_)?tokens|max_output_tokens|output token limit|输出.{0,12}(?:上限|限制)/i.test(text)&&/(?:maximum|at most|less than|exceed|between|invalid|unsupported|最多|超过|不支持)/i.test(text))code="output_limit_invalid";
  else if([400,422].includes(status)&&/(?:too many|maximum number of|at most).{0,40}tools|工具.{0,20}(?:过多|超过)/i.test(text))code="tool_limit_exceeded";
  else if([400,422].includes(status)&&/(?:effort|thinking|reasoning).{0,60}(?:not support|unsupported)|not support.{0,60}(?:effort|thinking|reasoning)/i.test(text))code="reasoning_parameter_unsupported";
  else if([400,403,422].includes(status)&&/(?:output|response|request|content|prompt|message).{0,40}(?:blocked|rejected|flagged|filtered).{0,40}(?:content filter(?:ing)?|usage policy|safety policy|content(?: management)? policy|safeguards?)|(?:violat(?:es?|ing)|against).{0,25}(?:our |the )?(?:usage|content|safety) policy|\bcontent_policy_violation\b/i.test(text))code="content_policy_violation";
  const selected=safeUpstreamReason(code,status)||safeUpstreamReason(error?.code,status)||safeUpstreamReason(error?.upstream_code,status)||safeUpstreamReason(error?.type,status);
  if(!selected)return null;
  const inferred = code === "output_limit_invalid" ? /\b(max_(?:completion_)?tokens|max_output_tokens)\b/i.exec(text)?.[1]?.toLowerCase() : code === "tool_limit_exceeded" ? "tools" : undefined;
  const bounds = {};
  if (code === "input_length_invalid") bounds.maximum = Number(range[1]);
  if (["input_length_invalid", "output_limit_invalid", "tool_limit_exceeded", "context_length_exceeded", "context_window_exceeded"].includes(selected.code)
    && Number.isSafeInteger(error?.maximum) && error.maximum > 0 && error.maximum <= 100000000) bounds.maximum = error.maximum;
  if (!bounds.maximum && ["output_limit_invalid", "tool_limit_exceeded", "context_length_exceeded", "context_window_exceeded"].includes(selected.code)) {
    const maximum = /maximum number of tokens allowed\s*\((\d[\d,]{0,11})\)/i.exec(text)?.[1]
      || /(?:maximum(?: (?:context length|number of tools|tokens))?(?: is| of)?|at most|must be (?:less than or equal to|<=)|最多|上限(?:为)?)\s*[:=]?\s*(\d[\d,]{0,11})(?![\d,])/i.exec(text)?.[1];
    const n = maximum && Number(maximum.replaceAll(",", ""));
    if (Number.isSafeInteger(n) && n > 0 && n <= 100000000) bounds.maximum = n;
  }
  return { ...selected, ...(param || inferred ? { parameter: param || inferred } : {}), ...bounds,
    message: code === "input_length_invalid" ? `Range of input length should be [1, ${bounds.maximum}].`
      : selected.message + (param ? " Parameter: " + param + "." : "") + (bounds.maximum ? " Reported maximum: " + bounds.maximum + "." : "") };
}

function readChunk(reader, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return;settled = true;signal.removeEventListener("abort", onAbort);fn(value); };
    const onAbort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(value => { observeSourceRead(reader, value);finish(resolve, value); }, error => { failSourceRead(reader);finish(reject, error); });
    if (signal.aborted) onAbort();
  });
}

// Failure responses only. A stalled body or a stalled cancellation cannot delay
// the caller beyond the budget. The original request's cancellation wins.
export async function readSafeUpstreamReason(response, { signal, timeoutMs = 200, maxBytes = 64 * 1024, missingCallId = false, rootToolSchema = false, geminiThinkingBudget = false, geminiTypeList = false, adaptiveThinking = false, samplingRefusal = false, diagnosticRedact, onSourceLimit } = {}) {
  if (signal?.aborted) {
    void cancelSourceResponse(response).catch(() => {});
    signal.throwIfAborted();
  }
  if (!response?.body) return null;
  if (activeReads >= MAX_ACTIVE_READS) { void cancelSourceResponse(response).catch(() => {});return null; }
  activeReads++;
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  let timer = null, reader, finished = false;
  try {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const readSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const length = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(length) && length > maxBytes) return null;
    reader = sourceResponseReader(response);const chunks = [];let bytes = 0;
    while (true) {
      if (performance.now() >= deadline) controller.abort();
      const { done, value } = await readChunk(reader, readSignal);
      if (done) { finished = true;break; }
      if (Number.isFinite(value?.byteLength) && bytes + value.byteLength > maxBytes) return null;
      const chunk = Buffer.isBuffer(value) ? value
        : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(value);
      bytes += chunk.length;
      if (bytes > maxBytes) return null;
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks, bytes).toString("utf8");
    let value;try { value = JSON.parse(text); } catch { value=text; }
    if (response.status === 429) try { onSourceLimit?.(value); } catch { /* Optional classification never alters the public error. */ }
    const parsedSamplingRefusal = samplingRefusal ? parseSamplingRefusal(response.status, text) : null;
    const reason = isAnthropicThinkingBindingMismatchError(response.status, text)
      ? safeUpstreamReason("thinking_binding_mismatch", response.status)
      : missingCallId && isMissingCallIdError(response.status, text)
        ? { code: "ccdx_missing_call_id", message: "The source requires a tool call ID." }
        : rootToolSchema && isRootToolSchemaError(response.status, text)
          ? { code: "ccdx_tool_schema_root_unsupported", message: "The source rejected a tool's root schema." }
          : adaptiveThinking && isAnthropicAdaptiveThinkingRequiredError(response.status, text)
            ? { code: "ccdx_thinking_disabled_unsupported", message: "The source requires adaptive thinking rather than disabled thinking." }
            : geminiThinkingBudget && isGeminiThinkingBudgetError(response.status, text)
              ? { code: "ccdx_gemini_thinking_budget_unsupported", message: "The source requires thinkingLevel instead of thinkingBudget." }
              : geminiTypeList && isGeminiTypeListError(response.status, text)
                ? { code: "ccdx_gemini_type_list_unsupported", message: "The source requires a single type per tool schema node." }
                : parsedSamplingRefusal
                  ? { code: "ccdx_sampling_parameter_refused", parameter: parsedSamplingRefusal.field, message: "The source rejected a sampling parameter for this model.", sampling_refusal: parsedSamplingRefusal }
                  : classifyUpstreamError(value,response.status);
    if (!diagnosticRedact) return reason;
    const error = value?.error ?? value, message = typeof error === "string" ? error : error?.message;
    if (typeof message !== "string") return reason;
    return { ...reason, diagnostic_message: boundedDiagnosticText(diagnosticRedact(message), { maxChars: 512 }) };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    return null;
  } finally {
    clearTimeout(timer);
    if (!finished) {
      try { void (reader ? cancelSourceReader(reader) : cancelSourceResponse(response)).catch(() => {}); } catch {}
    }
    try { releaseSourceReader(reader); } catch {}
    activeReads--;
  }
}
