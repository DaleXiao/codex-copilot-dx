import { httpError } from "./http-errors.mjs";
import { sourceResponseReader, observeSourceRead, failSourceRead, cancelSourceReader, releaseSourceReader, cancelSourceResponse, hasSourceReader } from "./source-response.mjs";
import { abortError as responseAbortError } from "./async-signal.mjs";

export const MAX_UPSTREAM_ERROR_BODY_BYTES = 1024 * 1024;
export const MAX_UPSTREAM_MODEL_CATALOG_BYTES = 8 * 1024 * 1024;
export const MAX_UPSTREAM_RETRY_DRAIN_BYTES = 64 * 1024;
export const DEFAULT_UPSTREAM_ERROR_BODY_TIMEOUT_MS = 10_000;
export const DEFAULT_UPSTREAM_RETRY_DRAIN_TIMEOUT_MS = 2_000;
export const UPSTREAM_ERROR_BODY_TIMED_OUT = Symbol("upstream error body timed out");

export function markUpstreamErrorBodyTimedOut(response) {
  if (response && typeof response === "object") response[UPSTREAM_ERROR_BODY_TIMED_OUT] = true;
  return response;
}

export function isUpstreamErrorBodyTimedOut(response) {
  return Boolean(response && typeof response === "object" && response[UPSTREAM_ERROR_BODY_TIMED_OUT] === true);
}

function upstreamBodyTooLarge(label, maxBytes) {
  const error = httpError(`${label} exceeds ${maxBytes} bytes`, 502);
  error.code = "ccdx_upstream_response_too_large";
  error.jsonBody = {
    error: {
      message: error.message,
      type: "upstream_error",
      code: error.code,
    },
  };
  return error;
}

function unreadableUpstreamBody(label) {
  const error = httpError(`${label} is not a readable web stream`, 502);
  error.code = "ccdx_upstream_response_unreadable";
  error.jsonBody = {
    error: {
      message: error.message,
      type: "upstream_error",
      code: error.code,
    },
  };
  return error;
}

async function cancelResponseBody(response) {
  try { await cancelSourceResponse(response); } catch {}
}

export function readResponseChunk(reader, signal) {
  if (!signal) return hasSourceReader(reader) ? reader.read().then(value => { observeSourceRead(reader, value);return value; }, error => { failSourceRead(reader);throw error; }) : reader.read();
  if (signal.aborted) return Promise.reject(responseAbortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(value);
    };
    const onAbort = () => {
      const error = responseAbortError(signal);
      try { void cancelSourceReader(reader, error).catch(() => {}); } catch {}
      finish(reject, error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (value) => { observeSourceRead(reader, value);finish(resolve, value); },
      (error) => { failSourceRead(reader);finish(reject, error); },
    );
  });
}

function responseContentLength(response) {
  const raw = response?.headers?.get?.("content-length")
    ?? response?.headers?.["content-length"]
    ?? response?.headers?.["Content-Length"];
  const parsed = Number.parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function upstreamBodyTimedOut(label, timeoutMs) {
  const error = httpError(`${label} timed out after ${timeoutMs}ms`, 504);
  error.code = "ccdx_upstream_body_timeout";
  return error;
}

function readTextWithSignal(response, signal) {
  if (!signal) return response.text();
  if (signal.aborted) return Promise.reject(responseAbortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(value);
    };
    const onAbort = () => {
      void cancelResponseBody(response);
      finish(reject, responseAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(response.text()).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export async function readBoundedResponseBuffer(response, {
  maxBytes,
  label = "Upstream response body",
  signal,
  onFirstChunk,
  timeoutMs,
} = {}) {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : null;
  if (signal?.aborted) {
    cancelResponseBody(response);
    throw responseAbortError(signal);
  }
  if (responseContentLength(response) > limit) {
    await cancelResponseBody(response);
    throw upstreamBodyTooLarge(label, limit);
  }
  let activeReader = null;
  let timedOutError = null;
  const readAll = async () => {
    if (!response?.body) {
      if (typeof response?.text === "function") {
        const buffer = Buffer.from(await readTextWithSignal(response, signal));
        if (timedOutError) throw timedOutError;
        if (buffer.length > limit) throw upstreamBodyTooLarge(label, limit);
        if (buffer.length) onFirstChunk?.();
        return buffer;
      }
      if ((responseContentLength(response) || 0) > 0) throw unreadableUpstreamBody(label);
      return Buffer.alloc(0);
    }
    const reader = sourceResponseReader(response);
    if (!reader) throw unreadableUpstreamBody(label);
    activeReader = reader;
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await readResponseChunk(reader, signal);
        if (timedOutError) throw timedOutError;
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value
          : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(value);
        if (!total && chunk.length) onFirstChunk?.();
        total += chunk.length;
        if (total > limit) {
          await cancelSourceReader(reader).catch(() => {});
          throw upstreamBodyTooLarge(label, limit);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      activeReader = null;
      try {
        releaseSourceReader(reader);
      } catch (error) {
        if (!signal?.aborted && !timedOutError) throw error;
      }
    }
  };
  if (boundedTimeoutMs === null) return readAll();
  let timer = null;
  const readPromise = readAll();
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOutError = upstreamBodyTimedOut(label, boundedTimeoutMs);
      if (activeReader) {
        try { void cancelSourceReader(activeReader, timedOutError).catch(() => {}); } catch {}
      } else {
        void cancelResponseBody(response);
      }
      reject(timedOutError);
    }, boundedTimeoutMs);
  });
  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } catch (error) {
    readPromise.catch(() => {});
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function readBoundedResponseText(response, options) {
  return new TextDecoder().decode(await readBoundedResponseBuffer(response, options));
}

// Headers already decide how to fail over or surface an upstream HTTP error.
// A stalled diagnostic body must not hang the caller or next provider indefinitely.
export async function readBoundedErrorBodyText(response, {
  maxBytes = MAX_UPSTREAM_ERROR_BODY_BYTES,
  label = "Upstream error body",
  signal,
  timeoutMs = DEFAULT_UPSTREAM_ERROR_BODY_TIMEOUT_MS,
  onTimeout,
} = {}) {
  try {
    return await readBoundedResponseText(response, { maxBytes, label, signal, timeoutMs });
  } catch (error) {
    if (!signal?.aborted && error?.code === "ccdx_upstream_body_timeout") {
      onTimeout?.(error);
      void cancelResponseBody(response);
      return "";
    }
    throw error;
  }
}

export async function discardBoundedResponseBody(response, maxBytesOrOptions = MAX_UPSTREAM_RETRY_DRAIN_BYTES) {
  const options = typeof maxBytesOrOptions === "object" && maxBytesOrOptions !== null
    ? maxBytesOrOptions
    : { maxBytes: maxBytesOrOptions };
  const maxBytes = options.maxBytes ?? MAX_UPSTREAM_RETRY_DRAIN_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_RETRY_DRAIN_TIMEOUT_MS;
  try {
    await readBoundedResponseBuffer(response, {
      maxBytes,
      label: "Upstream retry response body",
      signal: options.signal,
      timeoutMs,
    });
    return true;
  } catch (error) {
    if (error?.code === "ccdx_upstream_body_timeout") void cancelResponseBody(response);
    else await cancelResponseBody(response);
    return false;
  }
}
