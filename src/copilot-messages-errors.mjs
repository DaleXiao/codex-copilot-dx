import { boundedDiagnosticText, redactDiagnosticText } from "./diagnostic-text.mjs";
import { httpError, MAX_UPSTREAM_ERROR_BODY_BYTES, readBoundedResponseText } from "./http-transport.mjs";
import { transportErrorDetails } from "./operation-error.mjs";
import { cancelSourceResponse, holdSourceResponse, settleSourceResponse, sourceResponseFeedback } from "./source-response.mjs";
import { upstreamRetryAfter } from "./upstream-headers.mjs";

const SAFE_ERROR_CODE = /^[a-z0-9_.:-]{1,64}$/i;
const BRIDGED_UPSTREAM_RESPONSE = Symbol("bridged upstream response");
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:/-]{1,160}$/;
const REQUEST_ID_HEADERS = [
  "x-request-id",
  "x-github-request-id",
  "x-ms-request-id",
  "request-id",
  "x-correlation-id",
];
const SAFE_RATE_LIMIT_HEADERS = new Set([
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
  "ratelimit-policy",
  "openai-model",
  "openai-processing-ms",
  "traceparent",
]);
const SAFE_RATE_LIMIT_PREFIXES = ["x-ratelimit-", "x-ms-ratelimit-"];
const ADMISSION_STREAM_LIMIT_CODES = new Set([
  "rate_limit_error",
  "rate_limit_exceeded",
  "ramp_limit_exceeded",
  "concurrency_limit",
  "concurrency_limit_exceeded",
  "too_many_concurrent_requests",
  "insufficient_quota",
  "credit_balance_exhausted",
  "quota_exceeded",
  "model_quota_exceeded",
  "enforced_spend_limit_reached",
]);

const isObject = value => Boolean(value && typeof value === "object" && !Array.isArray(value));

export const abortError = signal => signal?.reason instanceof Error
  ? signal.reason
  : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

export function unsupportedRequest(code, message, param) {
  return Object.assign(httpError(message, 400), {
    code,
    errorType: "invalid_request_error",
    ...(param ? { param } : {}),
  });
}

export function incompleteStreamError(message = "Copilot stream ended before completing the response for Claude App.") {
  return Object.assign(httpError(message, 502), { code: "ccdx_upstream_stream_incomplete" });
}

export function safeErrorCode(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_ERROR_CODE.test(trimmed)) return undefined;
  return redactDiagnosticText(trimmed) === trimmed ? trimmed : undefined;
}

export function extractUpstreamError(payload) {
  if (!isObject(payload)) return null;
  if (isObject(payload.response?.error)) return payload.response.error;
  if (typeof payload.response?.error === "string" && payload.response.error.trim()) {
    return extractUpstreamError(payload.response);
  }
  if (isObject(payload.error)) return payload.error;
  if (typeof payload.error === "string" && payload.error.trim()) {
    const bareCode = safeErrorCode(payload.error);
    const description = typeof payload.error_description === "string" && payload.error_description.trim()
      ? payload.error_description
      : typeof payload.message === "string" && payload.message.trim()
        ? payload.message
        : payload.error;
    const explicitPayloadCode = typeof payload.code === "string" && payload.code.trim() ? payload.code : undefined;
    const explicitPayloadType = typeof payload.error_type === "string" && payload.error_type.trim()
      ? payload.error_type
      : typeof payload.type === "string" && payload.type.trim() && payload.type !== "error"
        ? payload.type
        : undefined;
    const explicitUpstreamCode = typeof payload.upstream_code === "string" && payload.upstream_code.trim()
      ? payload.upstream_code
      : undefined;
    const code = explicitPayloadCode || bareCode;
    const type = explicitPayloadType || (bareCode && bareCode !== code ? bareCode : undefined);
    const upstreamCode = explicitUpstreamCode || (bareCode && bareCode !== code && bareCode !== type ? bareCode : undefined);
    return {
      ...(code ? { code } : {}),
      ...(type ? { type } : {}),
      ...(upstreamCode ? { upstream_code: upstreamCode } : {}),
      ...(typeof payload.param === "string" ? { param: payload.param } : {}),
      ...(Number.isSafeInteger(payload.limit) ? { limit: payload.limit } : {}),
      ...(isObject(payload.details) ? { details: payload.details } : {}),
      message: description,
    };
  }
  if (payload.type === "error" || payload.status === "failed") {
    return {
      ...(typeof payload.code === "string" ? { code: payload.code } : {}),
      ...(typeof payload.error_type === "string" ? { type: payload.error_type }
        : typeof payload.type === "string" && payload.type !== "error" ? { type: payload.type } : {}),
      ...(typeof payload.message === "string" ? { message: payload.message } : {}),
      ...(typeof payload.param === "string" ? { param: payload.param } : {}),
      ...(Number.isSafeInteger(payload.limit) ? { limit: payload.limit } : {}),
      ...(isObject(payload.details) ? { details: payload.details } : {}),
      ...(typeof payload.upstream_code === "string" ? { upstream_code: payload.upstream_code } : {}),
    };
  }
  if (typeof payload.message === "string" && payload.message.trim()) {
    return {
      ...(typeof payload.code === "string" ? { code: payload.code } : {}),
      ...(typeof payload.type === "string" ? { type: payload.type } : {}),
      message: payload.message,
    };
  }
  return null;
}

