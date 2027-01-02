// Thread-scoped safe image asset bridge for CCUI <Image asset="..." />.
// Reuses images produced by Codex's native ccdx_images.imagegen tool (saved under
// <codexHome>/generated_images/ccdx/<sha256(threadId).slice(0,32)>/) and bound to
// host-saved execution receipts under <codexHome>/generated_images/ccdx/.receipts/,
// preventing arbitrary filesystem access, forged request claims, and cross-thread leaks.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { codexPaths } from "../codex-paths.mjs";

export const CCUI_MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_SOURCE_BYTES = CCUI_MAX_SOURCE_BYTES;
const MAX_DELIVERED_BYTES = 256 * 1024;
const MAX_ASSETS_PER_PANEL = 16;
const MAX_DIMENSION = 960;
const MAX_TRACKED_TOOL_OUTPUT_CALLS = 64;
const MAX_PATHS_PER_TOOL_OUTPUT = 16;
const MAX_RECEIPT_BYTES = 4096;
const RECEIPT_VERSION = 1;
const RECEIPT_NAMESPACE = "ccdx_images";
const RECEIPT_TOOL = "imagegen";
const RECEIPT_THREAD_HASH = /^[a-f0-9]{32}$/;
const RECEIPT_SHA256 = /^[a-f0-9]{64}$/;
const RECEIPT_KEYS = Object.freeze([
  "version",
  "namespace",
  "tool",
  "threadHash",
  "callId",
  "fileName",
  "sha256",
  "createdAt",
]);
const NOFOLLOW_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const realpathNativeSync = realpathSync.native || realpathSync;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function detectImageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  return null;
}

function isInside(root, candidate) {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate === root || candidate.startsWith(prefix);
}

function isStrictlyInside(root, candidate) {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate !== root && candidate.startsWith(prefix);
}

