import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { loadRuntimeConfig, parsePositiveInteger } from "./runtime-config.mjs";
import { decodedBodyLimitPreference } from "./user-settings.mjs";
import { status } from "./status.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { httpError } from "./http-errors.mjs";
import { admissionAbortError, contentEncodings, requestContentLength } from "./request-admission.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { upstreamErrorEvidence } from "./response-failures.mjs";
import { operationErrorDetails } from "./operation-error.mjs";

export { httpError } from "./http-errors.mjs";
export { createRequestAdmission } from "./request-admission.mjs";

const COMPRESSED_BODY_WEIGHT_MULTIPLIER = 4;
const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const zstdDecompressAsync = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null;

const HTTP_RUNTIME_CONFIG = loadRuntimeConfig();
const MAX_BODY_BYTES = HTTP_RUNTIME_CONFIG.maxBodyBytes;
const MAX_BODY_BYTES_EXPLICIT = parsePositiveInteger(process.env.CCDX_MAX_BODY_BYTES, 0) > 0;
export const MAX_DECODED_BODY_BYTES = decodedBodyLimitPreference().bytes;

export {
  MAX_UPSTREAM_ERROR_BODY_BYTES, MAX_UPSTREAM_MODEL_CATALOG_BYTES, MAX_UPSTREAM_RETRY_DRAIN_BYTES,
  DEFAULT_UPSTREAM_ERROR_BODY_TIMEOUT_MS, DEFAULT_UPSTREAM_RETRY_DRAIN_TIMEOUT_MS,
  UPSTREAM_ERROR_BODY_TIMED_OUT, markUpstreamErrorBodyTimedOut, isUpstreamErrorBodyTimedOut,
  readBoundedResponseBuffer, readBoundedResponseText, readBoundedErrorBodyText, discardBoundedResponseBody, readResponseChunk,
} from "./upstream-body.mjs";
export const MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES = HTTP_RUNTIME_CONFIG.maxUpstreamChatResponseBytes;
export const MAX_UPSTREAM_RESPONSES_SUCCESS_BODY_BYTES = HTTP_RUNTIME_CONFIG.maxUpstreamResponsesResponseBytes;

function payloadTooLarge(kind, maxBytes) {
  return httpError(`${kind} request body exceeds ${maxBytes} bytes`, 413);
}

