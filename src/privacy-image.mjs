import { createHash } from "node:crypto";
import { privacyFailure } from "./privacy-model.mjs";
import { collectPrivacyTextSpans } from "./privacy-transform.mjs";

const DATA_URL_RE = /^data:(image\/[a-z0-9+.-]+);base64,([\s\S]+)$/i;
const MAX_CONCURRENT_IMAGES = 2;
const MAX_WEBP_PIXELS = 64 * 1024 * 1024;
const WEBP_RIFF = Buffer.from("RIFF");
const WEBP_TAG = Buffer.from("WEBP");

let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import("sharp")
      .then(mod => {
        const sharpFn = mod.default || mod;
        if (typeof sharpFn?.cache === "function") sharpFn.cache(false);
        if (typeof sharpFn?.concurrency === "function") sharpFn.concurrency(MAX_CONCURRENT_IMAGES);
        return sharpFn;
      })
      .catch(() => null);
  }
  return sharpPromise;
}

export function parseInlineImageDataUrl(value) {
  if (typeof value !== "string" || !value.startsWith("data:")) return null;
  const match = DATA_URL_RE.exec(value);
  if (!match) return null;
  const mediaType = match[1].toLowerCase();
  const data = match[2];
  if (!data) return null;
  return { mediaType, data };
}

function isWebp(mediaType, base64Data) {
  if (mediaType === "image/webp") return true;
  if (typeof base64Data !== "string" || base64Data.length < 16) return false;
  try {
    const head = Buffer.from(base64Data.slice(0, 24).replace(/\s+/g, ""), "base64");
    return head.length >= 12 && head.subarray(0, 4).equals(WEBP_RIFF) && head.subarray(8, 12).equals(WEBP_TAG);
  } catch {
    return false;
  }
}

function step(prev, key) {
  return { prev, key };
}

function shallowClone(value) {
  return Array.isArray(value) ? value.slice() : { ...value };
}

function cowSet(root, cloned, fieldPath, value) {
  const keys = [];
  for (let node = fieldPath; node; node = node.prev) keys.push(node.key);
  let nextRoot = root;
  if (!cloned.has(nextRoot)) {
    nextRoot = shallowClone(nextRoot);
    cloned.add(nextRoot);
  }
  let cur = nextRoot;
  for (let i = keys.length - 1; i > 0; i--) {
    const k = keys[i];
    let child = cur[k];
    if (!cloned.has(child)) {
      child = shallowClone(child);
      cloned.add(child);
      cur[k] = child;
    }
    cur = child;
  }
  cur[keys[0]] = value;
  return nextRoot;
}

