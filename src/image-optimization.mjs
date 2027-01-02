import { createHash } from "node:crypto";
import {
  canonicalInlineImageIdentity,
  parseInlineImageDataHeader,
  readResponsesImagePart,
  readResponsesToolOutputParts,
} from "./responses-content.mjs";
import { createBoundedResultCache } from "./bounded-result-cache.mjs";
import { status } from "./status.mjs";
import { measureRequestStage, measureRequestStageAsync } from "./stream-performance.mjs";
import { abortError } from "./async-signal.mjs";
import { upstreamBodyLimitPreference } from "./user-settings.mjs";

const DEFAULT_IMG_CONCURRENCY = 2;
const IMG_MAX_CONCURRENCY = 12;
const DEFAULT_IMG_MAX_INPUT_PIXELS = 40 * 1000 * 1000;
const DEFAULT_IMG_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const IMG_MAX_DIM = positiveInt(process.env.CCDX_IMG_MAX_DIM, 2048);
const IMG_QUALITY = positiveInt(process.env.CCDX_IMG_QUALITY, 82, 100);
const IMG_MIN_BYTES = nonNegativeInt(process.env.CCDX_IMG_MIN_BYTES, 100000);
const IMG_MAX_INPUT_PIXELS = positiveInt(process.env.CCDX_IMG_MAX_INPUT_PIXELS, DEFAULT_IMG_MAX_INPUT_PIXELS);
const IMG_CACHE_MAX_BYTES = nonNegativeInt(process.env.CCDX_IMG_CACHE_MAX_BYTES, DEFAULT_IMG_CACHE_MAX_BYTES);
const IMG_OPT_DISABLED = process.env.CCDX_DISABLE_IMG_OPT === "1";
const IMG_CONCURRENCY = parseImageConcurrency(process.env.CCDX_IMG_CONCURRENCY);
const OVERSIZE_IMAGE_PROFILES = [
  { maxDim: Math.min(IMG_MAX_DIM, 1600), quality: Math.min(IMG_QUALITY, 75) },
  { maxDim: Math.min(IMG_MAX_DIM, 1280), quality: Math.min(IMG_QUALITY, 65) },
];
const IMAGE_ENCODER_CONFIG = "webp:v1:effort=4:autorotate=1:fit=inside:without_enlargement=1";
const imageResultCache = createBoundedResultCache({ maxBytes: IMG_CACHE_MAX_BYTES });
let sharpImport = null;
let sharpImporter = () => import("sharp");

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

function nonNegativeInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolveMaxUpstreamBodyBytes({ env, home, useSavedLimit = false } = {}) {
  return upstreamBodyLimitPreference({ env, home, useSavedLimit }).bytes;
}

export function imageOptimizationConfig({ env, home } = {}) {
  return {
    disabled: IMG_OPT_DISABLED,
    maxDim: IMG_MAX_DIM,
    quality: IMG_QUALITY,
    concurrency: IMG_CONCURRENCY,
    maxUpstreamBodyBytes: resolveMaxUpstreamBodyBytes({ env, home, useSavedLimit: true }),
    oversizeProfiles: OVERSIZE_IMAGE_PROFILES,
  };
}

export function imageConstraintsForModel(modelId, { maxDim = IMG_MAX_DIM } = {}) {
  const model = String(modelId || "").trim().toLowerCase();
  const maxLongEdge = Math.min(positiveInt(maxDim, IMG_MAX_DIM), IMG_MAX_DIM, 2048);
  const fullSizeGpt4 = /^(?:gpt-4o|gpt-4\.1)(?:$|-)/.test(model)
    && !/(?:^|-)(?:mini|nano)(?:$|-)/.test(model);
  const gpt5Mini = /^gpt-5-mini(?:$|-)/.test(model);

  if (fullSizeGpt4 || gpt5Mini) {
    return { maxLongEdge, maxShortEdge: Math.min(maxLongEdge, 768) };
  }
  if (/^gpt-5\.(?:4|5|6)(?:$|-)/.test(model)) {
    return { maxLongEdge, maxArea: 2_560_000 };
  }
  return { maxLongEdge };
}