function consumeRequestChunks(req, { signal, onChunk }) {
  return new Promise((resolve, reject) => {
    let settled = false, waiting = false, ended = false;
    const cleanup = () => {
      req.off("data", handleData);
      req.off("end", handleEnd);
      req.off("error", handleError);
      req.off("aborted", handleAborted);
      signal?.removeEventListener("abort", handleSignalAbort);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const stopReading = (error) => {
      req.pause?.();
      finish(error);
    };
    const handleData = (chunk) => {
      try {
        const pending = onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (pending) {
          waiting = true;
          req.pause();
          pending.then(() => {
            waiting = false;
            if (settled) return;
            if (ended) finish();else req.resume();
          }, stopReading);
        }
      } catch (error) {
        stopReading(error);
      }
    };
    const handleEnd = () => { ended = true;if (!waiting) finish(); };
    const handleError = (error) => finish(error);
    const handleAborted = () => finish(admissionAbortError(signal));
    const handleSignalAbort = () => stopReading(admissionAbortError(signal));

    req.once("end", handleEnd);
    req.once("error", handleError);
    req.once("aborted", handleAborted);
    signal?.addEventListener("abort", handleSignalAbort, { once: true });
    if (signal?.aborted) handleSignalAbort();
    else {
      req.on("data", handleData);
      req.resume?.();
    }
  });
}

async function readRequestBuffer(req, maxBytes, signal, growUpload) {
  const contentLength = requestContentLength(req);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw payloadTooLarge("Raw", maxBytes);
  }

  const chunks = [];
  let total = 0;
  await consumeRequestChunks(req, {
    signal,
    onChunk(buffer) {
      total += buffer.length;
      if (total > maxBytes) throw payloadTooLarge("Raw", maxBytes);
      const pending = growUpload?.(total, signal);
      if (pending) return pending.then(() => { if (!signal?.aborted) chunks.push(buffer); });
      chunks.push(buffer);
    },
  });
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

const MAX_PREALLOCATED_IDENTITY_BYTES = 64 * 1024 * 1024;

function decodeIdentityBuffer(buffer, end = buffer.length) {
  const start = end >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  return buffer.toString("utf8", start, end);
}

async function readIdentityText(req, maxBodyBytes, maxDecodedBodyBytes, signal, admission) {
  const contentLength = requestContentLength(req);
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    throw payloadTooLarge("Raw", maxBodyBytes);
  }
  if (Number.isFinite(contentLength) && contentLength > maxDecodedBodyBytes) {
    throw payloadTooLarge("Decoded", maxDecodedBodyBytes);
  }

  // Avoid giant V8 ConsString flattening on JSON.parse by assembling raw bytes
  // and decoding once into a flat UTF-8 string. Preallocate bounded known-length
  // bodies directly; collect chunks for small, chunked, or oversized bodies.
  const preallocatedLength = Number.isFinite(contentLength)
    && contentLength >= 1024 * 1024
    && contentLength <= MAX_PREALLOCATED_IDENTITY_BYTES
    ? contentLength
    : 0;
  let allocated = null;
  let overflow = null;
  const chunks = preallocatedLength ? null : [];
  let total = 0;
  const appendChunk = (chunk, chunkOffset) => {
    if (preallocatedLength) {
      allocated ||= Buffer.allocUnsafe(preallocatedLength);
      if (!overflow && chunkOffset + chunk.length <= allocated.length) {
        chunk.copy(allocated, chunkOffset);
      } else {
        if (!overflow) overflow = [allocated.subarray(0, chunkOffset)];
        overflow.push(chunk);
      }
      return;
    }
    chunks.push(chunk);
  };
  await consumeRequestChunks(req, {
    signal,
    onChunk(buffer) {
      const chunkOffset = total;
      total += buffer.length;
      if (total > maxBodyBytes) throw payloadTooLarge("Raw", maxBodyBytes);
      if (total > maxDecodedBodyBytes) throw payloadTooLarge("Decoded", maxDecodedBodyBytes);
      const pending = admission?.growUpload?.(total, signal);
      if (pending) return pending.then(() => { if (!signal?.aborted) appendChunk(buffer, chunkOffset); });
      appendChunk(buffer, chunkOffset);
    },
  });
  admission?.resize?.(total);
  if (preallocatedLength) {
    if (!allocated) return "";
    let buffer = overflow ? Buffer.concat(overflow, total) : allocated;
    allocated = null;
    overflow = null;
    const text = decodeIdentityBuffer(buffer, total);
    buffer = null;
    return text;
  }
  if (chunks.length === 0) return "";
  if (chunks.length === 1) {
    const only = chunks[0];
    chunks.length = 0;
    return decodeIdentityBuffer(only, only.length);
  }
  let merged = Buffer.concat(chunks, total);
  chunks.length = 0;
  const text = decodeIdentityBuffer(merged, total);
  merged = null;
  return text;
}

export function inspectCompressedDecodedSizeHint(buffer, contentEncoding) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  const encodings = contentEncodings(contentEncoding).filter((value) => value !== "identity");
  if (encodings.length !== 1) return null;
  const encoding = encodings[0];

  if (encoding === "gzip" || encoding === "x-gzip") {
    // RFC 1952 single-member gzip trailer ends with ISIZE (uncompressed bytes mod 2^32).
    if (buffer.length < 18 || buffer[0] !== 0x1f || buffer[1] !== 0x8b || buffer[2] !== 0x08) {
      return null;
    }
    const isize = buffer.readUInt32LE(buffer.length - 4);
    return isize > 0 ? isize : null;
  }

  if (encoding === "zstd") {
    // RFC 8878 §3.1.1.1 frame header: Magic(4) + FHD(1) + [WD(1)] + [DID(0|1|2|4)] + [FCS(0|1|2|4|8)].
    if (
      buffer.length < 6
      || buffer[0] !== 0x28
      || buffer[1] !== 0xb5
      || buffer[2] !== 0x2f
      || buffer[3] !== 0xfd
    ) {
      return null;
    }
    const fhd = buffer[4];
    // Unused (bit 4) and Reserved (bit 3) bits must be zero in a valid Zstandard frame header.
    if ((fhd & 0x18) !== 0) return null;
    const fcsFlag = (fhd >>> 6) & 0x03;
    const singleSegment = Boolean((fhd >>> 5) & 0x01);
    const didFlag = fhd & 0x03;
    const offset = 5 + (singleSegment ? 0 : 1) + (didFlag === 3 ? 4 : didFlag);

    let fcs;
    if (fcsFlag === 0) {
      if (!singleSegment || offset + 1 > buffer.length) return null;
      fcs = buffer[offset];
    } else if (fcsFlag === 1) {
      if (offset + 2 > buffer.length) return null;
      fcs = buffer.readUInt16LE(offset) + 256;
    } else if (fcsFlag === 2) {
      if (offset + 4 > buffer.length) return null;
      fcs = buffer.readUInt32LE(offset);
    } else {
      if (offset + 8 > buffer.length) return null;
      const value = buffer.readBigUInt64LE(offset);
      fcs = value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
    }
    return fcs > 0 ? fcs : null;
  }

  return null;
}