export function collectRequestImages(body, protocol) {
  const refs = [];
  if (!body || typeof body !== "object") return refs;

  const pushDataUrl = (url, path) => {
    const parsed = parseInlineImageDataUrl(url);
    if (!parsed) return;
    refs.push({
      mediaType: parsed.mediaType,
      data: parsed.data,
      apply: (root, cloned, nextType, nextData) => cowSet(root, cloned, path, `data:${nextType};base64,${nextData}`),
    });
  };

  const pushSourceBlock = (source, sourcePath, typeKey, dataKey) => {
    const mediaType = typeof source?.[typeKey] === "string" ? source[typeKey].toLowerCase() : "";
    const data = typeof source?.[dataKey] === "string" ? source[dataKey] : "";
    if (!mediaType.startsWith("image/") || !data) return;
    refs.push({
      mediaType,
      data,
      apply: (root, cloned, nextType, nextData) => {
        let out = cowSet(root, cloned, step(sourcePath, dataKey), nextData);
        if (nextType && nextType !== mediaType) {
          out = cowSet(out, cloned, step(sourcePath, typeKey), nextType);
        }
        return out;
      },
    });
  };

  if (protocol === "responses") {
    const scanResponsesBlock = (block, blockPath) => {
      if (!block || typeof block !== "object") return;
      if (block.type === "input_image" || block.type === "computer_screenshot") {
        if (typeof block.image_url === "string") {
          pushDataUrl(block.image_url, step(blockPath, "image_url"));
        } else if (block.image_url && typeof block.image_url === "object" && typeof block.image_url.url === "string") {
          pushDataUrl(block.image_url.url, step(step(blockPath, "image_url"), "url"));
        }
      }
    };
    if (Array.isArray(body.input)) {
      const inputPath = step(null, "input");
      for (let i = 0; i < body.input.length; i++) {
        const item = body.input[i];
        if (!item || typeof item !== "object") continue;
        const itemPath = step(inputPath, i);
        scanResponsesBlock(item, itemPath);
        if (Array.isArray(item.content)) {
          const contentPath = step(itemPath, "content");
          for (let j = 0; j < item.content.length; j++) scanResponsesBlock(item.content[j], step(contentPath, j));
        }
        if (Array.isArray(item.output)) {
          const outputPath = step(itemPath, "output");
          for (let j = 0; j < item.output.length; j++) scanResponsesBlock(item.output[j], step(outputPath, j));
        } else if (item.output && typeof item.output === "object") {
          scanResponsesBlock(item.output, step(itemPath, "output"));
        }
      }
    }
    return refs;
  }

  if (protocol === "messages") {
    const scanMessageBlock = (block, blockPath) => {
      if (!block || typeof block !== "object") return;
      if (block.type === "image" && block.source?.type === "base64") {
        pushSourceBlock(block.source, step(blockPath, "source"), "media_type", "data");
      } else if (block.type === "tool_result" && Array.isArray(block.content)) {
        const contentPath = step(blockPath, "content");
        for (let k = 0; k < block.content.length; k++) scanMessageBlock(block.content[k], step(contentPath, k));
      }
    };
    if (Array.isArray(body.messages)) {
      const messagesPath = step(null, "messages");
      for (let i = 0; i < body.messages.length; i++) {
        const msg = body.messages[i];
        if (!Array.isArray(msg?.content)) continue;
        const contentPath = step(step(messagesPath, i), "content");
        for (let j = 0; j < msg.content.length; j++) scanMessageBlock(msg.content[j], step(contentPath, j));
      }
    }
    return refs;
  }

  if (protocol === "chat") {
    if (Array.isArray(body.messages)) {
      const messagesPath = step(null, "messages");
      for (let i = 0; i < body.messages.length; i++) {
        const msg = body.messages[i];
        if (!Array.isArray(msg?.content)) continue;
        const contentPath = step(step(messagesPath, i), "content");
        for (let j = 0; j < msg.content.length; j++) {
          const part = msg.content[j];
          if (!part || typeof part !== "object" || part.type !== "image_url") continue;
          const partPath = step(contentPath, j);
          if (typeof part.image_url === "string") {
            pushDataUrl(part.image_url, step(partPath, "image_url"));
          } else if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string") {
            pushDataUrl(part.image_url.url, step(step(partPath, "image_url"), "url"));
          }
        }
      }
    }
    return refs;
  }

  if (protocol === "gemini") {
    const scanParts = (parts, partsPath) => {
      if (!Array.isArray(parts)) return;
      for (let j = 0; j < parts.length; j++) {
        const part = parts[j];
        if (!part || typeof part !== "object") continue;
        const partPath = step(partsPath, j);
        if (part.inlineData && typeof part.inlineData === "object") {
          pushSourceBlock(part.inlineData, step(partPath, "inlineData"), "mimeType", "data");
        } else if (part.inline_data && typeof part.inline_data === "object") {
          pushSourceBlock(part.inline_data, step(partPath, "inline_data"), "mime_type", "data");
        }
        if (Array.isArray(part.functionResponse?.parts)) {
          scanParts(part.functionResponse.parts, step(step(partPath, "functionResponse"), "parts"));
        }
      }
    };
    const rootContents = Array.isArray(body.request?.contents)
      ? { contents: body.request.contents, path: step(step(null, "request"), "contents") }
      : Array.isArray(body.contents)
        ? { contents: body.contents, path: step(null, "contents") }
        : null;
    if (rootContents) {
      for (let i = 0; i < rootContents.contents.length; i++) {
        const item = rootContents.contents[i];
        if (Array.isArray(item?.parts)) scanParts(item.parts, step(step(rootContents.path, i), "parts"));
      }
    }
    return refs;
  }

  return refs;
}

export function requestHasInlineImages(body, protocol) {
  return collectRequestImages(body, protocol).length > 0;
}

async function runBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function throwForStrictUnread(reason) {
  if (reason === "ocr_model_missing") throw privacyFailure("ocr_model_missing");
  if (reason === "component_upgrade_required") throw privacyFailure("image_component_upgrade_required");
  if (reason === "platform_unsupported") throw privacyFailure("image_platform_unsupported");
  throw privacyFailure("image_unread");
}

function utf16ToUtf8Offset(text, utf16Index) {
  return utf16Index <= 0 ? 0 : Buffer.byteLength(text.slice(0, utf16Index), "utf8");
}