export function fitImageDimensions(width, height, constraints = {}) {
  const sourceWidth = Number(width);
  const sourceHeight = Number(height);
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) return null;

  const longEdge = Math.max(sourceWidth, sourceHeight);
  const shortEdge = Math.min(sourceWidth, sourceHeight);
  let scale = 1;
  if (constraints.maxLongEdge > 0) scale = Math.min(scale, constraints.maxLongEdge / longEdge);
  if (constraints.maxShortEdge > 0) scale = Math.min(scale, constraints.maxShortEdge / shortEdge);
  if (constraints.maxArea > 0) scale = Math.min(scale, Math.sqrt(constraints.maxArea / (sourceWidth * sourceHeight)));
  return {
    width: Math.max(1, Math.floor(sourceWidth * scale)),
    height: Math.max(1, Math.floor(sourceHeight * scale)),
  };
}

export function parseImageConcurrency(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, IMG_MAX_CONCURRENCY) : DEFAULT_IMG_CONCURRENCY;
}

export function createTaskLimiter(concurrency) {
  const limit = parseImageConcurrency(concurrency);
  const queue = [];
  let active = 0;

  const drain = () => {
    while (active < limit && queue.length) {
      const entry = queue.shift();
      if (entry.cancelled) continue;
      entry.cleanup();
      if (entry.signal?.aborted) {
        entry.reject(abortError(entry.signal));
        continue;
      }
      active += 1;
      entry.resolve();
    }
  };

  const runLimited = async function runLimited(task, { signal } = {}) {
    if (signal?.aborted) throw abortError(signal);
    await new Promise((resolve, reject) => {
      const entry = {
        cancelled: false,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
        reject,
        resolve,
        signal,
      };
      const onAbort = () => {
        entry.cancelled = true;
        entry.cleanup();
        reject(abortError(signal));
        drain();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(entry);
      if (signal?.aborted) onAbort();
      else drain();
    });

    try {
      if (signal?.aborted) throw abortError(signal);
      return await task();
    } finally {
      active -= 1;
      drain();
    }
  };
  runLimited.stats = () => ({
    active,
    queued: queue.reduce((count, entry) => count + (entry.cancelled ? 0 : 1), 0),
    limit,
  });
  return runLimited;
}

const runGlobalImageTask = createTaskLimiter(IMG_CONCURRENCY);

export function imageOptimizationStats() {
  const cache = imageResultCache.stats();
  return {
    ...runGlobalImageTask.stats(),
    disabled: IMG_OPT_DISABLED,
    cache_entries: cache.entries,
    cache_bytes: cache.bytes,
    cache_max_bytes: cache.max_bytes,
    cache_hits: cache.hits,
    cache_misses: cache.misses,
    cache_evictions: cache.evictions,
    cache_inflight: cache.inflight,
    sharp_loaded: sharpImport !== null,
  };
}

export function clearImageOptimizationCache() {
  const stats = imageOptimizationStats();
  if (stats.active > 0 || stats.queued > 0 || stats.cache_inflight > 0) {
    const error = new Error("Image optimization is active; retry cache cleanup after current requests finish");
    error.code = "ccdx_cache_busy";
    throw error;
  }
  const removed = { entries: stats.cache_entries, bytes: stats.cache_bytes };
  imageResultCache.clear();
  return removed;
}

export function resetImageOptimizationCacheForTests({ sharpImporter: nextImporter } = {}) {
  imageResultCache.clear();
  sharpImport = null;
  sharpImporter = typeof nextImporter === "function" ? nextImporter : () => import("sharp");
}

function configureSharp(sharpFn) {
  if (typeof sharpFn?.cache === "function") sharpFn.cache(false);
  if (typeof sharpFn?.concurrency === "function") sharpFn.concurrency(Math.min(IMG_CONCURRENCY, DEFAULT_IMG_CONCURRENCY));
  return sharpFn;
}

async function sharp() {
  const pending = (sharpImport ||= Promise.resolve().then(() => sharpImporter()).then((mod) => configureSharp(mod?.default || mod)));
  try {
    return await pending;
  } catch (error) {
    if (sharpImport === pending) sharpImport = null;
    throw error;
  }
}

function imageDigest(value, encoding) {
  return createHash("sha256").update(value, encoding).digest("base64url");
}

function imageOptimizationKey(digest, mime, constraints, quality, force = false) {
  return [
    digest,
    mime,
    constraints.maxLongEdge || "",
    constraints.maxShortEdge || "",
    constraints.maxArea || "",
    quality,
    IMAGE_ENCODER_CONFIG,
    force ? "force" : "",
  ].join(":");
}

function hasUnicodeLineSeparator(dataUrl, startIndex) {
  return dataUrl.indexOf("\u2028", startIndex) >= 0
    || dataUrl.indexOf("\u2029", startIndex) >= 0;
}

function isAdmittedOptimizerDataUrl(dataUrl, parsed) {
  return Boolean(parsed)
    && typeof dataUrl === "string"
    && dataUrl.startsWith("data:")
    && dataUrl.length > parsed.headerLength
    && !hasUnicodeLineSeparator(dataUrl, parsed.headerLength);
}

async function optimizeParsedImageDataUrl(dataUrl, parsed, {
  maxDim = IMG_MAX_DIM,
  quality = IMG_QUALITY,
  model,
  force = false,
  signal,
} = {}) {
  if (IMG_OPT_DISABLED || !isAdmittedOptimizerDataUrl(dataUrl, parsed)) return dataUrl;
  const mime = parsed.canonicalMime;
  if (mime.includes("gif")) return dataUrl;
  if (signal?.aborted) throw abortError(signal);
  const encoded = dataUrl.slice(parsed.headerLength);
  const constraints = imageConstraintsForModel(model, { maxDim });
  const outputQuality = positiveInt(quality, IMG_QUALITY, 100);
  // Hash decoded source bytes without retaining a decoded Buffer. Cache hits
  // therefore bypass both Sharp and the global image work queue.
  const digest = imageDigest(encoded, "base64");
  const optimizationKey = imageOptimizationKey(digest, mime, constraints, outputQuality, force);

  try {
    return await imageResultCache.getOrCreate(optimizationKey, (sharedSignal) => (
      runGlobalImageTask(async () => {
        const raw = Buffer.from(encoded, "base64");
        const resize = await sharp();
        const image = resize(raw, { failOn: "none", limitInputPixels: IMG_MAX_INPUT_PIXELS });
        const metadata = await image.metadata();
        if (sharedSignal.aborted) throw abortError(sharedSignal);
        const orientation = Number(metadata.orientation);
        const rotated = orientation >= 5 && orientation <= 8;
        const sourceWidth = rotated ? metadata.height : metadata.width;
        const sourceHeight = rotated ? metadata.width : metadata.height;
        const target = fitImageDimensions(sourceWidth, sourceHeight, constraints);
        const resizeRequired = target
          && (target.width < sourceWidth || target.height < sourceHeight);
        if (!force && raw.length < IMG_MIN_BYTES && !resizeRequired) return dataUrl;
        const resizeOptions = target
          ? { ...target, fit: "inside", withoutEnlargement: true }
          : {
              width: constraints.maxLongEdge,
              height: constraints.maxLongEdge,
              fit: "inside",
              withoutEnlargement: true,
            };
        const out = await image
          .rotate()
          .resize(resizeOptions)
          .webp({ quality: outputQuality, effort: 4 })
          .toBuffer();
        if (sharedSignal.aborted) throw abortError(sharedSignal);
        if (out.length >= raw.length) return dataUrl;
        const outputBase64 = out.toString("base64");
        const outputDataUrl = `data:image/webp;base64,${outputBase64}`;
        const outputKey = imageOptimizationKey(
          imageDigest(outputBase64, "base64"),
          "image/webp",
          constraints,
          outputQuality,
        );
        // Preserve idempotence when optimized history is submitted again.
        imageResultCache.set(outputKey, outputDataUrl);
        const ratio = ((out.length / raw.length) * 100).toFixed(1);
        console.log(status("info", `image ${(raw.length / 1024).toFixed(0)}KB ${mime} -> ${(out.length / 1024).toFixed(0)}KB webp (${ratio}%)`));
        return outputDataUrl;
      }, { signal: sharedSignal })
    ), { signal });
  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") throw e;
    const inputBytes = Buffer.byteLength(encoded, "base64");
    if (inputBytes >= IMG_MIN_BYTES) {
      console.warn(status("warn", `image optimize failed (${mime}, ${inputBytes}b): ${e.message}`));
    }
    return dataUrl;
  }
}

export async function optimizeImageDataUrl(dataUrl, options = {}) {
  if (IMG_OPT_DISABLED) return dataUrl;
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return dataUrl;
  const parsed = parseInlineImageDataHeader(dataUrl);
  if (!isAdmittedOptimizerDataUrl(dataUrl, parsed)) return dataUrl;
  return optimizeParsedImageDataUrl(dataUrl, parsed, options);
}

export async function runWithConcurrency(taskFns, concurrency) {
  if (!Array.isArray(taskFns) || taskFns.length === 0) return;
  const limit = Math.min(parseImageConcurrency(concurrency), taskFns.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < taskFns.length) {
      const task = taskFns[next++];
      await task();
    }
  }));
}

