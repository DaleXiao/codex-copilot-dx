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
  ["compaction_unavailable", { statuses: [400, 404, 405, 422, 501], message: "The source does not support this compression operation." }],
  ["unsupported_parameter", { statuses: [400, 422], message: "The source does not support a requested parameter." }],
  ["output_limit_invalid", { statuses: [400, 422], message: "The source rejected the output token limit." }],
  ["tool_limit_exceeded", { statuses: [400, 422], message: "The source rejected the number of tool definitions." }],
  ["reasoning_parameter_unsupported", { statuses: [400, 422], message: "The source does not support the requested reasoning parameter." }],
  ["thinking_binding_mismatch", { statuses: [400, 422], message: "The source rejected thinking blocks bound to a different conversation." }],
  ["authentication_error", { statuses: [401, 404], message: "The source rejected authentication." }],
  ["permission_denied", { statuses: [403, 404], message: "The source denied access to this model or operation." }],
  ["model_not_found", { statuses: [404], message: "The source reported that the requested model was not found." }],
  ["deployment_not_found", { statuses: [404], message: "The source reported that the requested model deployment was not found." }],
]);
const MAX_ACTIVE_READS = 4;
let activeReads = 0;

export const SAFE_UPSTREAM_REASON_CODES = new Set(reasons.keys());
export const UPSTREAM_LIMIT_KIND = Symbol("ccdx-upstream-limit-kind");

const SAFE_REASON_ALIASES = new Map([
  ["model_max_prompt_tokens_exceeded", "context_length_exceeded"],
  ["billing_hard_limit_reached", "enforced_spend_limit_reached"],
  ["content_filter", "content_policy_violation"],
  ["policy_violation", "content_policy_violation"],
  ["safety", "content_policy_violation"],
  ["invalid_model", "model_not_found"],
  ["deploymentnotfound", "deployment_not_found"],
  ["invalid_api_key", "authentication_error"],
  ["unauthorized", "authentication_error"],
  ["unauthenticated", "authentication_error"],
  ["permission_error", "permission_denied"],
  ["access_denied", "permission_denied"],
  ["forbidden", "permission_denied"],
]);

export function safeUpstreamReason(code, status, { stream = false } = {}) {
  const normalized = typeof code === "string" ? code.trim().toLowerCase() : "";
  const canonical = SAFE_REASON_ALIASES.get(normalized) || normalized;
  const reason = canonical ? reasons.get(canonical) : null;
  return reason && (stream || reason.statuses.includes(status)) ? { code: canonical, message: reason.message } : null;
}

