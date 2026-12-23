import { boundedDiagnosticText, redactDiagnosticText } from "./diagnostic-text.mjs";
import { httpError, MAX_UPSTREAM_ERROR_BODY_BYTES, isUpstreamErrorBodyTimedOut, markUpstreamErrorBodyTimedOut, readBoundedErrorBodyText } from "./http-transport.mjs";
import { transportErrorDetails } from "./operation-error.mjs";
import { ADMISSION_STREAM_LIMIT_CODES } from "./source-admission.mjs";
import { cancelSourceResponse, holdSourceResponse, settleSourceResponse, sourceResponseFeedback } from "./source-response.mjs";
import { upstreamRetryAfter } from "./upstream-headers.mjs";

const SAFE_ERROR_CODE = /^[a-z0-9_.:-]{1,64}$/i;
const BRIDGED_UPSTREAM_RESPONSE = Symbol("bridged upstream response");
const ADMISSION_LIMIT_MESSAGE = Symbol("admission limit message");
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

const isObject = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const nonEmptyString = value => typeof value === "string" && value.trim() ? value : undefined;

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

const OUTER_WRAPPER_TYPES = new Set(["error", "response", "response.failed", "response.incomplete"]);

function errorTypeOf(obj) {
  return nonEmptyString(obj?.error_type)
    || (nonEmptyString(obj?.type) && !OUTER_WRAPPER_TYPES.has(obj.type) ? obj.type : undefined);
}

function bestRankedLimitCode(values) {
  let best = null;
  for (const raw of values) {
    const code = safeErrorCode(raw);
    if (!code) continue;
    const rank = admissionLimitRank(code);
    if (rank <= 0) continue;
    const exact = ADMISSION_STREAM_LIMIT_CODES.has(code) || ADMISSION_STREAM_LIMIT_CODES.has(code.toLowerCase());
    if (!best || rank > best.rank || (rank === best.rank && exact && !best.exact)) {
      best = { code, rank, exact };
    }
  }
  return best;
}

function shouldPromoteLimitCode(currentCode, candidate) {
  if (!candidate) return false;
  const currentRank = admissionLimitRank(currentCode);
  if (candidate.rank <= currentRank) return false;
  return candidate.rank >= 3 || currentRank > 0;
}

function hasDiagnosticFields(obj) {
  if (!isObject(obj)) return false;
  return Boolean(
    nonEmptyString(obj.code)
    || nonEmptyString(obj.upstream_code)
    || errorTypeOf(obj)
    || nonEmptyString(obj.message)
    || nonEmptyString(obj.error_description)
    || typeof obj.param === "string"
    || Number.isSafeInteger(obj.limit)
    || isObject(obj.details),
  );
}

