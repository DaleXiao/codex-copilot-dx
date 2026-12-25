import { loadRuntimeConfig } from "./runtime-config.mjs";
import { boundedDiagnosticText, redactDiagnosticText } from "./diagnostic-text.mjs";

const MAX_BYTES = loadRuntimeConfig().maxSseBufferBytes;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const SAFE_ERROR_STATUS = /^[A-Za-z0-9_.:-]{1,80}$/;

function safeErrorCode(value) {
  return Number.isSafeInteger(value) && ((value >= 1 && value <= 16) || (value >= 400 && value <= 599))
    ? value
    : undefined;
}

function safeErrorStatus(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!SAFE_ERROR_STATUS.test(trimmed)) return undefined;
  return redactDiagnosticText(trimmed) === trimmed ? trimmed : undefined;
}

function safeErrorMessage(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const bounded = boundedDiagnosticText(trimmed, { maxChars: 200, fallback: "", overflow: "" });
  if (!bounded) return undefined;
  const ascii = bounded.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim();
  return ascii || undefined;
}

export function googleStreamErrorEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const response = value.response && typeof value.response === "object" && !Array.isArray(value.response)
    ? value.response
    : null;
  const rawError = response && response.error !== undefined ? response.error : value.error;
  if (rawError === null || rawError === undefined) return null;
  if (typeof rawError === "string") {
    const trimmed = rawError.trim();
    return trimmed ? { code: undefined, status: undefined, message: safeErrorMessage(trimmed) } : null;
  }
  if (typeof rawError !== "object" || Array.isArray(rawError)) return null;
  return {
    code: safeErrorCode(rawError.code),
    status: safeErrorStatus(rawError.status) ?? safeErrorStatus(rawError.type),
    message: safeErrorMessage(rawError.message),
  };
}

export function googleUsageEvent(value) {
  const response = value?.response || value, usage = response?.usageMetadata;
  if (!usage || typeof usage !== "object") return null;
  const prompt = count(usage.promptTokenCount), output = count(usage.candidatesTokenCount);
  const thoughts = count(usage.thoughtsTokenCount), tools = count(usage.toolUsePromptTokenCount);
  return {
    id: response.responseId, model: response.modelVersion,
    usage: {
      prompt_tokens: prompt === undefined ? undefined : prompt + (tools ?? 0),
      completion_tokens: output === undefined ? undefined : output + (thoughts ?? 0),
      total_tokens: count(usage.totalTokenCount),
      prompt_tokens_details: { cached_tokens: count(usage.cachedContentTokenCount) },
      completion_tokens_details: { reasoning_tokens: thoughts },
    },
  };
}

// Observe the same chunks the caller forwards, without buffering delivery,
// changing bytes or reading ahead. Oversized metadata is unavailable, not zero.
export function createGoogleResponseObserver({ streaming, onEvent, maxBytes = MAX_BYTES, parseJSON = JSON.parse }) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [], bytes = 0, data = [], frameBytes = 0, skipLF = false, skipFrame = false, unavailable = false, overflow = false;
  let rawTail = null, rawBytes = 0;
  const parse = text => {
    if (!text || text === "[DONE]") return;
    try { const value = parseJSON(text);for (const item of Array.isArray(value) ? value : [value]) onEvent(item); }
    catch { unavailable = true; }
  };
  const line = () => {
    const text = parts.join("");parts = [];bytes = 0;
    if (rawTail !== null || !skipFrame && data.length === 0 && text.trimStart().startsWith("{")) {
      rawTail ??= "";
      rawBytes += Buffer.byteLength(text) + 1;
      if (rawBytes > maxBytes) { rawTail = "";unavailable = true;overflow = true; }
      else rawTail += text + "\n";
    } else if (!text) {
      if (!skipFrame) parse(data.join("\n"));
      data = [];frameBytes = 0;skipFrame = false;
    } else if (!skipFrame && text.startsWith("data:")) {
      const value = text.slice(5).replace(/^ /, "");frameBytes += Buffer.byteLength(value);
      if (frameBytes > maxBytes) { data = [];skipFrame = true;unavailable = true;overflow = true; }
      else data.push(value);
    }
  };
  const consume = text => {
    if (!streaming) {
      if (unavailable) return;
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) { parts = [];unavailable = true;overflow = true; } else parts.push(text);
      return;
    }
    let start = 0;
    if (skipLF && text.length) { if (text[0] === "\n") start = 1;skipLF = false; }
    const newline = /[\r\n]/g;newline.lastIndex = start;let match;
    const append = fragment => {
      if (skipFrame) return;
      bytes += Buffer.byteLength(fragment);
      if (bytes > maxBytes) { parts = [];data = [];skipFrame = true;unavailable = true;overflow = true; }
      else parts.push(fragment);
    };
    while ((match = newline.exec(text))) {
      const hadLine = bytes > 0 || parts.length > 0 || skipFrame && match.index > start;
      append(text.slice(start, match.index));
      if (skipFrame && (hadLine || match.index > start)) { parts = [];bytes = 0; }
      else line();
      start = match.index + 1;
      if (match[0] === "\r") {
        if (text[start] === "\n") start++;
        else if (start === text.length) skipLF = true;
        newline.lastIndex = start;
      }
    }
    append(text.slice(start));
  };
  return {
    get unavailable() { return unavailable; },
    push(chunk) { try { consume(decoder.decode(chunk, { stream: true })); } catch { unavailable = true;parts = [];data = []; } },
    finish() {
      try {
        consume(decoder.decode());
        if (streaming) {
          if (parts.length) line();
          if (!skipFrame && data.length) parse(data.join("\n"));
          if (!skipFrame && rawTail && rawBytes <= maxBytes) {
            const value = parseJSON(rawTail);
            if (googleStreamErrorEvent(value)) onEvent(value);
          }
        } else if (!unavailable) parse(parts.join(""));
      } catch { unavailable = true; }
      parts = [];data = [];rawTail = null;
      return { unavailable, overflow };
    },
  };
}
