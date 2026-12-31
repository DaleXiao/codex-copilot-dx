// Session-scoped safe image asset bridge for CCUI <Image asset="..." />.
// Reuses images produced by Codex's native ccdx_images.imagegen tool (saved under
// <codexHome>/generated_images/ccdx/) without arbitrary filesystem access or duplicate generation.

import { realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { codexPaths } from "../codex-paths.mjs";

const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_DELIVERED_BYTES = 256 * 1024;
const MAX_ASSETS_PER_PANEL = 16;
const MAX_DIMENSION = 960;

function detectImageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  return null;
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

// Extract savedPath values emitted by Codex native ccdx_images.imagegen tool outputs in the turn input.
export function extractSessionImagePaths(input) {
  if (!Array.isArray(input)) return [];
  const paths = [];
  const seen = new Set();
  const add = value => {
    if (typeof value === "string" && value && !seen.has(value)) {
      seen.add(value);
      paths.push(value);
    }
  };
  const scanText = text => {
    if (typeof text !== "string" || (!text.includes("savedPath") && !text.includes("generated_images"))) return;
    try {
      const parsed = JSON.parse(text);
      add(parsed?.savedPath);
      add(parsed?.path);
      if (Array.isArray(parsed?.images)) {
        for (const img of parsed.images) { add(img?.savedPath); add(img?.path); }
      }
    } catch { /* ignore non-JSON tool text */ }
  };
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.output === "string") scanText(item.output);
    else if (Array.isArray(item.output)) {
      for (const part of item.output) scanText(part?.text);
    }
  }
  return paths;
}

export function createCcuiAssetStore(options = {}) {
  const codexHome = codexPaths(options).directory;
  const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
  let sharpLoader = options.sharpLoader;

  async function loadSharp() {
    if (sharpLoader) return sharpLoader();
    try { return (await import("sharp")).default; } catch { return null; }
  }

  async function resolveAllowedFile(candidate) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    try {
      const rootReal = await fs.realpath(generatedRoot);
      const fileReal = await fs.realpath(path.resolve(candidate));
      if (!isInside(rootReal, fileReal)) return null;
      const stat = await fs.stat(fileReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_BYTES) return null;
      return fileReal;
    } catch {
      return null;
    }
  }

  function resolveAllowedFileSync(candidate) {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return null;
    try {
      const rootReal = realpathSync(generatedRoot);
      const fileReal = realpathSync(path.resolve(candidate));
      if (!isInside(rootReal, fileReal)) return null;
      const stat = statSync(fileReal);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_BYTES) return null;
      return fileReal;
    } catch {
      return null;
    }
  }

  return {
    generatedRoot,
    registerPaths(panel, rawPaths) {
      if (!panel || !Array.isArray(rawPaths) || !rawPaths.length) return;
      panel.assets ??= new Map();
      panel.assetLookup ??= new Map();
      for (const raw of rawPaths) {
        if (panel.assets.size >= MAX_ASSETS_PER_PANEL) break;
        const resolved = resolveAllowedFileSync(raw);
        if (!resolved) continue;
        if (panel.assetLookup.has(resolved)) continue;
        const id = "img_" + randomUUID().replace(/-/g, "").slice(0, 12);
        panel.assets.set(id, { id, path: resolved, dataUrl: null });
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
      if (entry.dataUrl) return { id, dataUrl: entry.dataUrl };
      const verified = await resolveAllowedFile(entry.path);
      if (!verified) return null;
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