async function decompressBody(decompress, buffer, maxBytes) {
  try {
    return await decompress(buffer, { maxOutputLength: maxBytes });
  } catch (e) {
    if (e?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(e?.message || "")) {
      throw payloadTooLarge("Decoded", maxBytes);
    }
    throw e;
  }
}

async function decodeRequestBuffer(buffer, contentEncoding, maxBytes) {
  const encodings = contentEncodings(contentEncoding);

  let decoded = buffer;
  for (const encoding of encodings.reverse()) {
    if (encoding === "identity") continue;
    if (encoding === "gzip" || encoding === "x-gzip") {
      decoded = await decompressBody(gunzipAsync, decoded, maxBytes);
    } else if (encoding === "deflate") {
      decoded = await decompressBody(inflateAsync, decoded, maxBytes);
    } else if (encoding === "br") {
      decoded = await decompressBody(brotliDecompressAsync, decoded, maxBytes);
    } else if (encoding === "zstd") {
      if (!zstdDecompressAsync) throw httpError("Unsupported Content-Encoding: zstd", 415);
      decoded = await decompressBody(zstdDecompressAsync, decoded, maxBytes);
    } else {
      throw httpError(`Unsupported Content-Encoding: ${encoding}`, 415);
    }
    if (decoded.length > maxBytes) throw payloadTooLarge("Decoded", maxBytes);
  }
  if (decoded.length > maxBytes) throw payloadTooLarge("Decoded", maxBytes);
  return decoded;
}

function parseRequestJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw httpError(`Invalid JSON request body: ${e.message}`, 400);
  }
}