function classifyAnthropicSemanticError(raw, httpStatus) {
  const value = String(raw || "").toLowerCase();
  if (!value) return null;
  if (/rate_limit|ramp_limit|quota|concurrency|too_many_concurrent|parallel_requests|credit_balance|spend_limit/.test(value)) {
    return { type: "rate_limit_error", status: httpStatus || 429 };
  }
  if (/overloaded|capacity|server_overloaded|service_unavailable/.test(value)) {
    return { type: "overloaded_error", status: httpStatus || 529 };
  }
  if (/invalid_request|context_length|max_tokens|content_filter|bad_request/.test(value)) {
    return { type: "invalid_request_error", status: httpStatus || 400 };
  }
  if (value === "authentication_error") return { type: "authentication_error", status: httpStatus || 401 };
  if (value === "permission_error") return { type: "permission_error", status: httpStatus || 403 };
  if (value === "not_found_error") return { type: "not_found_error", status: httpStatus || 404 };
  if (value === "request_too_large") return { type: "request_too_large", status: httpStatus || 413 };
  return null;
}

export function mapAnthropicErrorType(code, type, httpStatus) {
  const semantic = classifyAnthropicSemanticError(code, httpStatus)
    || classifyAnthropicSemanticError(type, httpStatus);
  if (semantic) return semantic;
  if (httpStatus === 429) return { type: "rate_limit_error", status: 429 };
  if (httpStatus === 401) return { type: "authentication_error", status: 401 };
  if (httpStatus === 403) return { type: "permission_error", status: 403 };
  if (httpStatus === 404) return { type: "not_found_error", status: 404 };
  if (httpStatus === 413) return { type: "request_too_large", status: 413 };
  if (httpStatus === 529 || httpStatus === 503) return { type: "overloaded_error", status: httpStatus };
  if (httpStatus === 400 || httpStatus === 422) return { type: "invalid_request_error", status: httpStatus };
  return { type: "api_error", status: httpStatus || 502 };
}

function normalizeAdmissionLimitCode(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  if (ADMISSION_STREAM_LIMIT_CODES.has(raw)) return raw;
  const lower = raw.toLowerCase();
  if (ADMISSION_STREAM_LIMIT_CODES.has(lower)) return lower;
  if (/insufficient_quota|credit_balance|spend_limit|quota/.test(lower)) return "quota_exceeded";
  if (/concurr|too_many_concurrent|parallel_requests/.test(lower)) return "concurrency_limit_exceeded";
  if (/rate_limit|ramp_limit/.test(lower)) return "rate_limit_error";
  return "";
}

export function admissionStreamError(rawError) {
  const base = isObject(rawError) ? rawError : null;
  if (!base) return rawError;
  const candidates = [
    base.details?.error_code,
    base.upstream_code,
    base.code,
    base.type,
  ];
  let limitCode = "";
  for (const candidate of candidates) {
    const raw = typeof candidate === "string" ? candidate.trim() : "";
    if (raw && ADMISSION_STREAM_LIMIT_CODES.has(raw)) {
      limitCode = raw;
      break;
    }
  }
  if (!limitCode) {
    for (const candidate of candidates) {
      const normalized = normalizeAdmissionLimitCode(candidate);
      if (normalized) {
        limitCode = normalized;
        break;
      }
    }
  }
  if (!limitCode) return rawError;
  const firstSlot = base.details?.error_code || base.upstream_code || base.code || base.type;
  if (firstSlot === limitCode) return rawError;
  if (isObject(base.details)) {
    return { ...base, details: { ...base.details, error_code: limitCode } };
  }
  return { ...base, upstream_code: limitCode };
}

export function sanitizeUpstreamError(rawError, {
  status: httpStatus,
  rawText = "",
  fallbackMessage = "Copilot failed to complete the request for Claude App.",
} = {}) {
  const error = isObject(rawError) ? rawError : {};
  const candidateCodes = [error.code, error.details?.error_code, error.upstream_code]
    .map(safeErrorCode)
    .filter(Boolean);
  const explicitCode = candidateCodes[0];
  const semanticCode = candidateCodes.find(candidate => classifyAnthropicSemanticError(candidate, httpStatus));
  const rawType = safeErrorCode(error.type) || "";
  const { type, status } = mapAnthropicErrorType(semanticCode || explicitCode, rawType, httpStatus);
  const code = explicitCode || (rawType && rawType !== type ? rawType : undefined);
  const textMessage = typeof error.message === "string" && error.message.trim()
    ? boundedDiagnosticText(error.message, { maxChars: 240, fallback: "" })
    : rawText && !/^\s*</.test(rawText)
      ? boundedDiagnosticText(rawText, { maxChars: 240, fallback: "" })
      : "";
  const message = textMessage || fallbackMessage;
  return { status, error: { type, ...(code ? { code } : {}), message } };
}