function normalizeSessionThreadId(sessionId) {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 264 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const raw = trimmed.startsWith("session:") ? trimmed.slice("session:".length).trim() : trimmed;
  if (!raw || raw.length > 256 || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

function normalizeCcuiCallId(callId) {
  if (typeof callId !== "string") return null;
  const trimmed = callId.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeReceiptFileName(fileName) {
  if (typeof fileName !== "string" || !fileName || fileName.length > 255) return null;
  if (fileName === "." || fileName === ".." || fileName.startsWith(".")) return null;
  if (fileName.includes("/") || fileName.includes("\\") || /[\u0000-\u001f\u007f]/.test(fileName)) return null;
  if (path.basename(fileName) !== fileName) return null;
  return fileName;
}

export function ccuiThreadHash(sessionId) {
  const raw = normalizeSessionThreadId(sessionId);
  if (!raw) return null;
  return sha256Hex(raw).slice(0, 32);
}

// Compute the exact per-thread image output directory matching src/codex-image-host.mjs.
// Fails closed (returns null) when sessionId is missing or invalid.
export function ccuiThreadAssetDirectory(generatedRoot, sessionId) {
  if (typeof generatedRoot !== "string" || !generatedRoot) return null;
  const hash = ccuiThreadHash(sessionId);
  if (!hash) return null;
  return path.join(generatedRoot, hash);
}

export function ccuiAssetReceiptsDirectory(generatedRoot) {
  if (typeof generatedRoot !== "string" || !generatedRoot) return null;
  return path.join(generatedRoot, ".receipts");
}

export function ccuiAssetReceiptKey(threadHash, callId, fileName) {
  if (typeof threadHash !== "string" || !RECEIPT_THREAD_HASH.test(threadHash)) return null;
  const normalizedCallId = normalizeCcuiCallId(callId);
  const normalizedFileName = normalizeReceiptFileName(fileName);
  if (!normalizedCallId || !normalizedFileName) return null;
  return sha256Hex(`${threadHash}\0${normalizedCallId}\0${normalizedFileName}`).slice(0, 48) + ".json";
}

export async function writeCcuiAssetReceipt({
  codexHome,
  generatedRoot,
  threadId,
  callId,
  savedPath,
  bytes,
  createdAt = Date.now(),
} = {}) {
  const root = typeof generatedRoot === "string" && generatedRoot.trim() && !generatedRoot.includes("\0")
    ? path.resolve(generatedRoot)
    : (typeof codexHome === "string" && codexHome.trim() && !codexHome.includes("\0")
      ? path.join(path.resolve(codexHome), "generated_images", "ccdx")
      : null);
  if (!root) throw new Error("Invalid CCUI asset root.");
  const threadHash = ccuiThreadHash(threadId);
  if (!threadHash) throw new Error("Invalid CCUI asset threadId.");
  const normalizedCallId = normalizeCcuiCallId(callId);
  if (!normalizedCallId) throw new Error("Invalid CCUI asset callId.");
  if (typeof savedPath !== "string" || !savedPath || savedPath.includes("\0") || savedPath.endsWith("/") || savedPath.endsWith("\\")) {
    throw new Error("Invalid CCUI asset savedPath.");
  }
  const fileName = normalizeReceiptFileName(path.basename(savedPath));
  if (!fileName) throw new Error("Invalid CCUI asset fileName.");
  if (!Buffer.isBuffer(bytes) || bytes.length <= 0 || bytes.length > MAX_SOURCE_BYTES) {
    throw new Error("Invalid CCUI asset bytes.");
  }
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new Error("Invalid CCUI asset receipt timestamp.");
  }
  const sha256 = sha256Hex(bytes);
  const receiptsDir = ccuiAssetReceiptsDirectory(root);
  await fs.mkdir(receiptsDir, { recursive: true, mode: 0o700 });
  const rootReal = await fs.realpath(root);
  const receiptsLstat = await fs.lstat(receiptsDir);
  if (!receiptsLstat.isDirectory() || receiptsLstat.isSymbolicLink()) {
    throw new Error("Invalid CCUI asset receipts directory.");
  }
  const receiptsReal = await fs.realpath(receiptsDir);
  if (receiptsReal !== path.join(rootReal, ".receipts") || !isInside(rootReal, receiptsReal)) {
    throw new Error("Invalid CCUI asset receipts directory.");
  }
  const key = ccuiAssetReceiptKey(threadHash, normalizedCallId, fileName);
  const receiptPath = path.join(receiptsReal, key);
  const receipt = {
    version: RECEIPT_VERSION,
    namespace: RECEIPT_NAMESPACE,
    tool: RECEIPT_TOOL,
    threadHash,
    callId: normalizedCallId,
    fileName,
    sha256,
    createdAt,
  };
  try {
    await fs.writeFile(receiptPath, JSON.stringify(receipt) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error?.code !== "EEXIST") await fs.unlink(receiptPath).catch(() => {});
    throw error;
  }
  return { receiptPath, receipt };
}

function parseVerifiedCcuiReceipt(rawText, { threadHash, callId, fileName }) {
  if (typeof rawText !== "string" || !rawText) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== RECEIPT_KEYS.length) return null;
  for (const key of keys) {
    if (!RECEIPT_KEYS.includes(key)) return null;
  }
  if (parsed.version !== RECEIPT_VERSION) return null;
  if (parsed.namespace !== RECEIPT_NAMESPACE) return null;
  if (parsed.tool !== RECEIPT_TOOL) return null;
  if (parsed.threadHash !== threadHash) return null;
  if (parsed.callId !== callId) return null;
  if (parsed.fileName !== fileName) return null;
  if (typeof parsed.sha256 !== "string" || !RECEIPT_SHA256.test(parsed.sha256)) return null;
  if (!Number.isSafeInteger(parsed.createdAt) || parsed.createdAt < 0) return null;
  return parsed;
}

function readRegularFileSync(filePath, maxBytes) {
  const fd = openSync(filePath, NOFOLLOW_READ_FLAGS);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) return null;
      offset += n;
    }
    const probe = Buffer.allocUnsafe(1);
    if (readSync(fd, probe, 0, 1, offset) > 0) return null;
    return buf;
  } finally {
    closeSync(fd);
  }
}

async function readRegularFile(filePath, maxBytes) {
  const handle = await fs.open(filePath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) return null;
      offset += bytesRead;
    }
    const probe = Buffer.allocUnsafe(1);
    const extra = await handle.read(probe, 0, 1, offset);
    if (extra.bytesRead > 0) return null;
    return buf;
  } finally {
    await handle.close();
  }
}

// Strictly identify Codex native/bridged ccdx_images.imagegen function_call items.
export function isCcuiImagegenCall(item) {
  if (!item || typeof item !== "object" || item.type !== "function_call") return false;
  if (item.namespace === "ccdx_images" && item.name === "imagegen") return true;
  return !item.namespace && (item.name === "ccdx_images__imagegen" || item.name === "ccdx_images.imagegen");
}

function collectSavedPathsFromText(text, add) {
  if (typeof text !== "string" || !text.includes("savedPath")) return;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    add(parsed.savedPath);
    if (Array.isArray(parsed.images)) {
      for (const img of parsed.images) {
        if (img && typeof img === "object") add(img.savedPath);
      }
    }
  } catch { /* ignore non-JSON tool text */ }
}