export async function readJsonBody(req, {
  admission,
  maxBodyBytes,
  maxCompressedBodyBytes,
  maxDecodedBodyBytes = MAX_DECODED_BODY_BYTES,
  signal,
  parse = parseRequestJson,
} = {}) {
  const hasExplicitMaxBody = maxBodyBytes !== undefined;
  const rawLimit = hasExplicitMaxBody ? maxBodyBytes : MAX_BODY_BYTES;
  const compressedRawLimit = hasExplicitMaxBody
    ? rawLimit
    : (Number.isFinite(maxCompressedBodyBytes) && maxCompressedBodyBytes > 0 ? maxCompressedBodyBytes : rawLimit);
  if (signal?.aborted) throw admissionAbortError(signal);
  const encoding = req.headers?.["content-encoding"];
  if (!encoding || encoding === "identity" || contentEncodings(encoding).every(value => value === "identity")) {
    // Uncompressed (identity) bodies have raw size equal to decoded size, so large
    // media payloads honor the decoded-body limit (128-512 MiB) unless a raw cap
    // was explicitly configured via CCDX_MAX_BODY_BYTES or the caller.
    const identityRawLimit = hasExplicitMaxBody || MAX_BODY_BYTES_EXPLICIT
      || !(Number.isFinite(maxDecodedBodyBytes) && maxDecodedBodyBytes > 0)
      ? rawLimit
      : Number.POSITIVE_INFINITY;
    return parse(await readIdentityText(req, identityRawLimit, maxDecodedBodyBytes, signal, admission));
  }
  let buffer = await readRequestBuffer(req, compressedRawLimit, signal, admission?.growUpload);
  admission?.resize?.(buffer.length);
  let releaseDecompression = () => {};
  let decodedReservation;
  let retainDecodedReservation = false;
  try {
    let decoded;
    const supportsResizableReservation = admission?.reserveDecodedBody?.supportsResize === true;
    // Prefer the frame's declared uncompressed size (when available and above the 4x floor) so
    // high-ratio gzip/zstd bodies reserve accurately and decode in one pass instead of failing at
    // 4x, escalating to an exclusive pool lock, and decompressing twice. Untrusted or absent hints
    // remain bounded by maxDecodedBodyBytes and still fall back to the exclusive retry path if the
    // actual decoded payload exceeds the tentative reservation.
    const baselineEstimate = buffer.length * COMPRESSED_BODY_WEIGHT_MULTIPLIER;
    const decodedSizeHint = inspectCompressedDecodedSizeHint(buffer, encoding);
    const hintedEstimate = decodedSizeHint !== null ? Math.max(baselineEstimate, decodedSizeHint) : baselineEstimate;
    const estimatedDecodedBytes = Math.max(1, Math.min(hintedEstimate, maxDecodedBodyBytes));
    if (supportsResizableReservation) {
      decodedReservation = await admission.reserveDecodedBody(estimatedDecodedBytes, { signal });
    }
    releaseDecompression = await admission?.acquireDecompression?.({ signal }) || (() => {});
    const reservedBytes = decodedReservation?.requestedWeight;
    const reservedAdmissionBytes = decodedReservation?.weight;
    const decodedPoolBytes = decodedReservation?.maxWeight;
    const tentativeDecodeLimit = Number.isFinite(reservedBytes)
      && Number.isFinite(reservedAdmissionBytes)
      && Number.isFinite(decodedPoolBytes)
      && reservedAdmissionBytes < decodedPoolBytes
      ? Math.min(reservedBytes, maxDecodedBodyBytes)
      : maxDecodedBodyBytes;
    try {
      decoded = await decodeRequestBuffer(buffer, encoding, tentativeDecodeLimit);
    } catch (e) {
      if (e?.statusCode === 413 && tentativeDecodeLimit < maxDecodedBodyBytes && supportsResizableReservation) {
        releaseDecompression();
        releaseDecompression = () => {};
        decodedReservation();
        decodedReservation = await admission.reserveDecodedBody(maxDecodedBodyBytes, { signal });
        releaseDecompression = await admission.acquireDecompression?.({ signal }) || (() => {});
        try {
          decoded = await decodeRequestBuffer(buffer, encoding, maxDecodedBodyBytes);
        } catch (retryError) {
          if (retryError?.statusCode) throw retryError;
          throw httpError(`Invalid compressed request body: ${retryError.message}`, 400);
        }
      } else {
        if (e?.statusCode) throw e;
        throw httpError(`Invalid compressed request body: ${e.message}`, 400);
      }
    }
    buffer = null;
    if (signal?.aborted) throw admissionAbortError(signal);
    if (decoded.length > 0) {
      if (supportsResizableReservation) decodedReservation.resize(decoded.length);
      else decodedReservation = await admission?.reserveDecodedBody?.(decoded.length, { signal });
    }
    releaseDecompression();
    releaseDecompression = () => {};
    const decodedText = decoded.toString("utf8");
    decoded = null;
    const parsed = parse(decodedText);
    retainDecodedReservation = true;
    return parsed;
  } finally {
    if (!retainDecodedReservation) decodedReservation?.();
    releaseDecompression();
  }
}

export function sendJsonError(res, err, fallbackStatus = 400, { noRetry = false } = {}) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  const statusCode = err?.statusCode || fallbackStatus;
  const context = currentRequestContext();
  context?.onHttpError?.({ code: err?.code || err?.jsonBody?.error?.code,
    origin: context.errorOrigin || (statusCode < 500 ? "client_validation" : "local_transport"),
    ...(typeof err?.reconnectRequestId === "string" ? { reconnect_request_id: err.reconnectRequestId } : {}) });
  const headers = { "Content-Type": "application/json" };
  if (noRetry) headers["x-should-retry"] = "false";
  if (Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0) headers["Retry-After"] = String(Math.ceil(err.retryAfterMs / 1000));
  if (err?.origin === "privacy" && Number.isInteger(err.retryAfter) && err.retryAfter > 0) headers["Retry-After"] = String(err.retryAfter);
  if (statusCode === 408 || statusCode === 413) headers.Connection = "close";
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(err?.jsonBody || { error: err?.message || "Request failed" }));
}