export async function maskPrivacyImages(body, {
  protocol,
  mode = "strict",
  personal = false,
  engine = "auto",
  ocrImage,
  redactImage,
  detectTexts,
  mintPlaceholder,
  signal,
  sharpImpl,
} = {}) {
  const refs = collectRequestImages(body, protocol);
  if (!refs.length) {
    return { body, count: 0, images: 0, redacted_images: 0, unread_images: 0, unread_reasons: [] };
  }
  if (signal?.aborted) throw signal.reason;

  // Deduplicate identical images inside one request so repeated screenshots run OCR once.
  const groups = new Map();
  for (const ref of refs) {
    const hash = createHash("sha256").update(ref.mediaType).update("\0").update(ref.data).digest("hex");
    let group = groups.get(hash);
    if (!group) {
      group = { hash, mediaType: ref.mediaType, data: ref.data, refs: [] };
      groups.set(hash, group);
    }
    group.refs.push(ref);
  }

  const uniqueGroups = [...groups.values()];
  const outcomes = await runBounded(uniqueGroups, MAX_CONCURRENT_IMAGES, async group => {
    if (signal?.aborted) throw signal.reason;
    const webp = isWebp(group.mediaType, group.data);
    let workerData = group.data;
    let sharpFn = null;

    if (webp) {
      sharpFn = sharpImpl || await loadSharp();
      if (!sharpFn) {
        return { unread: true, reason: "unsupported_format" };
      }
      try {
        const raw = Buffer.from(group.data.replace(/\s+/g, ""), "base64");
        const meta = await sharpFn(raw, { limitInputPixels: MAX_WEBP_PIXELS }).metadata();
        if (meta.pages && meta.pages > 1) return { unread: true, reason: "animated_webp" };
        if (!meta.width || !meta.height || meta.width * meta.height > MAX_WEBP_PIXELS) {
          return { unread: true, reason: "too_large" };
        }
        const pngBuf = await sharpFn(raw, { limitInputPixels: MAX_WEBP_PIXELS }).png({ compressionLevel: 1 }).toBuffer();
        workerData = pngBuf.toString("base64");
      } catch {
        return { unread: true, reason: "decode_failed" };
      }
    }

    if (signal?.aborted) throw signal.reason;
    const readRes = await ocrImage({ data: workerData, engine, signal });
    if (!readRes || readRes.unread) {
      return { unread: true, reason: readRes?.reason || "ocr_failed" };
    }

    const ocrText = typeof readRes.text === "string" ? readRes.text : "";
    if (!ocrText.trim()) {
      return { changed: false, count: 0, engine: readRes.engine || engine };
    }

    if (signal?.aborted) throw signal.reason;
    const found = detectTexts ? await detectTexts([ocrText], { signal }) : [[]];
    if (!Array.isArray(found) || found.length !== 1) throw privacyFailure("engine_invalid");
    const merged = collectPrivacyTextSpans(ocrText, found[0], { personal, valueOnly: true });
    if (!merged.length) {
      return { changed: false, count: 0, engine: readRes.engine || engine };
    }

    const nativeSpans = [];
    for (const span of merged) {
      const value = ocrText.slice(span.start, span.end);
      const token = mintPlaceholder(value, span.kind);
      if (!token) continue;
      nativeSpans.push({
        start: utf16ToUtf8Offset(ocrText, span.start),
        end: utf16ToUtf8Offset(ocrText, span.end),
        label: token,
      });
    }
    if (!nativeSpans.length) {
      return { changed: false, count: 0, engine: readRes.engine || engine };
    }

    if (signal?.aborted) throw signal.reason;
    let redRes = await redactImage({
      imageKey: readRes.image_key,
      engine: readRes.engine || engine,
      spans: nativeSpans,
      signal,
    });
    if (redRes?.unread && redRes.reason === "cache_miss") {
      // Retry once with base64 fallback if decoded pixel cache was evicted under load.
      redRes = await redactImage({
        imageKey: readRes.image_key,
        engine: readRes.engine || engine,
        data: workerData,
        spans: nativeSpans,
        signal,
      });
    }
    if (!redRes || redRes.unread || typeof redRes.data !== "string" || !redRes.data) {
      return { unread: true, reason: redRes?.reason || "encode_failed" };
    }

    let nextType = redRes.media_type || group.mediaType;
    let nextData = redRes.data;
    if (webp && sharpFn) {
      try {
        const reencoded = await sharpFn(Buffer.from(nextData, "base64")).webp({ quality: 92 }).toBuffer();
        nextType = "image/webp";
        nextData = reencoded.toString("base64");
      } catch {
        nextType = "image/png";
      }
    }
    return { changed: true, count: nativeSpans.length, mediaType: nextType, data: nextData, engine: readRes.engine || engine };
  });

  let copy = body;
  const cloned = new Set();
  let totalCount = 0;
  let redactedImages = 0;
  let unreadImages = 0;
  const unreadReasons = new Set();

  for (let i = 0; i < uniqueGroups.length; i++) {
    const group = uniqueGroups[i];
    const outcome = outcomes[i];
    if (outcome.unread) {
      if (mode === "strict") throwForStrictUnread(outcome.reason);
      unreadImages += group.refs.length;
      unreadReasons.add(outcome.reason);
      continue;
    }
    if (outcome.changed) {
      for (const ref of group.refs) {
        copy = ref.apply(copy, cloned, outcome.mediaType, outcome.data);
      }
      totalCount += outcome.count * group.refs.length;
      redactedImages += group.refs.length;
    }
  }

  return {
    body: redactedImages ? copy : body,
    count: totalCount,
    images: refs.length,
    redacted_images: redactedImages,
    unread_images: unreadImages,
    unread_reasons: [...unreadReasons],
  };
}