function collectSavedPathsFromOutput(output, add) {
  if (typeof output === "string") {
    collectSavedPathsFromText(output, add);
  } else if (Array.isArray(output)) {
    for (const part of output) {
      if (part && typeof part === "object" && typeof part.text === "string") {
        collectSavedPathsFromText(part.text, add);
      }
    }
  }
}

// Extract { callId, savedPath } claims emitted ONLY by verified ccdx_images.imagegen
// function_call_output items.
export function extractSessionImageClaims(input, { allowedCallIds } = {}) {
  if (!Array.isArray(input)) return [];
  const imagegenCallIds = new Set();
  if (allowedCallIds) {
    for (const id of allowedCallIds) {
      const normalized = normalizeCcuiCallId(id);
      if (normalized) imagegenCallIds.add(normalized);
    }
  }
  for (const item of input) {
    if (isCcuiImagegenCall(item)) {
      const normalized = normalizeCcuiCallId(item.call_id);
      if (normalized) imagegenCallIds.add(normalized);
    }
  }
  if (!imagegenCallIds.size) return [];
  const claims = [];
  const seen = new Set();
  for (const item of input) {
    if (!item || typeof item !== "object" || item.type !== "function_call_output") continue;
    const callId = normalizeCcuiCallId(item.call_id);
    if (!callId || !imagegenCallIds.has(callId)) continue;
    const add = savedPath => {
      if (typeof savedPath !== "string" || !savedPath) return;
      const key = `${callId}\0${savedPath}`;
      if (seen.has(key)) return;
      seen.add(key);
      claims.push({ callId, savedPath });
    };
    collectSavedPathsFromOutput(item.output, add);
  }
  return claims;
}

// Extract savedPath values emitted ONLY by verified ccdx_images.imagegen function_call_output items.
export function extractSessionImagePaths(input, options = {}) {
  const claims = extractSessionImageClaims(input, options);
  const paths = [];
  const seen = new Set();
  for (const { savedPath } of claims) {
    if (!seen.has(savedPath)) {
      seen.add(savedPath);
      paths.push(savedPath);
    }
  }
  return paths;
}

// Extract a bounded call_id -> savedPath[] map from function_call_output items so pure
// previous_response_id delta turns can verify outputs against Turn N's pendingImagegenCallIds.
export function extractToolOutputSavedPaths(input) {
  if (!Array.isArray(input)) return null;
  let byCallId = null;
  for (const item of input) {
    if (!item || typeof item !== "object" || item.type !== "function_call_output") continue;
    const callId = normalizeCcuiCallId(item.call_id);
    if (!callId) continue;
    const existing = byCallId?.get(callId) || null;
    const paths = existing ? [...existing] : [];
    const seen = new Set(paths);
    const add = value => {
      if (typeof value === "string" && value && !seen.has(value) && paths.length < MAX_PATHS_PER_TOOL_OUTPUT) {
        seen.add(value);
        paths.push(value);
      }
    };
    collectSavedPathsFromOutput(item.output, add);
    if (paths.length) {
      byCallId ??= new Map();
      if (byCallId.has(callId)) byCallId.delete(callId);
      else if (byCallId.size >= MAX_TRACKED_TOOL_OUTPUT_CALLS) byCallId.delete(byCallId.keys().next().value);
      byCallId.set(callId, paths);
    }
  }
  return byCallId;
}