export function bridgeResponseHeaders(upstreamHeaders, contentType) {
  const out = {};
  if (contentType) out["Content-Type"] = contentType;
  const retryAfter = upstreamRetryAfter(upstreamHeaders);
  if (retryAfter !== null) out["Retry-After"] = retryAfter;
  const shouldRetry = upstreamHeaders?.get?.("x-should-retry")?.trim().toLowerCase();
  if (shouldRetry === "false") out["X-Should-Retry"] = "false";
  if (upstreamHeaders && typeof upstreamHeaders[Symbol.iterator] === "function") {
    for (const [rawName, value] of upstreamHeaders) {
      const name = String(rawName).toLowerCase();
      if (!SAFE_RATE_LIMIT_HEADERS.has(name) && !SAFE_RATE_LIMIT_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
      if (typeof value === "string" && value.trim()) out[rawName] = value;
    }
  }
  for (const name of REQUEST_ID_HEADERS) {
    const id = upstreamHeaders?.get?.(name)?.trim();
    if (id && SAFE_REQUEST_ID.test(id)) {
      out[name] = id;
      break;
    }
  }
  return out;
}

export function classifyBridgeStreamError(error, invalidReplyError) {
  if (error?.code === "ccdx_copilot_messages_reply_invalid" || error instanceof SyntaxError) {
    return { type: "api_error", code: invalidReplyError.code, message: invalidReplyError.message };
  }
  if (error?.code === "ccdx_upstream_stream_incomplete") {
    return { type: "api_error", code: error.code, message: error.message };
  }
  const diagnostic = transportErrorDetails(error);
  const hasKnownTransport = diagnostic.code !== "unknown" || diagnostic.phase !== "unknown";
  const message = diagnostic.code !== "unknown"
    ? diagnostic.phase !== "unknown"
      ? `Copilot stream failed during ${diagnostic.phase} (${diagnostic.code}).`
      : `Copilot stream failed (${diagnostic.code}).`
    : "Copilot stream was interrupted before completion.";
  return {
    type: "api_error",
    code: "ccdx_upstream_stream_error",
    ...(hasKnownTransport ? { diagnostic } : {}),
    message,
  };
}

export function classifyBridgeBodyError(error) {
  const raw = transportErrorDetails(error);
  const diagnostic = {
    ...raw,
    phase: raw.phase !== "unknown" ? raw.phase : "response",
  };
  const statusCode = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
    ? error.statusCode
    : 502;
  const directCode = safeErrorCode(error?.code);
  const code = (directCode && /^[A-Za-z0-9_-]{1,64}$/.test(directCode) ? directCode : undefined)
    || (diagnostic.code !== "unknown" ? diagnostic.code : "ccdx_upstream_response_read_error");
  const message = diagnostic.code !== "unknown"
    ? `Copilot response body failed during ${diagnostic.phase} (${diagnostic.code}).`
    : "Copilot response body read was interrupted before completion.";
  return Object.assign(httpError(message, statusCode), {
    code,
    transport: diagnostic,
    cause: error,
  });
}

export function tagBridgedUpstreamResponse(response, { upstreamStatus, origin } = {}) {
  if (response && typeof response === "object" && Number.isInteger(upstreamStatus) && upstreamStatus >= 100 && upstreamStatus <= 599) {
    response[BRIDGED_UPSTREAM_RESPONSE] = {
      upstreamStatus,
      ...(origin ? { origin } : {}),
    };
  }
  return response;
}

export function bridgedUpstreamResponseInfo(response) {
  return response && typeof response === "object" ? response[BRIDGED_UPSTREAM_RESPONSE] || null : null;
}

export async function translateUpstreamErrorResponse(upstream, {
  signal,
  label = "Copilot error reply",
  fallbackMessage = "Copilot failed to complete the request for Claude App.",
} = {}) {
  holdSourceResponse(upstream);
  let raw = "";
  try {
    raw = await readBoundedResponseText(upstream, {
      maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
      signal,
      label,
    });
  } catch (error) {
    if (signal?.aborted) {
      await cancelSourceResponse(upstream).catch(() => {});
      settleSourceResponse(upstream, false);
      throw error;
    }
    raw = "";
  }
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch {}
  const extracted = extractUpstreamError(parsed);
  if (extracted) sourceResponseFeedback(upstream, { error: admissionStreamError(extracted) });
  else if (parsed !== null) sourceResponseFeedback(upstream, parsed);
  else if (raw.trim()) sourceResponseFeedback(upstream, { error: { message: raw.slice(0, 512) } });
  await cancelSourceResponse(upstream).catch(() => {});
  settleSourceResponse(upstream, false);

  const mapped = sanitizeUpstreamError(extracted, {
    status: upstream.status,
    rawText: raw,
    fallbackMessage,
  });
  const headers = bridgeResponseHeaders(upstream.headers, "application/json");
  return tagBridgedUpstreamResponse(
    Response.json({ type: "error", error: mapped.error }, { status: upstream.status, headers }),
    { upstreamStatus: upstream.status, origin: "upstream_http" },
  );
}
