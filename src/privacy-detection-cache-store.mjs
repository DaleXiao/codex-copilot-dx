import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { privacyPaths } from "./privacy-model.mjs";

const MAGIC = Buffer.from("CCDXPC2\0", "ascii");
const SCHEMA_VERSION = 2;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 1024;
const DEFAULT_SAVE_DEBOUNCE_MS = 2000;
const HEX_64 = /^[0-9a-f]{64}$/;

export function privacyDetectionCachePath(options = {}) {
  return path.join(privacyPaths(options).root, "detection-cache-v2.enc");
}

function deriveSubkeys(keyBytes) {
  if (!Buffer.isBuffer(keyBytes) || keyBytes.length !== 32) {
    throw new Error("Invalid privacy key material");
  }
  const salt = Buffer.from("ccdx-privacy-detection-cache-v2", "ascii");
  const encKey = Buffer.from(hkdfSync("sha256", keyBytes, salt, Buffer.from("aead-key", "ascii"), 32));
  const macKey = Buffer.from(hkdfSync("sha256", keyBytes, salt, Buffer.from("lookup-key", "ascii"), 32));
  return { encKey, macKey };
}

function buildHeaderPrefix(modelRevision, componentRelease) {
  const headerJson = JSON.stringify({
    v: SCHEMA_VERSION,
    model_revision: String(modelRevision || ""),
    component_release: String(componentRelease || ""),
  });
  const headerBuf = Buffer.from(headerJson, "utf8");
  if (headerBuf.length === 0 || headerBuf.length > MAX_HEADER_BYTES) {
    throw new Error("Invalid privacy detection cache header");
  }
  const lenBuf = Buffer.allocUnsafe(2);
  lenBuf.writeUInt16BE(headerBuf.length, 0);
  return Buffer.concat([MAGIC, lenBuf, headerBuf]);
}

function unlinkSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
}

function validateSpanTuple(tuple) {
  if (!Array.isArray(tuple) || tuple.length !== 4) return null;
  const [start, end, label, score] = tuple;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
  if (typeof label !== "string" || !label || label.length > 128) return null;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) return null;
  return { start, end, label, score };
}

function readRegularBounded(filePath, maxBytes) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) return { error: "invalid_file_type" };
  if (stat.size > maxBytes || stat.size < MAGIC.length + 2 + NONCE_BYTES + TAG_BYTES) {
    return { error: "invalid_size" };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.size > maxBytes || fstat.size !== stat.size) {
      return { error: "invalid_size" };
    }
    const buf = Buffer.allocUnsafe(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const n = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
      if (n <= 0) return { error: "short_read" };
      offset += n;
    }
    return { buffer: buf };
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomicEncrypted(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("Refusing to write cache over non-regular file");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    unlinkSafe(tmp);
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, filePath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(filePath, 0o600); } catch {}
    }
  } catch (error) {
    unlinkSafe(tmp);
    throw error;
  }
}

