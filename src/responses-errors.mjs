import { sendUpstreamError } from "./http-transport.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { upstreamErrorEvidence } from "./response-failures.mjs";
import { classifyUpstreamError, safeUpstreamReason } from "./safe-upstream-error.mjs";
import { responseFailedEvent } from "./stream-errors.mjs";
import { markResponseTerminal, markStreamFailure } from "./stream-performance.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";

const CONTEXT_OVERFLOW_CODES = new Set([
  "context_length_exceeded",
  "context_window_exceeded",
]);

export function isContextOverflowReason(classified) {
  return Boolean(classified && CONTEXT_OVERFLOW_CODES.has(classified.code));
}

const GENERIC_FALLBACK_CODES = new Set([
  "invalid_request_error",
  "unsupported_parameter",
  "compaction_unavailable",
]);

export function classifyResponsesContextOverflow(value, status = 400) {
  const classified = classifyUpstreamError(value, status);
  if (classified) return isContextOverflowReason(classified) ? classified : null;
  const error = value?.error && typeof value.error === "object" && !Array.isArray(value.error)
    ? value.error
    : value && typeof value === "object" && !Array.isArray(value)
      ? value
      : null;
  if (!error) return null;
  const structured = [error.code, error.upstream_code, error.type]
    .map((candidate) => safeUpstreamReason(candidate, status))
    .filter(Boolean);
  if (structured.some((reason) => reason.code === "content_policy_violation")) return null;
  const primary = structured.find((reason) => !GENERIC_FALLBACK_CODES.has(reason.code)) || null;
  return isContextOverflowReason(primary) ? primary : null;
}

export function normalizeResponsesContextOverflowError(rawError, { status = 400 } = {}) {
  const candidate = rawError && typeof rawError === "object" && !Array.isArray(rawError)
    ? (rawError.error !== undefined ? rawError : { error: rawError })
    : rawError;
  const classified = classifyResponsesContextOverflow(candidate, status);
  if (!classified) return rawError;
  const source = rawError && typeof rawError === "object" && !Array.isArray(rawError)
    ? (rawError.error && typeof rawError.error === "object" && !Array.isArray(rawError.error) ? rawError.error : rawError)
    : typeof rawError === "string" && rawError.trim()
      ? { message: rawError }
      : null;
  return sanitizeContextOverflowSseError(source, classified);
}

function sanitizeContextOverflowSseError(rawError, classified) {
  const error = rawError && typeof rawError === "object" && !Array.isArray(rawError)
    ? rawError
    : null;
  const rawType = typeof error?.type === "string" ? error.type.trim() : "";
  const type = rawType && rawType !== "api_error" && rawType !== "error"
    ? rawType
    : "invalid_request_error";
  const message = typeof error?.message === "string" && error.message.trim()
    ? error.message
    : classified.message;
  const upstreamCode = typeof error?.upstream_code === "string" && error.upstream_code.trim()
    ? error.upstream_code.trim()
    : null;
  return {
    type,
    code: "context_length_exceeded",
    message,
    ...(upstreamCode ? { upstream_code: upstreamCode } : {}),
  };
}

export function normalizeResponsesUpstreamErrorBody(status, text) {
  if (![400, 413, 422].includes(status) || typeof text !== "string" || !text.trim()) return null;
  let parsed;
  let isJson = false;
  try {
    parsed = JSON.parse(text);
    isJson = true;
  } catch {
    parsed = text;
  }
  const classified = classifyResponsesContextOverflow(parsed, status);
  if (!classified) return null;
  if (isJson && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const error = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error
      : null;
    if (error) {
      const sseError = sanitizeContextOverflowSseError(error, classified);
      const needsCode = error.code !== "context_length_exceeded";
      const rawType = typeof error.type === "string" ? error.type.trim() : "";
      const validType = rawType && rawType !== "api_error" && rawType !== "error" ? rawType : null;
      const needsType = !validType || error.type !== validType;
      if (!needsCode && !needsType) {
        return { text, contentType: "application/json", normalized: false, sseError };
      }
      const nextError = {
        ...error,
        code: "context_length_exceeded",
        ...(needsType ? { type: validType || "invalid_request_error" } : {}),
      };
      return {
        text: JSON.stringify({ ...parsed, error: nextError }),
        contentType: "application/json",
        normalized: true,
        sseError,
      };
    }
    const message = typeof parsed.error === "string" && parsed.error.trim()
      ? parsed.error
      : typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message
        : classified.message;
    const sseError = sanitizeContextOverflowSseError({ message }, classified);
    return {
      text: JSON.stringify({ error: sseError }),
      contentType: "application/json",
      normalized: true,
      sseError,
    };
  }
  const sseError = sanitizeContextOverflowSseError(null, classified);
  return {
    text: JSON.stringify({ error: sseError }),
    contentType: "application/json",
    normalized: true,
    sseError,
  };
}

export function sendResponsesUpstreamError(res, response, text, options = {}) {
  const { stream = false, model, ...transportOptions } = options;
  const normalized = normalizeResponsesUpstreamErrorBody(response?.status, text);
  if (stream && normalized) {
    const context = currentRequestContext();
    const upstreamStatus = response?.status || 400;
    const resolvedModel = model || context?.model || context?.requestedModel;
    if (context?.onHttpError) context.onHttpError({
      ...upstreamErrorEvidence(text, { includeMessage: context.includeHttpErrorDetails === true, status: upstreamStatus }),
      origin: "upstream_http",
      headers: response?.headers,
      model_error: true,
      upstream_http_status: upstreamStatus,
    });
    markStreamFailure();
    markResponseTerminal("failed", {
      model: resolvedModel,
      origin: "upstream_http",
    });
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      const headers = safeUpstreamResponseHeaders(response?.headers, {
        contentType: "text/event-stream",
        allowReasoningIncluded: false,
      });
      delete headers["Retry-After"];
      headers["Cache-Control"] = "no-cache";
      headers.Connection = "keep-alive";
      res.writeHead(200, headers);
    }
    const event = responseFailedEvent(normalized.sseError, {
      model: resolvedModel,
      sequenceNumber: 0,
    });
    res.end(`event: response.failed\ndata: ${JSON.stringify(event)}\n\n`);
    return;
  }
  return sendUpstreamError(res, response, text, normalized
    ? { ...transportOptions, wireText: normalized.text, contentType: normalized.contentType }
    : transportOptions);
}