function visitImageParts(parts, references, commit = null, assertActive) {
  if (!Array.isArray(parts)) return;
  for (let index = 0; index < parts.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    const part = parts[index];
    const image = readResponsesImagePart(part);
    if (!image) continue;
    const dataUrl = image.dataUrl;
    const header = parseInlineImageDataHeader(dataUrl);
    if (!header) continue;
    const identity = header.rawMime === header.canonicalMime
      ? dataUrl
      : `data:${header.canonicalMime};base64,${dataUrl.slice(header.headerLength)}`;
    references.push({
      commit,
      initialDataUrl: dataUrl,
      initialHeader: header,
      initialIdentity: identity,
      get: () => image.dataUrl,
      set: (value) => image.setDataUrl(value),
    });
  }
}

function collectImageReferences(reqBody, assertActive) {
  const references = [];
  const dirtyCommits = new Set();
  if (!Array.isArray(reqBody?.input)) {
    return { references, markDirty() {}, commitDirty() {} };
  }

  for (let index = 0; index < reqBody.input.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    const item = reqBody.input[index];
    if (!item) continue;
    visitImageParts([item], references, null, assertActive);
    if (item.type === "message" && Array.isArray(item.content)) {
      visitImageParts(item.content, references, null, assertActive);
    }
    const toolOutput = readResponsesToolOutputParts(item);
    if (toolOutput) {
      visitImageParts(toolOutput.parts, references, toolOutput.commit, assertActive);
    }
  }

  return {
    references,
    markDirty(changedReferences) {
      for (const reference of changedReferences) {
        if (reference.commit) dirtyCommits.add(reference.commit);
      }
    },
    commitDirty() {
      for (const apply of dirtyCommits) apply();
      dirtyCommits.clear();
    },
  };
}