export function createCcuiAssetStore(options = {}) {
  const codexHome = codexPaths(options).directory;
  const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
  let sharpLoader = options.sharpLoader;

  async function loadSharp() {
    if (sharpLoader) return sharpLoader();
    try { return (await import("sharp")).default; } catch { return null; }
  }

  async function resolveAllowedFile(candidate, sessionId, callId) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    const threadHash = ccuiThreadHash(sessionId);
    const normalizedCallId = normalizeCcuiCallId(callId);
    if (!threadHash || !normalizedCallId) return null;
    const threadRoot = path.join(generatedRoot, threadHash);
    const receiptsRoot = ccuiAssetReceiptsDirectory(generatedRoot);
    if (!receiptsRoot) return null;
    try {
      const rootReal = await fs.realpath(generatedRoot);
      const threadLstat = await fs.lstat(threadRoot);
      if (!threadLstat.isDirectory() || threadLstat.isSymbolicLink()) return null;
      const threadReal = await fs.realpath(threadRoot);
      if (threadReal !== path.join(rootReal, threadHash) || !isInside(rootReal, threadReal)) return null;

      const resolvedCandidate = path.resolve(candidate);
      const candidateLstat = await fs.lstat(resolvedCandidate);
      if (!candidateLstat.isFile() || candidateLstat.isSymbolicLink() || candidateLstat.size <= 0 || candidateLstat.size > MAX_SOURCE_BYTES) return null;
      const fileReal = await fs.realpath(resolvedCandidate);
      if (path.dirname(fileReal) !== threadReal || !isStrictlyInside(threadReal, fileReal)) return null;
      const fileName = normalizeReceiptFileName(path.basename(fileReal));
      if (!fileName) return null;

      const receiptsLstat = await fs.lstat(receiptsRoot);
      if (!receiptsLstat.isDirectory() || receiptsLstat.isSymbolicLink()) return null;
      const receiptsReal = await fs.realpath(receiptsRoot);
      if (receiptsReal !== path.join(rootReal, ".receipts") || !isInside(rootReal, receiptsReal)) return null;
      const receiptKey = ccuiAssetReceiptKey(threadHash, normalizedCallId, fileName);
      if (!receiptKey) return null;
      const receiptPath = path.join(receiptsReal, receiptKey);
      const receiptLstat = await fs.lstat(receiptPath);
      if (!receiptLstat.isFile() || receiptLstat.isSymbolicLink() || receiptLstat.size <= 0 || receiptLstat.size > MAX_RECEIPT_BYTES) return null;
      const receiptReal = await fs.realpath(receiptPath);
      if (path.dirname(receiptReal) !== receiptsReal || !isStrictlyInside(receiptsReal, receiptReal)) return null;
      const receiptBytes = await readRegularFile(receiptReal, MAX_RECEIPT_BYTES);
      if (!receiptBytes) return null;
      const receipt = parseVerifiedCcuiReceipt(receiptBytes.toString("utf8"), {
        threadHash,
        callId: normalizedCallId,
        fileName,
      });
      if (!receipt) return null;

      const rawBytes = await readRegularFile(fileReal, MAX_SOURCE_BYTES);
      if (!rawBytes || sha256Hex(rawBytes) !== receipt.sha256) return null;
      const mime = detectImageMime(rawBytes);
      if (!mime) return null;
      return { fileReal, callId: normalizedCallId, sha256: receipt.sha256, rawBytes, mime };
    } catch {
      return null;
    }
  }

  function resolveAllowedFileSync(candidate, sessionId, callId) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    const threadHash = ccuiThreadHash(sessionId);
    const normalizedCallId = normalizeCcuiCallId(callId);
    if (!threadHash || !normalizedCallId) return null;
    const threadRoot = path.join(generatedRoot, threadHash);
    const receiptsRoot = ccuiAssetReceiptsDirectory(generatedRoot);
    if (!receiptsRoot) return null;
    try {
      const rootReal = realpathNativeSync(generatedRoot);
      const threadLstat = lstatSync(threadRoot);
      if (!threadLstat.isDirectory() || threadLstat.isSymbolicLink()) return null;
      const threadReal = realpathNativeSync(threadRoot);
      if (threadReal !== path.join(rootReal, threadHash) || !isInside(rootReal, threadReal)) return null;

      const resolvedCandidate = path.resolve(candidate);
      const candidateLstat = lstatSync(resolvedCandidate);
      if (!candidateLstat.isFile() || candidateLstat.isSymbolicLink() || candidateLstat.size <= 0 || candidateLstat.size > MAX_SOURCE_BYTES) return null;
      const fileReal = realpathNativeSync(resolvedCandidate);
      if (path.dirname(fileReal) !== threadReal || !isStrictlyInside(threadReal, fileReal)) return null;
      const fileName = normalizeReceiptFileName(path.basename(fileReal));
      if (!fileName) return null;

      const receiptsLstat = lstatSync(receiptsRoot);
      if (!receiptsLstat.isDirectory() || receiptsLstat.isSymbolicLink()) return null;
      const receiptsReal = realpathNativeSync(receiptsRoot);
      if (receiptsReal !== path.join(rootReal, ".receipts") || !isInside(rootReal, receiptsReal)) return null;
      const receiptKey = ccuiAssetReceiptKey(threadHash, normalizedCallId, fileName);
      if (!receiptKey) return null;
      const receiptPath = path.join(receiptsReal, receiptKey);
      const receiptLstat = lstatSync(receiptPath);
      if (!receiptLstat.isFile() || receiptLstat.isSymbolicLink() || receiptLstat.size <= 0 || receiptLstat.size > MAX_RECEIPT_BYTES) return null;
      const receiptReal = realpathNativeSync(receiptPath);
      if (path.dirname(receiptReal) !== receiptsReal || !isStrictlyInside(receiptsReal, receiptReal)) return null;
      const receiptBytes = readRegularFileSync(receiptReal, MAX_RECEIPT_BYTES);
      if (!receiptBytes) return null;
      const receipt = parseVerifiedCcuiReceipt(receiptBytes.toString("utf8"), {
        threadHash,
        callId: normalizedCallId,
        fileName,
      });
      if (!receipt) return null;

      const rawBytes = readRegularFileSync(fileReal, MAX_SOURCE_BYTES);
      if (!rawBytes || sha256Hex(rawBytes) !== receipt.sha256) return null;
      const mime = detectImageMime(rawBytes);
      if (!mime) return null;
      return { fileReal, callId: normalizedCallId, sha256: receipt.sha256, mime };
    } catch {
      return null;
    }
  }

  return {
    generatedRoot,
    registerPaths(panel, rawClaims, sessionId = panel?.scope?.sessionId) {
      if (!panel || !Array.isArray(rawClaims) || !rawClaims.length) return;
      const hasPanelSession = panel.scope?.sessionId !== undefined && panel.scope?.sessionId !== null;
      const panelThread = hasPanelSession ? normalizeSessionThreadId(panel.scope.sessionId) : null;
      const hasArgSession = sessionId !== undefined && sessionId !== null;
      const argThread = hasArgSession ? normalizeSessionThreadId(sessionId) : null;
      if (hasPanelSession && !panelThread) return;
      if (hasPanelSession && hasArgSession && argThread !== panelThread) return;
      const effectiveSession = panelThread || argThread;
      if (!effectiveSession) return;
      panel.assets ??= new Map();
      panel.assetLookup ??= new Map();
      for (const claim of rawClaims) {
        if (panel.assets.size >= MAX_ASSETS_PER_PANEL) break;
        if (!claim || typeof claim !== "object" || Array.isArray(claim)) continue;
        const { callId, savedPath: raw } = claim;
        if (typeof callId !== "string" || typeof raw !== "string") continue;
        const existingRawId = panel.assetLookup.get(raw);
        if (existingRawId && panel.assets.get(existingRawId)?.sessionId === effectiveSession) continue;
        const verified = resolveAllowedFileSync(raw, effectiveSession, callId);
        if (!verified) continue;
        const existingId = panel.assetLookup.get(verified.fileReal);
        if (existingId) {
          panel.assetLookup.set(raw, existingId);
          continue;
        }
        const id = "img_" + randomUUID().replace(/-/g, "").slice(0, 12);
        panel.assets.set(id, {
          id,
          path: verified.fileReal,
          callId: verified.callId,
          sha256: verified.sha256,
          sessionId: effectiveSession,
          dataUrl: null,
        });
        panel.assetLookup.set(verified.fileReal, id);
        panel.assetLookup.set(raw, id);
        panel.assetLookup.set(path.basename(verified.fileReal), id);
      }
    },
    resolveRef(panel, ref) {
      if (!panel?.assets || typeof ref !== "string" || !ref) return null;
      if (panel.assets.has(ref)) return ref;
      return panel.assetLookup?.get(ref) || null;
    },
    async readAsset(panel, ref) {
      const id = this.resolveRef(panel, ref);
      if (!id) return null;
      const entry = panel.assets.get(id);
      if (!entry) return null;
      const panelSession = panel?.scope?.sessionId;
      const panelThread = normalizeSessionThreadId(panelSession);
      if (!panelThread || !entry.sessionId || entry.sessionId !== panelThread || !entry.callId || !entry.sha256) return null;
      const verified = await resolveAllowedFile(entry.path, panelSession, entry.callId);
      if (!verified || verified.fileReal !== entry.path || verified.sha256 !== entry.sha256) return null;
      if (entry.dataUrl) return { id, dataUrl: entry.dataUrl };
      const { rawBytes, mime } = verified;
      let outBytes = rawBytes, outMime = mime;
      if (rawBytes.length > MAX_DELIVERED_BYTES) {
        let sharp = null;
        try { sharp = await loadSharp(); } catch { sharp = null; }
        if (sharp) {
          try {
            outBytes = await sharp(rawBytes)
              .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true })
              .webp({ quality: 80 })
              .toBuffer();
            outMime = "image/webp";
          } catch {
            return null;
          }
        }
      }
      if (outBytes.length > MAX_DELIVERED_BYTES * 2) return null;
      entry.dataUrl = `data:${outMime};base64,${outBytes.toString("base64")}`;
      return { id, dataUrl: entry.dataUrl };
    },
  };
}