export function createPrivacyDetectionCacheStore(options = {}) {
  const filePath = options.cacheFile || privacyDetectionCachePath(options);
  const maxEntries = Number.isSafeInteger(options.maxCacheEntries) && options.maxCacheEntries > 0
    ? options.maxCacheEntries
    : DEFAULT_MAX_ENTRIES;
  const maxFileBytes = Number.isSafeInteger(options.maxDiskCacheBytes) && options.maxDiskCacheBytes >= 1024
    ? options.maxDiskCacheBytes
    : DEFAULT_MAX_FILE_BYTES;
  const saveDebounceMs = Number.isSafeInteger(options.diskCacheSaveDebounceMs) && options.diskCacheSaveDebounceMs >= 0
    ? options.diskCacheSaveDebounceMs
    : DEFAULT_SAVE_DEBOUNCE_MS;
  const isPersistenceAllowed = typeof options.isPersistenceAllowed === "function"
    ? options.isPersistenceAllowed
    : null;

  const entries = new Map(); // hmacHex -> Array<[start, end, label, score]>
  let active = false;
  let epoch = 0;
  let encKey = null;
  let macKey = null;
  let activeBinding = null; // `${modelRevision}\0${componentRelease}`
  let activeModelRevision = null;
  let activeComponentRelease = null;
  let activeKeyFingerprint = null;
  let dirty = false;
  let saveTimer = null;
  let knownAbsentOnDisk = false;

  const stats = {
    enabled: false,
    hydrated: false,
    disk_hits: 0,
    saves: 0,
    save_errors: 0,
    last_load_status: "unloaded",
  };

  function persistenceAllowed() {
    if (!isPersistenceAllowed) return true;
    try {
      return isPersistenceAllowed() === true;
    } catch {
      return false;
    }
  }

  function zeroKeys() {
    if (encKey) { encKey.fill(0); encKey = null; }
    if (macKey) { macKey.fill(0); macKey = null; }
    activeKeyFingerprint = null;
  }

  function cancelSaveTimer() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function hmacLookupKey(inMemKey) {
    return createHmac("sha256", macKey).update(inMemKey).digest("hex");
  }

  function hydrateFromDisk() {
    entries.clear();
    stats.hydrated = false;
    let readResult;
    try {
      readResult = readRegularBounded(filePath, maxFileBytes);
    } catch (error) {
      if (error?.code === "ENOENT") {
        knownAbsentOnDisk = true;
        stats.last_load_status = "missing";
        return;
      }
      unlinkSafe(filePath);
      knownAbsentOnDisk = true;
      stats.last_load_status = "invalid_wiped";
      return;
    }
    if (readResult.error) {
      unlinkSafe(filePath);
      knownAbsentOnDisk = true;
      stats.last_load_status = "invalid_wiped";
      return;
    }
    const buf = readResult.buffer;
    try {
      if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("bad_magic");
      const headerLen = buf.readUInt16BE(MAGIC.length);
      const headerStart = MAGIC.length + 2;
      const headerEnd = headerStart + headerLen;
      if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || headerEnd + NONCE_BYTES + TAG_BYTES > buf.length) {
        throw new Error("bad_header");
      }
      const header = JSON.parse(buf.subarray(headerStart, headerEnd).toString("utf8"));
      if (
        !header
        || typeof header !== "object"
        || header.v !== SCHEMA_VERSION
        || header.model_revision !== activeModelRevision
        || header.component_release !== activeComponentRelease
      ) {
        throw new Error("version_mismatch");
      }
      const aad = buf.subarray(0, headerEnd);
      const nonce = buf.subarray(headerEnd, headerEnd + NONCE_BYTES);
      const tag = buf.subarray(buf.length - TAG_BYTES);
      const ciphertext = buf.subarray(headerEnd + NONCE_BYTES, buf.length - TAG_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", encKey, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const deflated = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const inflated = inflateRawSync(deflated, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
      const parsed = JSON.parse(inflated.toString("utf8"));
      if (!Array.isArray(parsed) || parsed.length > maxEntries) throw new Error("bad_entries");
      for (const item of parsed) {
        if (!Array.isArray(item) || item.length !== 2) throw new Error("bad_entry");
        const [hmacHex, rawSpans] = item;
        if (typeof hmacHex !== "string" || !HEX_64.test(hmacHex) || !Array.isArray(rawSpans)) {
          throw new Error("bad_entry");
        }
        const normalized = [];
        for (const tuple of rawSpans) {
          const valid = validateSpanTuple(tuple);
          if (!valid) throw new Error("bad_span");
          normalized.push([valid.start, valid.end, valid.label, valid.score]);
        }
        entries.delete(hmacHex);
        entries.set(hmacHex, normalized);
      }
      knownAbsentOnDisk = false;
      stats.hydrated = true;
      stats.last_load_status = "loaded";
    } catch {
      entries.clear();
      unlinkSafe(filePath);
      knownAbsentOnDisk = true;
      stats.hydrated = false;
      stats.last_load_status = "invalid_wiped";
    }
  }

  function encodeBoundedEnvelope(list) {
    const aad = buildHeaderPrefix(activeModelRevision, activeComponentRelease);
    const overhead = aad.length + NONCE_BYTES + TAG_BYTES;
    const maxDeflated = maxFileBytes - overhead;
    if (maxDeflated <= 0) return null;
    let sliceStart = 0;
    let deflated = deflateRawSync(Buffer.from(JSON.stringify(list), "utf8"), { level: 1 });
    while (deflated.length > maxDeflated && sliceStart < list.length) {
      const remaining = list.length - sliceStart;
      sliceStart += Math.max(1, Math.ceil(remaining * 0.25));
      deflated = deflateRawSync(Buffer.from(JSON.stringify(list.slice(sliceStart)), "utf8"), { level: 1 });
    }
    if (deflated.length > maxDeflated) return null;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", encKey, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(deflated), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      trimmedCount: sliceStart,
      payload: Buffer.concat([aad, nonce, ciphertext, tag]),
    };
  }

  function flush({ expectedEpoch } = {}) {
    cancelSaveTimer();
    if (!active || !dirty || !encKey || !macKey) return false;
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) return false;
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return false;
    }
    dirty = false;
    try {
      const list = [...entries.entries()];
      if (!list.length) {
        unlinkSafe(filePath);
        knownAbsentOnDisk = true;
        return true;
      }
      const encoded = encodeBoundedEnvelope(list);
      if (!encoded) {
        stats.save_errors++;
        return false;
      }
      if (encoded.trimmedCount > 0) {
        let drop = encoded.trimmedCount;
        for (const k of entries.keys()) {
          if (drop-- <= 0) break;
          entries.delete(k);
        }
      }
      writeAtomicEncrypted(filePath, encoded.payload);
      knownAbsentOnDisk = false;
      stats.saves++;
      return true;
    } catch {
      stats.save_errors++;
      return false;
    }
  }

  function scheduleSave() {
    if (!active || saveTimer) return;
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return;
    }
    const scheduledEpoch = epoch;
    if (saveDebounceMs === 0) {
      flush({ expectedEpoch: scheduledEpoch });
      return;
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush({ expectedEpoch: scheduledEpoch });
    }, saveDebounceMs);
    saveTimer.unref?.();
  }

  function activate({ keyBytes, modelRevision, componentRelease }) {
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return;
    }
    if (typeof componentRelease !== "string" || !componentRelease) {
      deactivateAndWipe({ unlinkDisk: false });
      return;
    }
    const rev = String(modelRevision || "");
    const rel = componentRelease;
    const binding = `${rev}\0${rel}`;
    const fingerprint = createHmac("sha256", keyBytes).update("ccdx-cache-fp").digest("hex");
    if (active && activeBinding === binding && activeKeyFingerprint === fingerprint) {
      return;
    }
    epoch++;
    cancelSaveTimer();
    zeroKeys();
    const derived = deriveSubkeys(keyBytes);
    encKey = derived.encKey;
    macKey = derived.macKey;
    active = true;
    activeBinding = binding;
    activeModelRevision = rev;
    activeComponentRelease = rel;
    activeKeyFingerprint = fingerprint;
    dirty = false;
    stats.enabled = true;
    hydrateFromDisk();
  }

  function deactivateAndWipe({ unlinkDisk = true, forceUnlink = true } = {}) {
    const wasActive = active;
    if (!wasActive && (!unlinkDisk || (!forceUnlink && knownAbsentOnDisk))) return;
    epoch++;
    cancelSaveTimer();
    active = false;
    dirty = false;
    activeBinding = null;
    activeModelRevision = null;
    activeComponentRelease = null;
    entries.clear();
    zeroKeys();
    stats.enabled = false;
    stats.hydrated = false;
    if (unlinkDisk && (forceUnlink || wasActive || !knownAbsentOnDisk)) {
      const removed = unlinkSafe(filePath);
      knownAbsentOnDisk = true;
      if (removed) stats.last_load_status = "wiped";
    }
  }

  function captureEpoch() {
    if (!active || !encKey || !macKey) return -1;
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return -1;
    }
    return epoch;
  }

  function lookup(inMemKey, text, validateFindings) {
    if (!active || !macKey || typeof inMemKey !== "string" || typeof text !== "string") return undefined;
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return undefined;
    }
    const hmacHex = hmacLookupKey(inMemKey);
    const tuples = entries.get(hmacHex);
    if (!tuples) return undefined;
    // Refresh LRU position.
    entries.delete(hmacHex);
    entries.set(hmacHex, tuples);
    try {
      const spans = tuples.map(([start, end, label, score]) => ({ start, end, label, score }));
      const validated = validateFindings([text], [spans])[0];
      stats.disk_hits++;
      return validated;
    } catch {
      // Fail closed on any offset/UTF-8 boundary mismatch for this text.
      entries.delete(hmacHex);
      dirty = true;
      scheduleSave();
      return undefined;
    }
  }

  function record(inMemKey, found, { epoch: expectedEpoch, componentRelease: expectedComponentRelease } = {}) {
    if (!active || !macKey || typeof inMemKey !== "string" || !Array.isArray(found)) return false;
    if (!persistenceAllowed()) {
      deactivateAndWipe();
      return false;
    }
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) return false;
    if (expectedComponentRelease !== undefined && expectedComponentRelease !== activeComponentRelease) return false;
    const tuples = [];
    for (const span of found) {
      if (!span || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0 || span.end <= span.start) return false;
      if (typeof span.label !== "string" || !span.label || !Number.isFinite(span.score) || span.score < 0 || span.score > 1) return false;
      tuples.push([span.start, span.end, span.label, span.score]);
    }
    const hmacHex = hmacLookupKey(inMemKey);
    entries.delete(hmacHex);
    entries.set(hmacHex, tuples);
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    dirty = true;
    scheduleSave();
    return true;
  }

  function clear() {
    epoch++;
    cancelSaveTimer();
    entries.clear();
    dirty = false;
    stats.hydrated = false;
    const removed = unlinkSafe(filePath);
    knownAbsentOnDisk = true;
    if (removed) stats.last_load_status = "wiped";
  }

  function close() {
    if (active && dirty) flush({ expectedEpoch: epoch });
    epoch++;
    cancelSaveTimer();
    active = false;
    dirty = false;
    activeBinding = null;
    activeModelRevision = null;
    activeComponentRelease = null;
    entries.clear();
    zeroKeys();
    stats.enabled = false;
    stats.hydrated = false;
  }

  return {
    filePath,
    activate,
    deactivateAndWipe,
    captureEpoch,
    lookup,
    record,
    flush,
    clear,
    close,
    isActive: () => active,
    activeComponentRelease: () => activeComponentRelease,
    snapshot: () => ({
      enabled: stats.enabled,
      hydrated: stats.hydrated,
      component_release: activeComponentRelease,
      entries: entries.size,
      disk_hits: stats.disk_hits,
      saves: stats.saves,
      save_errors: stats.save_errors,
      last_load_status: stats.last_load_status,
    }),
  };
}