async function optimizeImageReferences(collection, {
  assertActive,
  concurrency,
  model,
  optimizeImage,
  quality,
  signal,
}) {
  const optimizedByDataUrl = new Map();
  const useDefaultOptimizer = optimizeImage === optimizeImageDataUrl;
  const optimizeOnce = (reference) => {
    const dataUrl = reference.get();
    const matchesInitial = dataUrl === reference.initialDataUrl;
    const identity = matchesInitial
      ? reference.initialIdentity
      : (canonicalInlineImageIdentity(dataUrl) || dataUrl);
    if (!optimizedByDataUrl.has(identity)) {
      const options = quality !== undefined ? { model, signal, quality } : { model, signal };
      optimizedByDataUrl.set(identity, Promise.resolve().then(() => (
        useDefaultOptimizer && matchesInitial
          ? optimizeParsedImageDataUrl(dataUrl, reference.initialHeader, options)
          : optimizeImage(dataUrl, options)
      )));
    }
    return optimizedByDataUrl.get(identity);
  };
  const tasks = collection.references.map((reference) => async () => {
    assertActive?.();
    if (reference.set(await optimizeOnce(reference))) collection.markDirty([reference]);
    assertActive?.();
  });
  if (tasks.length) await runWithConcurrency(tasks, concurrency);
  collection.commitDirty();
}

function imageInputBytes(dataUrl, headerLength = 0) {
  if (typeof dataUrl !== "string") return 0;
  if (headerLength > 0) {
    if (dataUrl.length <= headerLength || hasUnicodeLineSeparator(dataUrl, headerLength)) return 0;
    return Buffer.byteLength(dataUrl.slice(headerLength), "base64");
  }
  const parsed = parseInlineImageDataHeader(dataUrl);
  if (!parsed || hasUnicodeLineSeparator(dataUrl, parsed.headerLength)) return 0;
  return Buffer.byteLength(dataUrl.slice(parsed.headerLength), "base64");
}

