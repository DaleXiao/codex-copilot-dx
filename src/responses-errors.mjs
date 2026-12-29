import { sendUpstreamError } from "./http-transport.mjs";
import { classifyUpstreamError, safeUpstreamReason } from "./safe-upstream-error.mjs";

const CONTEXT_OVERFLOW_CODES = new Set([
  "context_length_exceeded",
  "context_window_exceeded",
]);

export function isContextOverflowReason(classified) {
  return Boolean(classified && CONTEXT_OVERFLOW_CODES.has(classified.code));
}

function classifyContextOverflow(value, status) {
  const classified = classifyUpstreamError(value, status);
  if (isContextOverflowReason(classified)) return classified;
  const error = value?.error && typeof value.error === "object" && !Array.isArray(value.error)
    ? value.error
    : value && typeof value === "object" && !Array.isArray(value)
      ? value
      : null;
  if (!error) return null;
  for (const candidate of [error.upstream_code, error.code, error.type]) {
    const reason = safeUpstreamReason(candidate, status);
    if (isContextOverflowReason(reason)) return reason;
  }
  return null;
}

export function normalizeResponsesContextOverflowError(rawError, { status = 400 } = {}) {
  const candidate = rawError && typeof rawError === "object" && !Array.isArray(rawError)
    ? (rawError.error !== undefined ? rawError : { error: rawError })
    : rawError;
  const classified = classifyContextOverflow(candidate, status);
  if (!classified) return rawError;
  if (rawError && typeof rawError === "object" && !Array.isArray(rawError)) {
    if (rawError.code === "context_length_exceeded") return rawError;
    return {
      ...rawError,
      code: "context_length_exceeded",
    };
  }
  return {
    code: "context_length_exceeded",
    message: typeof rawError === "string" && rawError.trim() ? rawError : classified.message,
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
  const classified = classifyContextOverflow(parsed, status);
  if (!classified) return null;
  if (isJson && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const error = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error
      : null;
    if (error) {
      const needsCode = error.code !== "context_length_exceeded";
      const needsType = !error.type || error.type === "api_error";
      if (!needsCode && !needsType) {
        return { text, contentType: "application/json", normalized: false };
      }
      const nextError = {
        ...error,
        code: "context_length_exceeded",
        ...(needsType ? { type: "invalid_request_error" } : {}),
      };
      return {
        text: JSON.stringify({ ...parsed, error: nextError }),
        contentType: "application/json",
        normalized: true,
      };
    }
    const message = typeof parsed.error === "string" && parsed.error.trim()
      ? parsed.error
      : typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message
        : classified.message;
    return {
      text: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message,
        },
      }),
      contentType: "application/json",
      normalized: true,
    };
  }
  return {
    text: JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: classified.message,
      },
    }),
    contentType: "application/json",
    normalized: true,
  };
}

export function sendResponsesUpstreamError(res, response, text, options = {}) {
  const normalized = normalizeResponsesUpstreamErrorBody(response?.status, text);
  return sendUpstreamError(res, response, text, normalized
    ? { ...options, wireText: normalized.text, contentType: normalized.contentType }
    : options);
}