function extractBareStringError(primary, fallback = null) {
  const bareError = nonEmptyString(fallback?.error) ?? nonEmptyString(primary?.error);
  const bareCode = safeErrorCode(bareError);
  const layerLimitOf = obj => (obj
    ? bestRankedLimitCode([
      obj.code,
      obj.details?.error_code,
      obj.upstream_code,
      errorTypeOf(obj),
      typeof obj.error === "string" ? obj.error : undefined,
    ])
    : null);
  const primaryRank = layerLimitOf(primary)?.rank || 0;
  const fallbackRank = layerLimitOf(fallback)?.rank || 0;
  const winningRank = Math.max(primaryRank, fallbackRank);
  const isEligibleRank = rank => !winningRank || rank === 0 || rank === winningRank;
  const primaryEligible = isEligibleRank(primaryRank);
  const fallbackEligible = Boolean(fallback) && isEligibleRank(fallbackRank);
  const description = nonEmptyString(primary?.error_description)
    || nonEmptyString(primary?.message)
    || nonEmptyString(fallback?.error_description)
    || nonEmptyString(fallback?.message)
    || bareError;
  const explicitPayloadCode = nonEmptyString(primary?.code) || nonEmptyString(fallback?.code);
  const explicitPayloadType = errorTypeOf(primary) || errorTypeOf(fallback);
  const explicitUpstreamCode = nonEmptyString(primary?.upstream_code) || nonEmptyString(fallback?.upstream_code);
  const bareLimit = bareCode ? bestRankedLimitCode([bareCode]) : null;
  const promoteBare = Boolean(explicitPayloadCode && bareLimit && shouldPromoteLimitCode(explicitPayloadCode, bareLimit));
  const code = promoteBare ? bareCode : (explicitPayloadCode || bareCode);
  const type = explicitPayloadType || (bareCode && bareCode !== code ? bareCode : undefined);
  const upstreamCode = explicitUpstreamCode
    || (promoteBare ? explicitPayloadCode : (bareCode && bareCode !== code && bareCode !== type ? bareCode : undefined));
  const param = primaryEligible && typeof primary?.param === "string" ? primary.param
    : fallbackEligible && typeof fallback?.param === "string" ? fallback.param : undefined;
  const limit = primaryEligible && Number.isSafeInteger(primary?.limit) ? primary.limit
    : fallbackEligible && Number.isSafeInteger(fallback?.limit) ? fallback.limit : undefined;
  const details = primaryEligible && isObject(primary?.details) ? primary.details
    : fallbackEligible && isObject(fallback?.details) ? fallback.details : undefined;
  const extracted = {
    ...(code ? { code } : {}),
    ...(type ? { type } : {}),
    ...(upstreamCode ? { upstream_code: upstreamCode } : {}),
    ...(param !== undefined ? { param } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(details ? { details } : {}),
    message: description,
  };
  if (winningRank > 0 && fallback) {
    const messageOf = obj => nonEmptyString(obj?.error_description) || nonEmptyString(obj?.message);
    const ordered = [
      ...(primaryEligible && primaryRank === winningRank ? [primary] : []),
      ...(fallbackEligible && fallbackRank === winningRank ? [fallback] : []),
      ...(primaryEligible && primaryRank === 0 ? [primary] : []),
      ...(fallbackEligible && fallbackRank === 0 ? [fallback] : []),
    ];
    Object.defineProperty(extracted, ADMISSION_LIMIT_MESSAGE, {
      value: ordered.map(messageOf).filter(Boolean).join("\n"),
      enumerable: false,
    });
  }
  return extracted;
}

function extractNestedObjectError(inner, outerSources) {
  const activeOuters = outerSources.filter(hasDiagnosticFields);
  if (!activeOuters.length) return inner;

  const innerCode = nonEmptyString(inner.code);
  const innerUpstreamCode = nonEmptyString(inner.upstream_code);
  const innerType = errorTypeOf(inner);
  const innerMessage = nonEmptyString(inner.message) || nonEmptyString(inner.error_description);
  const innerDetails = isObject(inner.details) ? inner.details : null;
  const innerParam = typeof inner.param === "string" ? inner.param : undefined;
  const innerLimit = Number.isSafeInteger(inner.limit) ? inner.limit : undefined;

  const outerCodes = activeOuters.map(obj => nonEmptyString(obj.code)).filter(Boolean);
  const outerUpstreamCodes = activeOuters.map(obj => nonEmptyString(obj.upstream_code)).filter(Boolean);
  const outerTypes = activeOuters.map(errorTypeOf).filter(Boolean);
  const outerDetailsEntries = activeOuters
    .map(obj => ({ obj, details: isObject(obj.details) ? obj.details : null }))
    .filter(entry => entry.details);

  const layerLimitOf = obj => bestRankedLimitCode([obj.code, obj.details?.error_code, obj.upstream_code, errorTypeOf(obj)]);
  const innerCandidates = [innerCode, innerDetails?.error_code, innerUpstreamCode, innerType];
  const outerCandidates = activeOuters.flatMap(obj => [obj.code, obj.details?.error_code, obj.upstream_code, errorTypeOf(obj)]);
  const bestInnerLimit = bestRankedLimitCode(innerCandidates);
  const innerRank = bestInnerLimit?.rank || 0;
  const bestOuterLimit = bestRankedLimitCode(outerCandidates);
  const bestOverallLimit = bestRankedLimitCode([...innerCandidates, ...outerCandidates]);
  const winningRank = bestOverallLimit?.rank || 0;
  const isEligibleRank = rank => !winningRank || rank === 0 || rank === winningRank;
  const innerEligible = isEligibleRank(innerRank);
  const outerBeatInner = Boolean(bestOuterLimit && bestOuterLimit.rank > innerRank);
  const eligibleOuters = activeOuters.filter(obj => isEligibleRank(layerLimitOf(obj)?.rank || 0));
  const outerParam = eligibleOuters.map(obj => (typeof obj.param === "string" ? obj.param : undefined)).find(v => v !== undefined);
  const outerLimit = eligibleOuters.map(obj => (Number.isSafeInteger(obj.limit) ? obj.limit : undefined)).find(v => v !== undefined);

  const merged = { ...inner };
  const baseCode = innerCode || outerCodes[0];
  if (shouldPromoteLimitCode(baseCode, bestOverallLimit)) {
    merged.code = bestOverallLimit.code;
  } else if (baseCode) {
    merged.code = baseCode;
  }

  const mergeDetails = (acc, details, eligible) => {
    if (!details) return acc;
    if (eligible) return { ...(acc || {}), ...details };
    const { scope: _ignoredScope, error_code: _ignoredCode, ...rest } = details;
    return Object.keys(rest).length ? { ...(acc || {}), ...rest } : acc;
  };
  let mergedDetails = null;
  if (outerBeatInner && !innerEligible) {
    mergedDetails = mergeDetails(mergedDetails, innerDetails, false);
    for (let index = outerDetailsEntries.length - 1; index >= 0; index--) {
      const { obj, details } = outerDetailsEntries[index];
      mergedDetails = mergeDetails(mergedDetails, details, isEligibleRank(layerLimitOf(obj)?.rank || 0));
    }
  } else {
    for (let index = outerDetailsEntries.length - 1; index >= 0; index--) {
      const { obj, details } = outerDetailsEntries[index];
      mergedDetails = mergeDetails(mergedDetails, details, isEligibleRank(layerLimitOf(obj)?.rank || 0));
    }
    mergedDetails = mergeDetails(mergedDetails, innerDetails, innerEligible);
  }
  if (mergedDetails) {
    const eligibleDetails = [
      ...(innerEligible && innerDetails ? [innerDetails] : []),
      ...outerDetailsEntries.filter(({ obj }) => isEligibleRank(layerLimitOf(obj)?.rank || 0)).map(({ details }) => details),
    ];
    let bestDetailsLimit = null;
    for (const details of eligibleDetails) {
      const candidate = bestRankedLimitCode([details.error_code]);
      if (!candidate) continue;
      if (!bestDetailsLimit || candidate.rank > bestDetailsLimit.rank || (candidate.rank === bestDetailsLimit.rank && candidate.exact && !bestDetailsLimit.exact)) {
        bestDetailsLimit = { ...candidate, scope: nonEmptyString(details.scope) };
      }
    }
    if (bestDetailsLimit && bestDetailsLimit.rank > admissionLimitRank(mergedDetails.error_code)) {
      mergedDetails.error_code = bestDetailsLimit.code;
      if (bestDetailsLimit.scope) mergedDetails.scope = bestDetailsLimit.scope;
    }
    merged.details = mergedDetails;
  } else {
    delete merged.details;
  }

  const secondaryCandidates = [
    ...(bestOverallLimit && bestOverallLimit.code !== merged.code ? [bestOverallLimit.code] : []),
    innerUpstreamCode,
    ...outerUpstreamCodes,
    innerCode,
    ...outerCodes,
  ].filter(value => value && value !== merged.code);
  if (secondaryCandidates.length) merged.upstream_code = secondaryCandidates[0];

  const mergedType = innerType || outerTypes[0];
  if (mergedType) merged.type = mergedType;

  const winningOuter = outerBeatInner
    ? activeOuters.find(obj => layerLimitOf(obj)?.rank === bestOuterLimit.rank)
    : null;
  const outerMessage = (winningOuter && (nonEmptyString(winningOuter.message) || nonEmptyString(winningOuter.error_description)))
    || activeOuters.map(obj => nonEmptyString(obj.message) || nonEmptyString(obj.error_description)).find(Boolean);
  if (!innerMessage && outerMessage) {
    merged.message = outerMessage;
  } else if (innerMessage && outerMessage && outerBeatInner) {
    const lowerInner = innerMessage.toLowerCase();
    const lowerOuter = outerMessage.toLowerCase();
    if (lowerOuter.includes(lowerInner)) merged.message = outerMessage;
    else if (lowerInner.includes(lowerOuter)) merged.message = innerMessage;
    else merged.message = `${outerMessage} (${innerMessage})`;
  }

  if (!innerEligible) {
    if (outerParam !== undefined) merged.param = outerParam;
    else delete merged.param;
    if (outerLimit !== undefined) merged.limit = outerLimit;
    else delete merged.limit;
  } else {
    if (innerParam === undefined && outerParam !== undefined) merged.param = outerParam;
    if (innerLimit === undefined && outerLimit !== undefined) merged.limit = outerLimit;
  }

  if (winningRank > 0) {
    const messageOf = obj => nonEmptyString(obj?.message) || nonEmptyString(obj?.error_description);
    const winningLayers = [
      ...(outerBeatInner ? [] : (innerEligible && innerRank === winningRank ? [inner] : [])),
      ...eligibleOuters.filter(obj => (layerLimitOf(obj)?.rank || 0) === winningRank),
      ...(innerEligible && innerRank === 0 ? [inner] : []),
      ...eligibleOuters.filter(obj => (layerLimitOf(obj)?.rank || 0) === 0),
    ];
    Object.defineProperty(merged, ADMISSION_LIMIT_MESSAGE, {
      value: winningLayers.map(messageOf).filter(Boolean).join("\n"),
      enumerable: false,
    });
  }
  return merged;
}

export function extractUpstreamError(payload) {
  if (!isObject(payload)) return null;
  if (isObject(payload.response?.error)) return extractNestedObjectError(payload.response.error, [payload.response, payload]);
  if (typeof payload.response?.error === "string" && payload.response.error.trim()) {
    return extractBareStringError(payload, payload.response);
  }
  if (isObject(payload.error)) return extractNestedObjectError(payload.error, [payload]);
  if (typeof payload.error === "string" && payload.error.trim()) {
    return extractBareStringError(payload);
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

function admissionLimitRank(code) {
  const lower = String(code || "").toLowerCase();
  if (/insufficient_quota|credit_balance|spend_limit|quota/.test(lower)) return 3;
  if (/concurr|too_many_concurrent|parallel_requests/.test(lower)) return 2;
  if (/rate_limit|ramp_limit/.test(lower)) return 1;
  return 0;
}

function classifyAdmissionCandidate(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  if (ADMISSION_STREAM_LIMIT_CODES.has(raw)) {
    return { code: raw, rank: admissionLimitRank(raw), exact: true };
  }
  const lower = raw.toLowerCase();
  if (ADMISSION_STREAM_LIMIT_CODES.has(lower)) {
    return { code: lower, rank: admissionLimitRank(lower), exact: true };
  }
  if (/insufficient_quota|credit_balance|spend_limit|quota/.test(lower)) {
    return { code: "quota_exceeded", rank: 3, exact: false };
  }
  if (/concurr|too_many_concurrent|parallel_requests/.test(lower)) {
    return { code: "concurrency_limit_exceeded", rank: 2, exact: false };
  }
  if (/rate_limit|ramp_limit/.test(lower)) {
    return { code: "rate_limit_error", rank: 1, exact: false };
  }
  return null;
}

export function admissionStreamError(rawError) {
  const base = isObject(rawError) ? rawError : null;
  if (!base) return rawError;
  const hasAdmissionMessage = Object.prototype.hasOwnProperty.call(base, ADMISSION_LIMIT_MESSAGE);
  const admissionMessage = hasAdmissionMessage ? base[ADMISSION_LIMIT_MESSAGE] : undefined;
  const candidates = [
    base.details?.error_code,
    base.upstream_code,
    base.code,
    base.type,
  ];
  let best = null;
  for (let index = 0; index < candidates.length; index++) {
    const match = classifyAdmissionCandidate(candidates[index]);
    if (!match) continue;
    if (
      !best
      || match.rank > best.rank
      || (match.rank === best.rank && match.exact && !best.exact)
    ) {
      best = match;
    }
  }
  if (!best) return rawError;
  const limitCode = best.code;
  const firstSlot = base.details?.error_code || base.upstream_code || base.code || base.type;
  const needsMessageOverride = hasAdmissionMessage && admissionMessage !== base.message;
  if (firstSlot === limitCode && !needsMessageOverride) return rawError;
  const next = { ...base };
  if (needsMessageOverride) {
    if (admissionMessage) next.message = admissionMessage;
    else delete next.message;
  }
  if (firstSlot !== limitCode) {
    if (isObject(base.details)) next.details = { ...base.details, error_code: limitCode };
    else next.upstream_code = limitCode;
  }
  return next;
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
  const rawType = safeErrorCode(error.type) || "";
  const bestLimit = bestRankedLimitCode([...candidateCodes, rawType]);
  const preferredCode = shouldPromoteLimitCode(explicitCode, bestLimit) ? bestLimit.code : explicitCode;
  const semanticCode = preferredCode && classifyAnthropicSemanticError(preferredCode, httpStatus)
    ? preferredCode
    : candidateCodes.find(candidate => classifyAnthropicSemanticError(candidate, httpStatus));
  const { type, status } = mapAnthropicErrorType(semanticCode || preferredCode, rawType, httpStatus);
  const code = preferredCode || (rawType && rawType !== type ? rawType : undefined);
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
  errorBodyTimeoutMs,
} = {}) {
  holdSourceResponse(upstream);
  let raw = "";
  let errorBodyTimedOut = isUpstreamErrorBodyTimedOut(upstream);
  let bodyReadFailed = false;
  try {
    raw = await readBoundedErrorBodyText(upstream, {
      maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
      signal,
      label,
      ...(Number.isFinite(errorBodyTimeoutMs) && errorBodyTimeoutMs > 0 ? { timeoutMs: errorBodyTimeoutMs } : {}),
      onTimeout() { errorBodyTimedOut = true; },
    });
  } catch (error) {
    if (signal?.aborted) {
      await cancelSourceResponse(upstream).catch(() => {});
      settleSourceResponse(upstream, false);
      throw error;
    }
    bodyReadFailed = true;
    raw = "";
  }
  const statusCode = upstream.status || 502;
  const emptyBody = !raw.trim();
  if (emptyBody && (errorBodyTimedOut || !bodyReadFailed)) {
    await cancelSourceResponse(upstream).catch(() => {});
    settleSourceResponse(upstream, false);
    const { type } = mapAnthropicErrorType(undefined, undefined, statusCode);
    const headers = bridgeResponseHeaders(upstream.headers, "application/json");
    const response = tagBridgedUpstreamResponse(
      Response.json({
        type: "error",
        error: {
          type,
          code: errorBodyTimedOut ? "ccdx_upstream_error_body_timeout" : "ccdx_upstream_empty_error_body",
          message: errorBodyTimedOut
            ? `Upstream returned HTTP ${statusCode} and timed out while sending the error body.`
            : `Upstream returned HTTP ${statusCode} with an empty error body.`,
        },
      }, { status: statusCode, headers }),
      { upstreamStatus: statusCode, origin: "upstream_http" },
    );
    return errorBodyTimedOut ? markUpstreamErrorBodyTimedOut(response) : response;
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
    status: statusCode,
    rawText: raw,
    fallbackMessage,
  });
  const headers = bridgeResponseHeaders(upstream.headers, "application/json");
  return tagBridgedUpstreamResponse(
    Response.json({ type: "error", error: mapped.error }, { status: statusCode, headers }),
    { upstreamStatus: statusCode, origin: "upstream_http" },
  );
}
