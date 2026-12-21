const REQUEST_ID_HEADERS = [
  "x-request-id",
  "x-github-request-id",
  "x-ms-request-id",
  "request-id",
  "x-correlation-id",
];

const SAFE_EXACT_HEADERS = new Set([
  "retry-after",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
  "ratelimit-policy",
  "openai-model",
  "openai-processing-ms",
  "traceparent",
]);

const SAFE_HEADER_PREFIXES = [
  "x-ratelimit-",
  "x-ms-ratelimit-",
];

function headerValue(headers, name) {
  const value = headers?.get?.(name);
  return typeof value === "string" && value.trim() ? value : null;
}

const HTTP_MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const HTTP_WEEKDAYS = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6,
};
const RETRY_AFTER_SECONDS = /^\d{1,8}(?:\.\d{1,3})?$/;
// RFC 9110 §5.6.7 HTTP-date formats: IMF-fixdate, obsolete RFC 850, and ANSI C asctime().
const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function resolveRfc850Year(twoDigitYear, now) {
  const reference = Number.isFinite(now) ? now : Date.now();
  const currentYear = new Date(reference).getUTCFullYear();
  let year = Math.floor(currentYear / 100) * 100 + twoDigitYear;
  if (year - currentYear > 50) year -= 100;
  else if (year - currentYear < -50) year += 100;
  return year;
}

function validateHttpDate(weekday, year, monthName, day, hour, minute, second) {
  const month = HTTP_MONTHS[monthName];
  if (month === undefined || hour > 23 || minute > 59 || second > 59) return null;
  const timestamp = Date.UTC(year, month, day, hour, minute, second);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month
    || date.getUTCDate() !== day
    || date.getUTCHours() !== hour
    || date.getUTCMinutes() !== minute
    || date.getUTCSeconds() !== second
    || date.getUTCDay() !== HTTP_WEEKDAYS[weekday]
  ) {
    return null;
  }
  return timestamp;
}

function parseHttpDateMs(value, now = Date.now()) {
  let match = IMF_FIXDATE.exec(value);
  if (match) {
    return validateHttpDate(match[1], Number(match[4]), match[3], Number(match[2]), Number(match[5]), Number(match[6]), Number(match[7]));
  }
  match = RFC850_DATE.exec(value);
  if (match) {
    const year = resolveRfc850Year(Number(match[4]), now);
    return validateHttpDate(match[1], year, match[3], Number(match[2]), Number(match[5]), Number(match[6]), Number(match[7]));
  }
  match = ASCTIME_DATE.exec(value);
  if (match) {
    return validateHttpDate(match[1], Number(match[7]), match[2], Number(match[3].trim()), Number(match[4]), Number(match[5]), Number(match[6]));
  }
  return null;
}

export function parseRetryAfterMs(headers, now = Date.now()) {
  const value = headerValue(headers, "retry-after")?.trim();
  if (!value) return null;
  if (RETRY_AFTER_SECONDS.test(value)) return Math.ceil(Number(value)) * 1000;
  const parsed = parseHttpDateMs(value, now);
  return parsed === null ? null : Math.max(0, parsed - now);
}

// Keep only a valid delay or an RFC 9110 HTTP-date from an upstream rejection,
// normalizing obsolete HTTP-date formats to IMF-fixdate.
export function upstreamRetryAfter(headers, now = Date.now()) {
  const value = headerValue(headers, "retry-after")?.trim();
  if (!value) return null;
  if (RETRY_AFTER_SECONDS.test(value)) return String(Math.ceil(Number(value)));
  const parsed = parseHttpDateMs(value, now);
  return parsed === null ? null : new Date(parsed).toUTCString();
}

export function upstreamRejectionHeaders(status, headers, { now } = {}) {
  const out = new Headers();
  if (status === 429 || status === 503) {
    const retry = upstreamRetryAfter(headers, now);
    if (retry !== null) out.set("Retry-After", retry);
  }
  const shouldRetry = headerValue(headers, "x-should-retry")?.trim().toLowerCase();
  if (shouldRetry === "false") {
    out.set("X-Should-Retry", "false");
  }

  for (const name of REQUEST_ID_HEADERS) {
    const id = headerValue(headers, name)?.trim();
    if (/^[A-Za-z0-9._:/-]{1,160}$/.test(id || "")) { out.set(name, id);break; }
  }
  return out;
}

function canonicalHeaderName(name) {
  return String(name).split("-").map((part) => (
    part ? `${part[0].toUpperCase()}${part.slice(1).toLowerCase()}` : part
  )).join("-");
}

function isSafeMetadataHeader(name) {
  return SAFE_EXACT_HEADERS.has(name)
    || SAFE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function safeUpstreamResponseHeaders(headers, {
  contentType,
  defaultContentType,
  allowReasoningIncluded = false,
  reasoningIncluded = false,
  now,
} = {}) {
  const out = {};
  const resolvedContentType = contentType
    ?? headerValue(headers, "content-type")
    ?? defaultContentType;
  if (resolvedContentType) out["Content-Type"] = resolvedContentType;
  // Codex treats presence as true, even for a literal "false" value.
  // Native Responses callers opt in; never invent a declaration for other routes.
  const headerReasoning = headerValue(headers, "x-reasoning-included")?.trim().toLowerCase();
  if (allowReasoningIncluded && (headerReasoning === "true" || (!headerReasoning && reasoningIncluded))) {
    out["X-Reasoning-Included"] = "true";
  }

  if (headers && typeof headers[Symbol.iterator] === "function") {
    for (const [rawName, value] of headers) {
      const name = String(rawName).toLowerCase();
      if (!isSafeMetadataHeader(name)) continue;
      if (name === "retry-after") {
        const normalized = upstreamRetryAfter(headers, now);
        if (normalized !== null) out["Retry-After"] = normalized;
        continue;
      }
      out[canonicalHeaderName(name)] = value;
    }
  }

  const shouldRetry = headerValue(headers, "x-should-retry")?.trim().toLowerCase();
  if (shouldRetry === "false") {
    out["X-Should-Retry"] = "false";
  }

  for (const name of REQUEST_ID_HEADERS) {
    const value = headerValue(headers, name);
    if (value) {
      out["X-Upstream-Request-Id"] = value;
      break;
    }
  }
  return out;
}