// Preserve pre-mutation original data URLs before base optimization rewrites
// reqBody so oversize fallback profiles recompress originals rather than
// re-encoding already lossy outputs. Base64 byte sizing is deferred until the
// payload actually exceeds targetBytes.
function uniqueOriginalImages(references, assertActive) {
  const unique = new Map();
  for (let index = 0; index < references.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    const reference = references[index];
    const identity = reference.initialIdentity;
    if (!identity) continue;
    let image = unique.get(identity);
    if (!image) {
      image = {
        dataUrl: reference.initialDataUrl,
        header: reference.initialHeader,
        inputBytes: undefined,
        references: [],
      };
      unique.set(identity, image);
    }
    image.references.push(reference);
  }
  return [...unique.values()];
}

function materializeOriginalImageSizes(images, assertActive) {
  const sized = [];
  for (let index = 0; index < images.length; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    const image = images[index];
    const inputBytes = imageInputBytes(image.dataUrl, image.header.headerLength);
    if (inputBytes <= 0) continue;
    image.inputBytes = inputBytes;
    sized.push(image);
  }
  return sized;
}

function currentImageWireBytes(image) {
  return image.references.reduce(
    (total, reference) => total + Buffer.byteLength(reference.get()),
    0,
  );
}

function orderImagesByCurrentWireBytes(images) {
  return [...images].sort((left, right) => (
    currentImageWireBytes(right) - currentImageWireBytes(left)
      || right.inputBytes - left.inputBytes
  ));
}

function applyImageCandidate(collection, image, candidate, bodyBytes) {
  if (!parseInlineImageDataHeader(candidate)) {
    return { bodyBytes, changed: false };
  }
  const previous = image.references.map((reference) => reference.get());
  if (previous.every((value) => value === candidate)) return { bodyBytes, changed: false };
  // Base64 data URLs need no JSON escaping, so their byte delta also applies to the serialized body.
  const candidateBytes = Buffer.byteLength(candidate);
  const byteDelta = previous.reduce(
    (delta, value) => delta + candidateBytes - Buffer.byteLength(value),
    0,
  );
  if (byteDelta >= 0) return { bodyBytes, changed: false };
  const changedReferences = [];
  for (const reference of image.references) {
    if (reference.set(candidate)) changedReferences.push(reference);
  }
  collection.markDirty(changedReferences);
  return { bodyBytes: bodyBytes + byteDelta, changed: true };
}

function normalizeCurrentInputStart(value, reqBody) {
  const parsed = Number.parseInt(value, 10);
  const itemCount = Array.isArray(reqBody?.input) ? reqBody.input.length : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, itemCount) : 0;
}

export async function optimizeImagesInBody(reqBody, {
  concurrency = IMG_CONCURRENCY,
  optimizeImage = optimizeImageDataUrl,
  signal,
} = {}) {
  if (IMG_OPT_DISABLED || !Array.isArray(reqBody.input)) return reqBody;
  const collection = collectImageReferences(reqBody);
  await optimizeImageReferences(collection, {
    concurrency,
    model: reqBody.model,
    optimizeImage,
    signal,
  });
  return reqBody;
}

function serializePayload(reqBody, assertActive) {
  return measureRequestStage("serialization", () => {
    assertActive?.();
    const bodyText = JSON.stringify(reqBody);
    assertActive?.();
    return { bodyText, bodyBytes: Buffer.byteLength(bodyText) };
  });
}