export function sendUpstreamError(res, response, text, { noRetry = false, wireText, contentType } = {}) {
  const context = currentRequestContext();
  if (context?.onHttpError) context.onHttpError({
    ...upstreamErrorEvidence(text, { includeMessage: context.includeHttpErrorDetails === true, status: response.status }),
    origin: "upstream_http", headers: response.headers,
  });
  if (!res.headersSent) {
    const headers = safeUpstreamResponseHeaders(response.headers, contentType
      ? { contentType }
      : { defaultContentType: "application/json" });
    if (noRetry) {
      delete headers["Retry-After"];
      headers["x-should-retry"] = "false";
    }
    res.writeHead(response.status || 502, headers);
  }
  res.end((wireText ?? text) || JSON.stringify({ error: "Upstream request failed" }));
}

export function writeOrDrain(res, chunk, { signal } = {}) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (signal?.aborted) {
    res.destroy?.();
    return Promise.resolve(false);
  }
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("error", onError);
      res.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    const onError = (err) => { cleanup(); reject(err); };
    const onAbort = () => { cleanup(); res.destroy?.(); resolve(false); };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function isAbortLikeError(err) {
  return err?.name === "AbortError" || /operation was aborted/i.test(String(err?.message || ""));
}

export function abortErrorStatusCode(reason) {
  if (reason === "request_body_timeout") return 408;
  if (["responses_prepare_timeout", "messages_prepare_timeout", "upstream_timeout", "stream_handshake_timeout", "stream_idle_timeout", "compaction_idle_timeout"].includes(reason)) return 504;
  if (reason === "client_aborted" || reason === "client_closed") return 499;
  return 502;
}

const NATIVE_SET_TIMEOUT = globalThis.setTimeout;

export function createRequestAbort(req, res) {
  const controller = new AbortController();
  let timer = null;
  let timerMs = 0;
  let timerReason = null;
  let cleaned = false;
  let reason = null;
  const abort = (nextReason = "aborted") => {
    if (!cleaned && !controller.signal.aborted) {
      reason = nextReason;
      controller.abort();
    }
  };
  const onReqAborted = () => abort("client_aborted");
  const onResClose = () => {
    if (!res.writableEnded) abort("client_closed");
  };
  req.on("aborted", onReqAborted);
  res.on("close", onResClose);
  return {
    signal: controller.signal,
    get reason() { return reason; },
    abort,
    setTimeout(ms, nextReason = "upstream_timeout") {
      if (ms > 0) {
        if (globalThis.setTimeout === NATIVE_SET_TIMEOUT && timer && timerMs === ms && timerReason === nextReason
          && typeof timer.refresh === "function") {
          timer.refresh();
          return;
        }
        if (timer) clearTimeout(timer);
        timerMs = ms;
        timerReason = nextReason;
        timer = setTimeout(() => {
          timer = null;
          abort(nextReason);
        }, ms);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = null;
      timerMs = 0;
      timerReason = null;
    },
    clearTimeout() {
      if (timer) clearTimeout(timer);
      timer = null;
      timerMs = 0;
      timerReason = null;
    },
    cleanup() {
      cleaned = true;
      if (timer) clearTimeout(timer);
      timer = null;
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);
    },
  };
}

export function logRequestFailure(label, err, abort) {
  if (!isAbortLikeError(err) && !abort?.reason) {
    const privacyCode = err.origin === "privacy" && /^ccdx_privacy_[a-z_]+$/.test(err.code || "") ? err.code + ": " : "";
    console.error(status("err", `${label} request failed: ${privacyCode}${redactDiagnosticText(err.message)}`));
    return;
  }

  const reason = abort?.reason || "aborted";
  err.statusCode ||= abortErrorStatusCode(reason);
  const cancelled = operationErrorDetails(err, { reason }).source === "cancelled";
  console[cancelled ? "log" : "warn"](status(cancelled ? "info" : "warn", `${label} request aborted: ${reason}`));
}
