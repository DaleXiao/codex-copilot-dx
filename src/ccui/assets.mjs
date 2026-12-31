// Thread-scoped safe image asset bridge for CCUI <Image asset="..." />.
// Reuses images produced by Codex's native ccdx_images.imagegen tool (saved under
// <codexHome>/generated_images/ccdx/<sha256(threadId).slice(0,32)>/) without arbitrary
// filesystem access, cross-thread leaks, or duplicate generation.

import { realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { codexPaths } from "../codex-paths.mjs";

const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_DELIVERED_BYTES = 256 * 1024;
const MAX_ASSETS_PER_PANEL = 16;
const MAX_DIMENSION = 960;
const MAX_TRACKED_TOOL_OUTPUT_CALLS = 64;
const MAX_PATHS_PER_TOOL_OUTPUT = 16;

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

// Compute the exact per-thread image output directory matching src/codex-image-host.mjs.
// Fails closed (returns null) when sessionId is missing or invalid.
export function ccuiThreadAssetDirectory(generatedRoot, sessionId) {
  if (typeof generatedRoot !== "string" || !generatedRoot) return null;
  const raw = normalizeSessionThreadId(sessionId);
  if (!raw) return null;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return path.join(generatedRoot, hash);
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

// Extract savedPath values emitted ONLY by verified ccdx_images.imagegen function_call_output items.
export function extractSessionImagePaths(input, { allowedCallIds } = {}) {
  if (!Array.isArray(input)) return [];
  const imagegenCallIds = new Set();
  if (allowedCallIds) {
    for (const id of allowedCallIds) {
      if (typeof id === "string" && id) imagegenCallIds.add(id);
    }
  }
  for (const item of input) {
    if (isCcuiImagegenCall(item) && typeof item.call_id === "string" && item.call_id) {
      imagegenCallIds.add(item.call_id);
    }
  }
  if (!imagegenCallIds.size) return [];
  const paths = [];
  const seen = new Set();
  const add = value => {
    if (typeof value === "string" && value && !seen.has(value)) {
      seen.add(value);
      paths.push(value);
    }
  };
  for (const item of input) {
    if (!item || typeof item !== "object" || item.type !== "function_call_output") continue;
    if (typeof item.call_id !== "string" || !imagegenCallIds.has(item.call_id)) continue;
    collectSavedPathsFromOutput(item.output, add);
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
    const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : null;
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

  async function resolveAllowedFile(candidate, sessionId) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    const threadRoot = ccuiThreadAssetDirectory(generatedRoot, sessionId);
    if (!threadRoot) return null;
    try {
      const rootReal = await fs.realpath(generatedRoot);
      const threadReal = await fs.realpath(threadRoot);
      const expectedThreadReal = path.join(rootReal, path.basename(threadRoot));
      if (threadReal !== expectedThreadReal || !isInside(rootReal, threadReal)) return null;
      const fileReal = await fs.realpath(path.resolve(candidate));
      if (!isStrictlyInside(threadReal, fileReal)) return null;
      const stat = await fs.stat(fileReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_BYTES) return null;
      return fileReal;
    } catch {
      return null;
    }
  }

  function resolveAllowedFileSync(candidate, sessionId) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    const threadRoot = ccuiThreadAssetDirectory(generatedRoot, sessionId);
    if (!threadRoot) return null;
    try {
      const rootReal = realpathSync(generatedRoot);
      const threadReal = realpathSync(threadRoot);
      const expectedThreadReal = path.join(rootReal, path.basename(threadRoot));
      if (threadReal !== expectedThreadReal || !isInside(rootReal, threadReal)) return null;
      const fileReal = realpathSync(path.resolve(candidate));
      if (!isStrictlyInside(threadReal, fileReal)) return null;
      const stat = statSync(fileReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_BYTES) return null;
      return fileReal;
    } catch {
      return null;
    }
  }

  return {
    generatedRoot,
    registerPaths(panel, rawPaths, sessionId = panel?.scope?.sessionId) {
      if (!panel || !Array.isArray(rawPaths) || !rawPaths.length) return;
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
      for (const raw of rawPaths) {
        if (panel.assets.size >= MAX_ASSETS_PER_PANEL) break;
        const resolved = resolveAllowedFileSync(raw, effectiveSession);
        if (!resolved) continue;
        const existingId = panel.assetLookup.get(resolved);
        if (existingId) {
          panel.assetLookup.set(raw, existingId);
          continue;
        }
        const id = "img_" + randomUUID().replace(/-/g, "").slice(0, 12);
        panel.assets.set(id, { id, path: resolved, sessionId: effectiveSession, dataUrl: null });
        panel.assetLookup.set(resolved, id);
        panel.assetLookup.set(raw, id);
        panel.assetLookup.set(path.basename(resolved), id);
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
      if (!panelThread || (entry.sessionId && entry.sessionId !== panelThread)) return null;
      const verified = await resolveAllowedFile(entry.path, panelSession);
      if (!verified) return null;
      if (entry.dataUrl) return { id, dataUrl: entry.dataUrl };
      const rawBytes = await fs.readFile(verified);
      const mime = detectImageMime(rawBytes);
      if (!mime) return null;
      let outBytes = rawBytes, outMime = mime;
      if (rawBytes.length > MAX_DELIVERED_BYTES) {
        const sharp = await loadSharp();
        if (sharp) {
          outBytes = await sharp(rawBytes)
            .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer();
          outMime = "image/webp";
        }
      }
      if (outBytes.length > MAX_DELIVERED_BYTES * 2) return null;
      entry.dataUrl = `data:${outMime};base64,${outBytes.toString("base64")}`;
      return { id, dataUrl: entry.dataUrl };
    },
  };
}