export async function prepareResponsesPayload(reqBody, {
  assertActive,
  currentInputStart = 0,
  env,
  home,
  maxBytes,
  useSavedLimit = false,
  optimizeImage = optimizeImageDataUrl,
  profiles = OVERSIZE_IMAGE_PROFILES,
  skipInitialOptimization = false,
  skipBaseOptimization = false,
  signal,
} = {}) {
  assertActive?.();
  const shouldOptimizeImages = !IMG_OPT_DISABLED && !skipInitialOptimization;
  const collection = shouldOptimizeImages ? collectImageReferences(reqBody, assertActive) : null;
  const originalImages = collection ? uniqueOriginalImages(collection.references, assertActive) : [];
  const useDefaultOptimizer = optimizeImage === optimizeImageDataUrl;
  if (collection && !skipBaseOptimization) {
    await measureRequestStageAsync("images", () => optimizeImageReferences(collection, {
      assertActive,
      concurrency: IMG_CONCURRENCY,
      model: reqBody.model,
      optimizeImage,
      quality: IMG_QUALITY,
      signal,
    }));
  }
  let { bodyText, bodyBytes } = serializePayload(reqBody, assertActive);
  const summary = summarizeReqBody(reqBody);
  const explicitMaxBytes = positiveInt(maxBytes, 0);
  const targetBytes = explicitMaxBytes > 0
    ? explicitMaxBytes
    : resolveMaxUpstreamBodyBytes({ env, home, useSavedLimit });
  let adapted = false;
  let stage = skipInitialOptimization ? "preoptimized" : `q${IMG_QUALITY}`;

  if (collection && originalImages.length > 0 && bodyBytes > targetBytes) {
    const oversizeImages = materializeOriginalImageSizes(originalImages, assertActive);
    const batchSize = Math.max(1, IMG_CONCURRENCY);
    for (const profile of oversizeImages.length > 0 && Array.isArray(profiles) ? profiles : []) {
      assertActive?.();
      const beforeBytes = bodyBytes;
      let processed = 0;
      let bodyTextDirty = false;
      stage = `q${positiveInt(profile.quality, IMG_QUALITY, 100)}`;
      const orderedImages = orderImagesByCurrentWireBytes(oversizeImages);
      for (let index = 0; index < orderedImages.length && bodyBytes > targetBytes; index += batchSize) {
        assertActive?.();
        const batch = orderedImages.slice(index, index + batchSize);
        const candidates = await measureRequestStageAsync("images", () => Promise.all(batch.map((image) => (
          useDefaultOptimizer
            ? optimizeParsedImageDataUrl(image.dataUrl, image.header, {
                ...profile,
                force: true,
                model: reqBody.model,
                signal,
              })
            : optimizeImage(image.dataUrl, {
                ...profile,
                force: true,
                model: reqBody.model,
                signal,
              })
        ))));
        assertActive?.();
        for (let offset = 0; offset < batch.length && bodyBytes > targetBytes; offset += 1) {
          processed += 1;
          const applied = applyImageCandidate(collection, batch[offset], candidates[offset], bodyBytes);
          bodyBytes = applied.bodyBytes;
          adapted ||= applied.changed;
          bodyTextDirty ||= applied.changed;
          if (bodyBytes <= targetBytes) {
            collection.commitDirty();
            ({ bodyText, bodyBytes } = serializePayload(reqBody, assertActive));
            bodyTextDirty = false;
          }
        }
      }
      collection.commitDirty();
      if (bodyTextDirty) ({ bodyText, bodyBytes } = serializePayload(reqBody, assertActive));
      console.warn(status("warn", `responses payload ${beforeBytes}b exceeds ${targetBytes}b; image profile max_dim=${profile.maxDim} quality=${profile.quality} processed=${processed}/${oversizeImages.length} -> ${bodyBytes}b`));
      if (bodyBytes <= targetBytes) break;
    }
  }

  assertActive?.();
  return {
    bodyText,
    bodyBytes,
    summary,
    adapted,
    stage,
    targetBytes,
    overBudget: bodyBytes > targetBytes,
    currentInputStart: normalizeCurrentInputStart(currentInputStart, reqBody),
  };
}

export function summarizeReqBody(reqBody) {
  try {
    const input = reqBody.input;
    if (!Array.isArray(input)) return { items: 0, images: 0 };
    let images = 0;
    const countImages = (parts) => {
      if (!Array.isArray(parts)) return;
      for (const part of parts) {
        if (["input_image", "image", "image_url"].includes(part?.type)) images += 1;
      }
    };

    for (const item of input) {
      if (["input_image", "image", "image_url"].includes(item?.type)) countImages([item]);
      if (item?.type === "message" || item?.type === "agent_message") countImages(item.content);
      const toolOutput = readResponsesToolOutputParts(item);
      if (toolOutput) countImages(toolOutput.parts);
    }

    return { items: input.length, images };
  } catch {
    return { items: -1, images: -1 };
  }
}