function safeUpstreamParameter(value){
  return typeof value==="string"&&value.length<=160&&/^(?:model|messages|input|tools|tool_choice|reasoning|output_config|thinking|temperature|top_p|max_tokens|max_output_tokens|max_completion_tokens|response_format|text|stream|stream_options|stop|stop_sequences)(?:\.(?:[a-z_][a-z\d_]*|\d+)|\[\d+\])*$/i.test(value)&&redactDiagnosticText(value)===value?value:undefined;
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

const RESPONSES_INPUT_PARAM = /^input(?:(?:\[\d+\]|\.\d+)(?:\.(?:[a-z_][a-z\d_]*|\d+)|\[\d+\])*)?$/i;
const COMPACTION_NON_FALLBACK_CODES = new Set([
  "credit_balance_exhausted", "insufficient_quota", "quota_exceeded", "quota_exhausted", "model_quota_exceeded",
  "enforced_spend_limit_reached", "billing_hard_limit_reached", "rate_limit_exceeded", "rate_limit_error",
  "context_length_exceeded", "context_window_exceeded", "model_max_prompt_tokens_exceeded", "input_length_invalid",
  "content_policy_violation", "content_filter", "policy_violation", "safety",
  "output_limit_invalid", "tool_limit_exceeded", "reasoning_parameter_unsupported", "thinking_binding_mismatch",
  "authentication_error", "invalid_api_key", "unauthorized", "unauthenticated",
  "permission_denied", "permission_error", "forbidden", "access_denied",
  "model_not_found", "invalid_model", "deployment_not_found", "deploymentnotfound",
]);
export const COMPACTION_404_NON_FALLBACK_CODES = new Set([
  "model_not_found", "invalid_model", "deployment_not_found", "deploymentnotfound",
  "authentication_error", "invalid_api_key", "unauthorized", "unauthenticated",
  "permission_denied", "permission_error", "access_denied", "forbidden",
]);
export const COMPACTION_404_ROUTE_UNSUPPORTED_TEXT = /(?:\b(?:invalid\s+url|unknown\s+url|unknown\s+endpoint|route\s+not\s+found|endpoint\s+not\s+found|path\s+not\s+found)\b|\bcompaction\s+(?:endpoint|route|api)\s+(?:not\s+found|does\s+not\s+exist|unavailable)\b)/i;
export const COMPACTION_404_DEPLOYMENT_MISSING_TEXT = /(?:\bdeployment\b(?:(?!\b(?:endpoint|route|url|path|compaction)\b)[^\n]){0,50}\b(?:not\s+found|does\s+not\s+exist|unavailable|not\s+available)\b|\b(?:not\s+found|does\s+not\s+exist)\b(?:(?!\b(?:endpoint|route|url|path|compaction)\b)[^\n]){0,24}\bdeployment\b)/i;
export const COMPACTION_404_MODEL_MISSING_TEXT = /(?:\bmodel\b(?:(?!\b(?:endpoint|route|url|path|compaction)\b)[^\n]){0,50}\b(?:not\s+found|does\s+not\s+exist|unavailable|not\s+available)\b|\b(?:not\s+found|does\s+not\s+exist)\b(?:(?!\b(?:endpoint|route|url|path|compaction)\b)[^\n]){0,24}\bmodel\b)/i;
export const COMPACTION_404_EXPLICIT_AUTH_TEXT = /\b(?:(?:invalid|incorrect|missing|expired|revoked)\s+(?:x-)?api[\s_-]?key|(?:x-)?api[\s_-]?key\s+(?:is\s+|was\s+)?(?:invalid|incorrect|missing|expired|revoked|required|not\s+found|does\s+not\s+exist)|authentication\s+(?:failed|required)|invalid\s+credentials)\b/i;
export const COMPACTION_404_AUTH_TEXT = new RegExp(
  `(?:${COMPACTION_404_EXPLICIT_AUTH_TEXT.source}|\\b(?:unauthorized|unauthenticated)\\b)`,
  "i",
);
export const COMPACTION_404_PERMISSION_TEXT = /\b(?:access\s+denied|permission\s+denied|insufficient\s+permissions?|forbidden)\b/i;
const COMPACTION_FALLBACK_PARAM_CODES = new Set([
  "invalid_request_error", "invalid_value", "unsupported_parameter", "invalid_parameter", "validation_error", "unprocessable_entity",
]);
const CONTENT_FILTER_REJECTION_TEXT = /(?:(?<![a-z0-9])(?:(?:content|safety)[_\s-]?(?:filter(?:s|ing)?|moderation)|(?:content(?:[_\s-]management)?|safety|usage)[_\s-]?policy|moderation)(?![a-z0-9])[\s\S]{0,40}(?<![a-z0-9])(?:blocked|rejected|flagged|filtered|trigger(?:ed|ing)|violat(?:ed|es?|ing|ions?))(?![a-z0-9])|(?<![a-z0-9])(?:blocked|rejected|flagged|filtered|trigger(?:ed|ing)|violat(?:ed|es?|ing|ions?))(?![a-z0-9])[\s\S]{0,40}(?<![a-z0-9])(?:(?:content|safety)[_\s-]?(?:filter(?:s|ing)?|moderation)|(?:content(?:[_\s-]management)?|safety|usage)[_\s-]?policy|moderation)(?![a-z0-9]))/i;
const NON_FALLBACK_ERROR_TEXT = new RegExp(
  `${CONTENT_FILTER_REJECTION_TEXT.source}|${COMPACTION_404_AUTH_TEXT.source}|${COMPACTION_404_PERMISSION_TEXT.source}|${/(?:\b(?:content[_\s-]?policy|safety[_\s-]?filter|usage[_\s-]?policy|safety[_\s-]?policy|authentication|insufficient\s+quota|quota\s+exceeded|rate\s+limit|billing|spend\s+limit|credit\s+balance|bound\s+to\s+a\s+different\s+conversation)\b|\b(?:insufficient|exceeded|exhausted)\b.{0,30}\bquota\b|\bquota\b.{0,30}\b(?:exceeded|exhausted|insufficient)\b|\bmodel\b.{0,40}\b(?:not\s+found|does\s+not\s+exist|unavailable|not\s+available)\b)/.source}`,
  "i",
);
const GENERIC_INPUT_VALIDATION_TEXT = /\b(?:invalid|unsupported|not supported|unknown|unrecognized|must be|expected|should be|schema|validat(?:e|ion)|malformed|bad request|rejected|illegal|unexpected|missing|required|cannot|unable|failed)\b/i;
const COMPACTION_TRIGGER_REJECTION = /(?:\b(?:invalid|unsupported|unknown|unrecognized|not supported|must be one of|supported values)\b[\s\S]{0,80}\bcompaction_trigger\b|\bcompaction_trigger\b[\s\S]{0,80}\b(?:invalid|unsupported|unknown|unrecognized|not supported|must be one of|supported values)\b)/i;
const INPUT_INDEX_TYPE_REJECTION = /(?:(?<pathA>\binput(?:\[\d+\]|\.\d+)\.type\b)[\s\S]{0,120}\b(?:must be one of|invalid|unsupported|not supported|expected|should be|unknown|unrecognized|supported values)\b|\b(?:must be one of|invalid|unsupported|not supported|expected|should be|unknown|unrecognized|supported values)\b[\s\S]{0,120}(?<pathB>\binput(?:\[\d+\]|\.\d+)\.type\b))/i;
const INPUT_ITEM_TYPE_REJECTION = /(?:\b(?:invalid|unsupported|unknown|unrecognized)\s+input[\s_-]+item(?:\s+type)?\b|\binput[\s_-]+item(?:\s+type)?\b[\s\S]{0,60}\b(?:invalid|unsupported|not supported|unknown|unrecognized|must be one of|supported values)\b)/i;
const CODEX_SPECIFIC_ITEM_TYPE_REJECTION = /(?:\b(?:invalid|unsupported|unknown|unrecognized)\b[\s\S]{0,80}\b(?:agent_message|custom_tool_call|custom_tool_call_output|compaction_trigger)\b|\b(?:agent_message|custom_tool_call|custom_tool_call_output|compaction_trigger)\b[\s\S]{0,80}\b(?:invalid|unsupported|unknown|unrecognized|not supported|must be one of|supported values|should be)\b)/i;
const COMPACTION_ITEM_TYPE_REJECTION = /(?:\b(?:invalid|unsupported|unknown|unrecognized)\s+(?:value|variant|type|item(?:\s+type)?|input[\s_-]+item(?:\s+type)?)\s*[:=]?\s*['"`]?compaction['"`]?\b|\b(?:type|variant|value)\s*[:=]?\s*['"`]compaction['"`][\s\S]{0,60}\b(?:invalid|unsupported|unknown|unrecognized|not supported|must be one of|supported values)\b|['"`]compaction['"`]\s+(?:is\s+)?(?:invalid|unsupported|unknown|unrecognized|not supported|must be one of))/i;

function extractDetailValidation(value) {
  if (typeof value?.detail === "string") return { param: undefined, text: value.detail };
  if (!Array.isArray(value?.detail)) return null;
  for (const entry of value.detail) {
    if (!entry || typeof entry !== "object") continue;
    const loc = Array.isArray(entry.loc) ? entry.loc : [];
    const inputAt = loc.indexOf("input");
    if (inputAt < 0) continue;
    let param = "input", valid = true;
    for (const seg of loc.slice(inputAt + 1)) {
      if (typeof seg === "number" && Number.isInteger(seg) && seg >= 0 || typeof seg === "string" && /^\d+$/.test(seg)) param += `[${seg}]`;
      else if (typeof seg === "string" && /^[a-z_][a-z\d_]*$/i.test(seg)) param += `.${seg}`;
      else { valid = false; break; }
    }
    if (valid && RESPONSES_INPUT_PARAM.test(param)) {
      return { param: safeUpstreamParameter(param), text: typeof entry.msg === "string" ? entry.msg : "" };
    }
  }
  return null;
}

function matchResponsesInputItemRejection(text) {
  if (typeof text !== "string" || !text || text.length > 65536) return null;
  const indexed = INPUT_INDEX_TYPE_REJECTION.exec(text);
  if (indexed) return safeUpstreamParameter(indexed.groups.pathA || indexed.groups.pathB) || "input";
  if (INPUT_ITEM_TYPE_REJECTION.test(text) || CODEX_SPECIFIC_ITEM_TYPE_REJECTION.test(text) || COMPACTION_ITEM_TYPE_REJECTION.test(text)) {
    return "input";
  }
  return null;
}

export function isResponsesCompactionInputRejection(status, text, { value, classified } = {}) {
  if (![400, 422].includes(status)) return false;
  let parsed = value;
  if (parsed === undefined) {
    if (typeof text !== "string" || !text || text.length > 65536) return false;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  const error = parsed?.error ?? parsed;
  const detail = parsed && typeof parsed === "object" && !parsed.error ? extractDetailValidation(parsed) : null;
  const message = typeof error === "string" ? error
    : typeof error?.message === "string" ? error.message
      : detail?.text || "";
  if (message.length > 65536) return false;
  const resolved = classified !== undefined ? classified : classifyUpstreamError(parsed, status);
  if (resolved && !["invalid_request_error", "unsupported_parameter", "compaction_unavailable"].includes(resolved.code)) return false;
  const rawCodes = [error?.code, error?.upstream_code, error?.type]
    .filter(item => typeof item === "string")
    .map(item => item.trim().toLowerCase());
  if (rawCodes.some(item => COMPACTION_NON_FALLBACK_CODES.has(item))) return false;
  const isApiSanitized = /^ccdx_api_http_(?:400|422)$/.test(error?.code || "") && typeof error?.upstream_code === "string";
  if (!isApiSanitized && message && NON_FALLBACK_ERROR_TEXT.test(message)) return false;
  const rawParam = typeof error?.param === "string" ? error.param.trim()
    : typeof error?.parameter === "string" ? error.parameter.trim()
      : detail?.param || "";
  if (rawParam) {
    if (!RESPONSES_INPUT_PARAM.test(rawParam)) return false;
    if (rawCodes.some(item => COMPACTION_FALLBACK_PARAM_CODES.has(item))) return true;
    if (detail?.param) return true;
    return !message.trim() || GENERIC_INPUT_VALIDATION_TEXT.test(message);
  }
  return Boolean(matchResponsesInputItemRejection(message));
}

const GENERIC_STRUCTURED_CODES = new Set(["invalid_request_error", "unsupported_parameter"]);
const CLAUSE_BOUNDARY_PATTERN = /(?:[;；\r\n]+|[.!?]+(?:\s+|$)|[。！？]+)/;
const CLAUSE_BOUNDARY_GLOBAL_PATTERN = new RegExp(CLAUSE_BOUNDARY_PATTERN.source, "g");
const CLAUSE_HARD_SPLIT_PATTERN = /(?:[;；\r\n]+|[.!?]+(?:\s+|$)|[。！？，|]+|\s+[—–-]\s+|[:：]\s*(?=(?:(?:the|this|that|your|our|its|model(?:'s)?|maximum|max)\s+){0,4}(?:context[\s_-]+(?:length|window)|(?:input|prompt)\s+tokens?(?:\s+count)?|request[\s_-]+(?:body|entity|size)|http[\s_-]+body|payload|body|content[\s_-]*length|size)\b|上下文|请求体)|\s+(?:and|but|while|whereas|although|though)\s+(?=(?:(?:the|this|that|your|our|its|model(?:'s)?|maximum|max)\s+){0,4}(?:context[\s_-]+(?:length|window)\s+(?:is|are|was|were)\b|(?:request[\s_-]+(?:body|entity|size)|http[\s_-]+body|payload|body)\s+(?:exceed(?:s|ed|ing)?|is\s+too\s+(?:big|large))\b|(?:input|prompt)\s+tokens?(?:\s+count)?\s+(?:of\s+\d[\d,]*\s+)?exceed(?:s|ed|ing)?\b)))/i;
const CLAUSE_PREDICATE_PATTERN = /(?:\b(?:is|are|was|were|has|have|had|exceed(?:s|ed|ing)?|rejected|failed|too\s+(?:long|large|big|many))\b|[><=]|超过?|太大|过长|过大)/i;
const PARENTHETICAL_CLAUSE_PATTERN = /[（(]([^()（）]{1,240})[)）]/g;
const PARENTHETICAL_HAS_CLAUSE_PREDICATE = /(?:\b(?:is|are|was|were|exceed(?:s|ed|ing)?|too\s+(?:long|large))\b|(?:\bcontext[\s_-]*(?:length|window)|上下文(?:长度|窗口)?)\s*[:：]|(?:为|是|超过?))/i;
const EXTRACT_PREFIX_SEPARATOR_GLOBAL_PATTERN = /(?:[:：]|[，|]+|\s+[—–-]\s+|,\s+(?:(?:and|but|yet|so|nor|or|however|while|whereas|although|though)\b)?|\s+(?:and|but|while|whereas|although|though)\s+(?=(?:(?:the|this|that|your|our|its|model(?:'s)?|maximum|max)\s+){0,4}(?:input|prompt)\s+tokens?(?:\s+count)?\b))/gi;
const EXTRACT_SUFFIX_SEPARATOR_PATTERN = /(?:[，|]+|\s+[—–-]\s+|,\s+(?!(?:which|that)\b)|\s+(?:and|but|while|whereas|although|though)\s+(?=(?:(?:the|this|that|your|our|its|model(?:'s)?|maximum|max)\s+){0,4}context[\s_-]+(?:length|window)\s+(?:is|are|was|were)\b))/i;
const CLAUSE_CONTEXT_OVERFLOW_PROSE_TEXT = /(?:context[\s_-]+(?:length|window)|(?:input|prompt)\s+tokens?|(?:input|prompt)\s+token\s+count|上下文)(?:(?!\b(?:[kmgt]i?b|bytes?)\b|\b(?:payload|request[\s_-]+body|http[\s_-]+body|body[\s_-]+(?:size|length|limit)|(?:request[\s_-]+)?entity|content[\s_-]*length|request[\s_-]+size)\b|请求体|负载大小|实体过大|字节).){0,80}(?:exceed(?!\w*\s+(?:the\s+)?(?:(?:maximum|max|allowed)\s+)?\d[\d.,]*\s*(?:[kmgt]i?b|bytes?)\b)|too (?:long|large)|超(?!过?\s*\d[\d.,]*\s*(?:[kmgt]i?b|bytes?|字节))|超过(?!\s*\d[\d.,]*\s*(?:[kmgt]i?b|bytes?|字节)))|(?:exceed|超)(?:(?!,\s|[:：]|\b(?:[kmgt]i?b|bytes?)\b).){0,60}(?:\bcontext[\s_-]*(?:length|window|limit|size|budget|capacity|tokens?)\b(?!\s+(?:is|are|was|were)\b)|上下文(?:长度|窗口|上限|限制)(?!\s*(?:为|是)))|\bprompt is too long\b/i;
const MULTI_SENTENCE_CONTEXT_OVERFLOW_PROSE_TEXT = /maximum context length is \d[\d,]{0,11}(?:\.\d+)?[km]? tokens[\s\S]{0,80}resulted in \d[\d,]{0,11}(?:\.\d+)?[km]? tokens/i;
const HTTP_413_PAYLOAD_OR_BYTE_SIZE_TEXT = /(?:(?:\b\d[\d.,]*\s*|\b)(?:[kmgt]i?b|bytes?)\b|\b(?:payload|request[\s_-]+body|http[\s_-]+body|body[\s_-]+(?:size|length|limit)|(?:request[\s_-]+)?entity|content[\s_-]*length|request[\s_-]+size)\b|请求体|负载大小|实体过大|字节)/i;
const EXPLICIT_TOKEN_OR_CONTEXT_WINDOW_TEXT = /(?:\b(?:tokens?|context[\s_-]*(?:length|window))\b|上下文(?:长度|窗口))/i;
const MAXIMUM_ALLOWED_TOKENS_PATTERN = /maximum number of tokens allowed\s*\(\s*(\d(?:,?\d){0,11})(?![\da-zA-Z_%])(?!,\d)(?!\.\d)\s*\)/i;
const MAXIMUM_BOUND_PATTERN = /(?:maximum(?: (?:context length|number of tools|tokens))?(?: is| of)?|at most|must be (?:less than or equal to|<=)|最多|上限(?:为)?)\s*[:=]?\s*(\d(?:,?\d){0,11})(?![\da-zA-Z_%])(?!,\d)(?!\.\d)(?!\s*(?:[kmgt](?:i?b)?|bytes?|m?s)\b)(?!\s*%)/i;
const EXCEED_LIMIT_BOUND_PATTERN = /(?:exceed(?:s|ed|ing)?|over)\s+(?:the\s+)?(?:(?:model(?:'s)?|maximum|max|allowed|context(?:\s+(?:window|length))?|prompt|input|output|token|tokens|tool|tools)\s+){0,4}limit(?:\s+of)?\s*[:=]?\s*(\d(?:,?\d){0,11})(?![\da-zA-Z_%])(?!,\d)(?!\.\d)(?!\s*(?:[kmgt](?:i?b)?|bytes?|m?s)\b)(?!\s*%)/i;
const CLAUSE_PROMPT_LIMIT_TEXT = /\b(?:input|prompt)\s+(?:tokens?(?:\s+(?:count|limit))?|limit)\b/i;
const CLAUSE_CONTEXT_LIMIT_TEXT = /\bcontext[\s_-]+(?:length|window)\b/i;

function splitProseClauses(text) {
  const extracted = [];
  const stripped = text.replace(PARENTHETICAL_CLAUSE_PATTERN, (full, inner) => {
    if (!PARENTHETICAL_HAS_CLAUSE_PREDICATE.test(inner)) return full;
    extracted.push(inner);
    return " ";
  });
  const clauses = [];
  for (const segment of [stripped, ...extracted]) {
    for (const part of segment.split(CLAUSE_HARD_SPLIT_PATTERN)) {
      let current = "";
      for (const piece of part.split(/,\s+/)) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        if (!current) {
          current = trimmed;
        } else if (CLAUSE_PREDICATE_PATTERN.test(current)) {
          clauses.push(current);
          current = trimmed;
        } else {
          current = `${current}, ${trimmed}`;
        }
      }
      if (current) clauses.push(current);
    }
  }
  return clauses;
}

function isContextOverflowProse(text, status) {
  if (MULTI_SENTENCE_CONTEXT_OVERFLOW_PROSE_TEXT.test(text)) return true;
  for (const clause of splitProseClauses(text)) {
    if (status === 413
      && HTTP_413_PAYLOAD_OR_BYTE_SIZE_TEXT.test(clause)
      && !EXPLICIT_TOKEN_OR_CONTEXT_WINDOW_TEXT.test(clause)) {
      continue;
    }
    if (CLAUSE_CONTEXT_OVERFLOW_PROSE_TEXT.test(clause)) return true;
  }
  return false;
}

function extractMatchClause(text, match) {
  const matchStart = match.index;
  const matchEnd = matchStart + match[0].length;
  const before = text.slice(0, matchStart);
  const after = text.slice(matchEnd);

  let start = 0;
  for (const boundary of before.matchAll(CLAUSE_BOUNDARY_GLOBAL_PATTERN)) {
    start = boundary.index + boundary[0].length;
  }

  let end = text.length;
  const afterBoundary = CLAUSE_BOUNDARY_PATTERN.exec(after);
  if (afterBoundary) end = matchEnd + afterBoundary.index;

  let clause = text.slice(start, end);
  const suffixInClause = text.slice(matchEnd, end);
  const suffixSeparator = EXTRACT_SUFFIX_SEPARATOR_PATTERN.exec(suffixInClause);
  if (suffixSeparator) {
    const trimmed = text.slice(start, matchEnd + suffixSeparator.index);
    if (CLAUSE_PROMPT_LIMIT_TEXT.test(trimmed) || CLAUSE_CONTEXT_LIMIT_TEXT.test(trimmed)) {
      end = matchEnd + suffixSeparator.index;
      clause = trimmed;
    }
  }
  for (const paren of text.slice(matchEnd, end).matchAll(PARENTHETICAL_CLAUSE_PATTERN)) {
    if (!PARENTHETICAL_HAS_CLAUSE_PREDICATE.test(paren[1])) continue;
    const trimmed = text.slice(start, matchEnd + paren.index);
    if (CLAUSE_PROMPT_LIMIT_TEXT.test(trimmed) || CLAUSE_CONTEXT_LIMIT_TEXT.test(trimmed)) {
      end = matchEnd + paren.index;
      clause = trimmed;
    }
    break;
  }

  const prefixInClause = text.slice(start, matchStart);
  const separators = [...prefixInClause.matchAll(EXTRACT_PREFIX_SEPARATOR_GLOBAL_PATTERN)];
  for (let i = separators.length - 1; i >= 0; i--) {
    const subClause = clause.slice(separators[i].index + separators[i][0].length);
    if (CLAUSE_PROMPT_LIMIT_TEXT.test(subClause) || CLAUSE_CONTEXT_LIMIT_TEXT.test(subClause)) {
      return subClause;
    }
  }
  return clause;
}

export function classifyUpstreamError(value,status){
  const error=value?.error??value,text=typeof error==="string"?error:typeof error?.message==="string"?error.message:"";
  if(text.length>65536)return null;
  const param=safeUpstreamParameter(error?.param||error?.parameter);
  const range = /^Range of input length should be\s*\[\s*1\s*,\s*(\d{1,9})\s*\]\.?\s*$/i.exec(text.trim());
  const rawCodes=[error?.code,error?.upstream_code,error?.type].filter(item=>typeof item==="string").map(item=>item.trim().toLowerCase());
  const structuredReasons=[error?.code,error?.upstream_code,error?.type].map(item=>safeUpstreamReason(item,status)).filter(Boolean);
  const nonGenericStructured=structuredReasons.filter(reason=>!GENERIC_STRUCTURED_CODES.has(reason.code));
  const explicitStructured=nonGenericStructured.find(reason=>reason.code==="content_policy_violation")
    ||nonGenericStructured.find(reason=>reason.code!=="compaction_unavailable")
    ||nonGenericStructured[0]
    ||null;
  const genericStructured=structuredReasons[0]||null;
  const nonFallbackCode=Boolean(explicitStructured&&explicitStructured.code!=="compaction_unavailable")
    ||rawCodes.some(item=>COMPACTION_NON_FALLBACK_CODES.has(item));
  let code;
  if(!explicitStructured){
    if([400,403,422].includes(status)&&(CONTENT_FILTER_REJECTION_TEXT.test(text)||/(?:output|response|request|content|prompt|message).{0,40}(?:blocked|rejected|flagged|filtered).{0,40}(?:content filter(?:ing)?|usage policy|safety policy|content(?: management)? policy|safeguards?)|(?:violat(?:es?|ing)|against).{0,25}(?:our |the )?(?:usage|content|safety) policy|\bcontent_policy_violation\b/i.test(text)))code="content_policy_violation";
    else if(isAnthropicThinkingBindingMismatchError(status,text))code="thinking_binding_mismatch";
    else if([400,413,422].includes(status)&&range&&Number(range[1])>0&&Number(range[1])<=100000000)code="input_length_invalid";
    else if([400,413,422].includes(status)&&isContextOverflowProse(text,status))code="context_length_exceeded";
    else if([400,422].includes(status)&&/max_(?:completion_)?tokens|max_output_tokens|output token limit|输出.{0,12}(?:上限|限制)/i.test(text)&&/(?:maximum|at most|less than|exceed|between|invalid|unsupported|最多|超过|不支持)/i.test(text))code="output_limit_invalid";
    else if([400,422].includes(status)&&/(?:too many|maximum number of|at most).{0,40}tools|工具.{0,20}(?:过多|超过)/i.test(text))code="tool_limit_exceeded";
    else if([400,422].includes(status)&&/(?:effort|thinking|reasoning).{0,60}(?:not support|unsupported)|not support.{0,60}(?:effort|thinking|reasoning)/i.test(text))code="reasoning_parameter_unsupported";
    else if(!nonFallbackCode&&[400,404,405,422,501].includes(status)&&(
      ["unsupported_compaction","compaction_not_supported"].includes(error?.code)
      ||!NON_FALLBACK_ERROR_TEXT.test(text)&&(
        /^(?:unsupported|unknown|unrecognized) (?:input item(?: type)?|parameter|type)\s*[:=]?\s*["']?compaction_trigger["']?\.?$/i.test(text.trim())
        ||COMPACTION_TRIGGER_REJECTION.test(text)
        ||param?.endsWith(".type")&&/compaction_trigger/i.test(text)&&/unsupported|not supported|supported values|unknown type|invalid|must be one of/i.test(text)
        ||/invalid url.*\/responses\/compact|(?:compaction|\/responses\/compact).{0,40}(?:not supported|unsupported|not implemented|unavailable)/i.test(text)
      )
    ))code="compaction_unavailable";
  }
  const compaction404Candidate = (!explicitStructured || explicitStructured.code === "compaction_unavailable")
    && (!code || code === "compaction_unavailable");
  if (compaction404Candidate && status === 404) {
    if (COMPACTION_404_EXPLICIT_AUTH_TEXT.test(text)) {
      code = "authentication_error";
    } else if (!COMPACTION_404_ROUTE_UNSUPPORTED_TEXT.test(text)) {
      if (COMPACTION_404_DEPLOYMENT_MISSING_TEXT.test(text)) code = "deployment_not_found";
      else if (COMPACTION_404_MODEL_MISSING_TEXT.test(text)) code = "model_not_found";
      else if (COMPACTION_404_AUTH_TEXT.test(text)) code = "authentication_error";
      else if (COMPACTION_404_PERMISSION_TEXT.test(text)) code = "permission_denied";
    }
  }
  const rawParam=typeof error?.param==="string"?error.param.trim():typeof error?.parameter==="string"?error.parameter.trim():"";
  const detail = !explicitStructured && !code && [400, 422].includes(status) && value && typeof value === "object" && !value.error ? extractDetailValidation(value) : null;
  const candidateText = text || detail?.text || "";
  const inputSchemaParam = !explicitStructured && !code && [400, 422].includes(status)
    && !nonFallbackCode
    && !NON_FALLBACK_ERROR_TEXT.test(candidateText)
    && (!rawParam || RESPONSES_INPUT_PARAM.test(rawParam))
    ? (matchResponsesInputItemRejection(candidateText) || (detail?.param && detail.param !== "input" ? detail.param : null))
    : null;
  const compactionOverride = explicitStructured?.code === "compaction_unavailable" && code && code !== "compaction_unavailable"
    ? safeUpstreamReason(code, status)
    : null;
  const selected = compactionOverride || explicitStructured || safeUpstreamReason(code, status) || (nonFallbackCode ? null : genericStructured) || (inputSchemaParam ? safeUpstreamReason("invalid_request_error", status) : null);
  if(!selected)return null;
  const inferred = selected.code === "output_limit_invalid" ? /\b(max_(?:completion_)?tokens|max_output_tokens)\b/i.exec(text)?.[1]?.toLowerCase()
    : selected.code === "tool_limit_exceeded" ? "tools"
      : !param && inputSchemaParam && ["invalid_request_error", "unsupported_parameter"].includes(selected.code) ? inputSchemaParam
        : undefined;
  const bounds = {};
  let maximumMatch = null;
  if (selected.code === "input_length_invalid" && range && Number(range[1]) > 0 && Number(range[1]) <= 100000000) bounds.maximum = Number(range[1]);
  if (["input_length_invalid", "output_limit_invalid", "tool_limit_exceeded", "context_length_exceeded", "context_window_exceeded"].includes(selected.code)
    && Number.isSafeInteger(error?.maximum) && error.maximum > 0 && error.maximum <= 100000000) bounds.maximum = error.maximum;
  if (!bounds.maximum && ["output_limit_invalid", "tool_limit_exceeded", "context_length_exceeded", "context_window_exceeded"].includes(selected.code)) {
    const match = MAXIMUM_ALLOWED_TOKENS_PATTERN.exec(text)
      || EXCEED_LIMIT_BOUND_PATTERN.exec(text)
      || MAXIMUM_BOUND_PATTERN.exec(text);
    const n = match && Number(match[1].replaceAll(",", ""));
    if (Number.isSafeInteger(n) && n > 0 && n <= 100000000) {
      bounds.maximum = n;
      maximumMatch = match;
    }
  }
  const result = { ...selected, ...(param || inferred ? { parameter: param || inferred } : {}), ...bounds,
    message: selected.code === "input_length_invalid" && bounds.maximum ? `Range of input length should be [1, ${bounds.maximum}].`
      : selected.message + (param ? " Parameter: " + param + "." : "") + (bounds.maximum ? " Reported maximum: " + bounds.maximum + "." : "") };
  const maximumClause = maximumMatch ? extractMatchClause(text, maximumMatch) : null;
  const promptMaximum = bounds.maximum !== undefined && (
    selected.code === "input_length_invalid"
    || rawCodes.includes("model_max_prompt_tokens_exceeded")
    || (maximumClause !== null
      && ["context_length_exceeded", "context_window_exceeded"].includes(selected.code)
      && !CLAUSE_CONTEXT_LIMIT_TEXT.test(maximumClause)
      && CLAUSE_PROMPT_LIMIT_TEXT.test(maximumClause))
    || (maximumClause === null
      && selected.code === "context_length_exceeded"
      && !CLAUSE_CONTEXT_LIMIT_TEXT.test(text)
      && CLAUSE_PROMPT_LIMIT_TEXT.test(text))
  );
  if (promptMaximum) Object.defineProperty(result, UPSTREAM_LIMIT_KIND, { value: "prompt" });
  return result;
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
export async function readSafeUpstreamReason(response, { signal, timeoutMs = 200, maxBytes = 64 * 1024, missingCallId = false, rootToolSchema = false, geminiThinkingBudget = false, geminiTypeList = false, adaptiveThinking = false, samplingRefusal = false, compactionFallback = false, diagnosticRedact, onSourceLimit } = {}) {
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
    const classified = classifyUpstreamError(value, response.status);
    const compactionParam = classified?.parameter || safeUpstreamParameter(value?.error?.param || value?.error?.parameter || value?.param || value?.parameter);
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
                  : classified?.code === "compaction_unavailable"
                    ? classified
                    : compactionFallback && isResponsesCompactionInputRejection(response.status, text, { value, classified })
                      ? { code: "ccdx_compaction_input_rejected", ...(compactionParam ? { parameter: compactionParam } : {}), message: "The source rejected the native compression input." }
                      : classified;
    if (!diagnosticRedact) return reason;
    const error = value?.error ?? value, message = typeof error === "string" ? error : error?.message;
    if (typeof message !== "string") return reason;
    const withDiagnostic = { ...reason, diagnostic_message: boundedDiagnosticText(diagnosticRedact(message), { maxChars: 512 }) };
    if (reason?.[UPSTREAM_LIMIT_KIND]) Object.defineProperty(withDiagnostic, UPSTREAM_LIMIT_KIND, { value: reason[UPSTREAM_LIMIT_KIND] });
    return withDiagnostic;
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
