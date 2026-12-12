import {
  imageOptimizationConfig,
  optimizeImageDataUrl,
  runWithConcurrency,
} from "./image-optimization.mjs";
import {
  canonicalInlineImageIdentity,
  collectDuplicateImageRefIndexes,
} from "./responses-content.mjs";
import { status } from "./status.mjs";
import { measureRequestStage, measureRequestStageAsync } from "./stream-performance.mjs";

const MAX_UPSTREAM_IMAGES = 50;
const BUDGET_IMAGE_OMISSION_TEXT = "[CCDX: earlier image omitted to fit the upstream request byte budget.]";
const TOOL_OUTPUT_OMISSION_PREFIX = "[CCDX: earlier tool output omitted";

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

function serializePayload(value, assertActive) {
  return measureRequestStage("serialization", () => {
    assertActive?.();
    const bodyText = JSON.stringify(value);
    assertActive?.();
    return { bodyText, bodyBytes: Buffer.byteLength(bodyText) };
  });
}

function imagePartAccessor(part) {
  if (!part || typeof part !== "object" || part.type !== "image_url") return null;
  if (typeof part.image_url === "string") {
    return {
      get: () => part.image_url,
      set: value => {
        if (typeof value !== "string" || part.image_url === value) return false;
        part.image_url = value;
        return true;
      },
      detail: part.detail || "",
    };
  }
  if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string") {
    return {
      get: () => part.image_url.url,
      set: value => {
        if (typeof value !== "string" || part.image_url.url === value) return false;
        part.image_url.url = value;
        return true;
      },
      detail: part.detail ?? part.image_url.detail ?? "",
    };
  }
  return null;
}

function imageInputBytes(dataUrl) {
  if (typeof dataUrl !== "string") return 0;
  const match = /^data:image\/[a-z0-9+.-]+;base64,(.+)$/i.exec(dataUrl);
  return match ? Buffer.byteLength(match[1], "base64") : 0;
}

function chatHasImageParts(messages, assertActive) {
  if (!Array.isArray(messages)) return false;
  for (let i = 0; i < messages.length; i += 1) {
    if ((i & 63) === 0) assertActive?.();
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j += 1) {
      if ((j & 63) === 0) assertActive?.();
      if (imagePartAccessor(content[j])) return true;
    }
  }
  return false;
}

function cloneMessageForEdit(message) {
  if (!message || typeof message !== "object") return message;
  if (!Array.isArray(message.content)) return { ...message };
  return {
    ...message,
    content: message.content.map(part => {
      if (!part || typeof part !== "object") return part;
      if (part.type === "image_url" && part.image_url && typeof part.image_url === "object") {
        return { ...part, image_url: { ...part.image_url } };
      }
      return { ...part };
    }),
  };
}

function cloneChatForEdit(chat) {
  return {
    ...chat,
    messages: Array.isArray(chat?.messages) ? chat.messages.map(cloneMessageForEdit) : [],
  };
}

export function findAntigravityCurrentTurnStart(messages) {
  if (!Array.isArray(messages)) return 0;
  let index = messages.findLastIndex(message => message?.role === "user");
  if (index < 0) return 0;
  // The user prompt and all subsequent tool calls/results form one active turn.
  while (index > 0 && messages[index - 1]?.role === "user") index -= 1;
  return index;
}

function collectChatImages(messages, currentTurnStart, assertActive) {
  const records = [];
  const refs = [];
  if (!Array.isArray(messages)) return { records, refs };
  const boundary = Math.min(Math.max(0, currentTurnStart), messages.length);
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    if ((messageIndex & 63) === 0) assertActive?.();
    const message = messages[messageIndex];
    if (!Array.isArray(message?.content)) continue;
    const record = { message, parts: message.content, messageIndex };
    const before = refs.length;
    const historical = messageIndex < boundary;
    for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
      if ((partIndex & 63) === 0) assertActive?.();
      const accessor = imagePartAccessor(message.content[partIndex]);
      if (!accessor) continue;
      const url = accessor.get();
      const inlineIdentity = canonicalInlineImageIdentity(url);
      refs.push({
        record,
        messageIndex,
        partIndex,
        historical,
        inline: Boolean(inlineIdentity),
        accessor,
        identity: inlineIdentity
          ? { kind: "inline:data", value: inlineIdentity }
          : { kind: `url:${accessor.detail}`, value: url },
      });
    }
    if (refs.length > before) records.push(record);
  }
  return { records, refs };
}

function applyChatImageDrops(records, refs, selected, markerText, assertActive) {
  const byRecord = new Map();
  let count = 0;
  for (const index of selected) {
    if ((count & 63) === 0) assertActive?.();
    count += 1;
    const ref = refs[index];
    let indexes = byRecord.get(ref.record);
    if (!indexes) {
      indexes = new Set();
      byRecord.set(ref.record, indexes);
    }
    indexes.add(ref.partIndex);
  }
  for (let i = 0; i < records.length; i += 1) {
    if ((i & 63) === 0) assertActive?.();
    const record = records[i];
    const indexes = byRecord.get(record);
    if (!indexes) continue;
    const kept = record.parts.filter((_, partIndex) => !indexes.has(partIndex));
    if (!kept.length) kept.push({ type: "text", text: markerText });
    record.parts.splice(0, record.parts.length, ...kept);
  }
}

function enforceChatImageLimit(messages, currentTurnStart, maxImages, assertActive) {
  const limit = positiveInt(maxImages, MAX_UPSTREAM_IMAGES);
  const { records, refs } = collectChatImages(messages, currentTurnStart, assertActive);
  if (refs.length <= limit) {
    return { total: refs.length, kept: refs.length, omitted: 0, duplicates: 0 };
  }
  const dropped = new Set();
  const duplicateCandidates = collectDuplicateImageRefIndexes(refs, {
    assertActive,
    includeRef: ref => ref.historical,
  });
  let kept = refs.length;
  let duplicates = 0;
  for (const index of duplicateCandidates) {
    if ((kept & 63) === 0) assertActive?.();
    if (kept <= limit) break;
    dropped.add(index);
    kept -= 1;
    duplicates += 1;
  }
  for (let index = 0; index < refs.length && kept > limit; index += 1) {
    if ((index & 63) === 0) assertActive?.();
    if (!refs[index].historical || dropped.has(index)) continue;
    dropped.add(index);
    kept -= 1;
  }
  if (kept > limit) {
    const message = `The current Antigravity turn exceeds the upstream limit of ${limit} images. Remove attachments and try again.`;
    const code = "ccdx_antigravity_image_count_limit";
    throw Object.assign(new Error(message), {
      statusCode: 413,
      code,
      noRetry: true,
      jsonBody: { error: { message, type: "invalid_request_error", code, actual_images: kept, limit_images: limit } },
    });
  }
  applyChatImageDrops(
    records,
    refs,
    dropped,
    `[Earlier image omitted to stay within the upstream ${limit}-image request limit.]`,
    assertActive,
  );
  return { total: refs.length, kept, omitted: dropped.size, duplicates };
}

function uniqueInlineImages(refs, assertActive) {
  const unique = new Map();
  for (let i = 0; i < refs.length; i += 1) {
    if ((i & 63) === 0) assertActive?.();
    const ref = refs[i];
    if (!ref.inline) continue;
    const dataUrl = ref.accessor.get();
    const identity = canonicalInlineImageIdentity(dataUrl);
    if (!identity) continue;
    const inputBytes = imageInputBytes(dataUrl);
    if (inputBytes <= 0) continue;
    let image = unique.get(identity);
    if (!image) {
      image = { dataUrl, inputBytes, refs: [] };
      unique.set(identity, image);
    }
    image.refs.push(ref);
  }
  return [...unique.values()];
}

function currentImageWireBytes(image) {
  return image.refs.reduce((total, ref) => total + Buffer.byteLength(ref.accessor.get()), 0);
}

function orderImagesByCurrentWireBytes(images) {
  return [...images].sort((left, right) => (
    currentImageWireBytes(right) - currentImageWireBytes(left) || right.inputBytes - left.inputBytes
  ));
}

function applyImageCandidate(image, candidate, bodyBytes) {
  if (!canonicalInlineImageIdentity(candidate)) return { bodyBytes, changed: false };
  const previous = image.refs.map(ref => ref.accessor.get());
  if (previous.every(value => value === candidate)) return { bodyBytes, changed: false };
  const candidateBytes = Buffer.byteLength(candidate);
  const byteDelta = previous.reduce((delta, value) => delta + candidateBytes - Buffer.byteLength(value), 0);
  if (byteDelta >= 0) return { bodyBytes, changed: false };
  for (const ref of image.refs) ref.accessor.set(candidate);
  return { bodyBytes: bodyBytes + byteDelta, changed: true };
}

function selectHistoricalImageDrops(refs, bodyBytes, targetBytes, assertActive) {
  const duplicates = collectDuplicateImageRefIndexes(refs, {
    assertActive,
    includeRef: ref => ref.historical,
  });
  const duplicateSet = new Set(duplicates);
  const remaining = refs.map((_, index) => index)
    .filter(index => refs[index].historical && !duplicateSet.has(index));
  const candidates = [...duplicates, ...remaining];
  const selected = new Set();
  const byRecord = new Map();
  let projectedBytes = bodyBytes;
  const markerBytes = Buffer.byteLength(JSON.stringify({ type: "text", text: BUDGET_IMAGE_OMISSION_TEXT }));

  for (let i = 0; i < candidates.length && projectedBytes > targetBytes; i += 1) {
    if ((i & 63) === 0) assertActive?.();
    const index = candidates[i];
    const ref = refs[index];
    let state = byRecord.get(ref.record);
    if (!state) {
      const elementBytes = ref.record.parts.map(part => Buffer.byteLength(JSON.stringify(part)));
      const remainingElementBytes = elementBytes.reduce((sum, bytes) => sum + bytes, 0);
      const remainingCount = ref.record.parts.length;
      state = {
        elementBytes,
        remainingCount,
        remainingElementBytes,
        currentBytes: 2 + remainingElementBytes + Math.max(0, remainingCount - 1),
      };
      byRecord.set(ref.record, state);
    }
    const nextCount = state.remainingCount - 1;
    const nextElementBytes = state.remainingElementBytes - state.elementBytes[ref.partIndex];
    const afterBytes = nextCount === 0
      ? 2 + markerBytes
      : 2 + nextElementBytes + Math.max(0, nextCount - 1);
    const savings = state.currentBytes - afterBytes;
    if (savings <= 0) continue;
    state.currentBytes = afterBytes;
    state.remainingCount = nextCount;
    state.remainingElementBytes = nextElementBytes;
    selected.add(index);
    projectedBytes -= savings;
  }
  return selected;
}

function omitHistoricalToolOutputs(messages, currentTurnStart, bodyBytes, targetBytes, assertActive) {
  let omitted = 0;
  let projectedBytes = bodyBytes;
  const historicalCount = Math.min(Math.max(0, currentTurnStart), messages.length);
  for (let i = 0; i < historicalCount && projectedBytes > targetBytes; i += 1) {
    if ((i & 63) === 0) assertActive?.();
    const message = messages[i];
    if (message?.role !== "tool" || typeof message.content !== "string") continue;
    if (message.content.startsWith(TOOL_OUTPUT_OMISSION_PREFIX)) continue;
    const originalBytes = Buffer.byteLength(JSON.stringify(message.content));
    const marker = `${TOOL_OUTPUT_OMISSION_PREFIX} to fit the upstream request byte budget; original_bytes=${originalBytes}.]`;
    const markerBytes = Buffer.byteLength(JSON.stringify(marker));
    if (markerBytes >= originalBytes) continue;
    message.content = marker;
    projectedBytes -= originalBytes - markerBytes;
    omitted += 1;
  }
  return omitted;
}

function trimChatHistoryToByteBudget(workingChat, {
  assertActive,
  currentTurnStart,
  targetBytes,
  initialBodyText,
  initialBodyBytes,
}) {
  assertActive?.();
  let bodyText = initialBodyText ?? serializePayload(workingChat, assertActive).bodyText;
  let bodyBytes = initialBodyBytes ?? Buffer.byteLength(bodyText);
  const limit = Number.isFinite(targetBytes) && targetBytes >= 0 ? Math.floor(targetBytes) : bodyBytes;
  const messages = Array.isArray(workingChat?.messages) ? workingChat.messages : [];
  let imagesOmitted = 0;
  let toolOutputsOmitted = 0;

  while (bodyBytes > limit) {
    assertActive?.();
    const { records, refs } = collectChatImages(messages, currentTurnStart, assertActive);
    if (!refs.length) break;
    const selected = selectHistoricalImageDrops(refs, bodyBytes, limit, assertActive);
    if (!selected.size) break;
    applyChatImageDrops(records, refs, selected, BUDGET_IMAGE_OMISSION_TEXT, assertActive);
    imagesOmitted += selected.size;
    ({ bodyText, bodyBytes } = serializePayload(workingChat, assertActive));
  }

  while (bodyBytes > limit) {
    assertActive?.();
    const omitted = omitHistoricalToolOutputs(messages, currentTurnStart, bodyBytes, limit, assertActive);
    if (omitted === 0) break;
    toolOutputsOmitted += omitted;
    ({ bodyText, bodyBytes } = serializePayload(workingChat, assertActive));
  }

  return {
    bodyText,
    bodyBytes,
    overBudget: bodyBytes > limit,
    imagesOmitted,
    toolOutputsOmitted,
    adapted: imagesOmitted > 0 || toolOutputsOmitted > 0,
  };
}

function requestBodyTooLargeError(actualBytes, limitBytes, stage) {
  const message = `Antigravity request body is ${actualBytes} bytes after ${stage}; configured upstream limit is ${limitBytes} bytes`;
  const error = new Error(message);
  error.statusCode = 413;
  error.code = "ccdx_request_body_too_large";
  error.noRetry = true;
  error.jsonBody = {
    error: {
      message,
      type: "invalid_request_error",
      code: error.code,
      actual_bytes: actualBytes,
      limit_bytes: limitBytes,
      stage,
    },
  };
  return error;
}

export function computeAntigravityReasoningOverhead(chat, attachFn) {
  if (!attachFn || !Array.isArray(chat?.messages)) return 0;
  const attached = attachFn(chat);
  if (!attached || attached === chat || attached.messages === chat.messages || !Array.isArray(attached.messages)) return 0;
  let delta = 0;
  for (let i = 0; i < attached.messages.length; i += 1) {
    const before = chat.messages[i];
    const after = attached.messages[i];
    if (after === before) continue;
    if (typeof after?.reasoning_opaque === "string" && !Object.hasOwn(before || {}, "reasoning_opaque")) {
      delta += Buffer.byteLength(`,"reasoning_opaque":${JSON.stringify(after.reasoning_opaque)}`);
    }
    if (typeof after?.tool_call_id === "string" && after.tool_call_id !== before?.tool_call_id) {
      delta += Buffer.byteLength(after.tool_call_id) - Buffer.byteLength(before?.tool_call_id || "");
    }
    if (Array.isArray(after?.tool_calls) && Array.isArray(before?.tool_calls)) {
      for (let j = 0; j < after.tool_calls.length; j += 1) {
        const beforeId = before.tool_calls[j]?.id || "";
        const afterId = after.tool_calls[j]?.id || "";
        if (afterId !== beforeId) delta += Buffer.byteLength(afterId) - Buffer.byteLength(beforeId);
      }
    }
  }
  return Math.max(0, delta);
}

export function enforceAntigravityChatByteBudget(chat, {
  assertActive,
  env,
  home,
  targetBytes,
  initialBodyText,
  initialBodyBytes,
  stage = "chat",
  extraOverheadBytes = 0,
} = {}) {
  assertActive?.();
  const explicitTarget = positiveInt(targetBytes, 0);
  const limit = explicitTarget > 0
    ? explicitTarget
    : imageOptimizationConfig({
      ...(env === undefined ? {} : { env }),
      ...(home === undefined ? {} : { home }),
    }).maxUpstreamBodyBytes;
  const overhead = Number.isFinite(extraOverheadBytes) && extraOverheadBytes > 0 ? Math.floor(extraOverheadBytes) : 0;
  const effectiveLimit = Math.max(0, limit - overhead);
  let bodyText = initialBodyText;
  let bodyBytes = initialBodyBytes;
  if (typeof bodyText !== "string" || !Number.isFinite(bodyBytes)) {
    ({ bodyText, bodyBytes } = serializePayload(chat, assertActive));
  }
  if (bodyBytes + overhead <= limit) {
    return {
      chat,
      bodyText,
      bodyBytes,
      targetBytes: limit,
      overBudget: false,
      adapted: false,
      stage,
      imagesOmitted: 0,
      toolOutputsOmitted: 0,
    };
  }
  const workingChat = cloneChatForEdit(chat);
  const currentTurnStart = findAntigravityCurrentTurnStart(workingChat.messages);
  const trimmed = trimChatHistoryToByteBudget(workingChat, {
    assertActive,
    currentTurnStart,
    targetBytes: effectiveLimit,
    initialBodyText: bodyText,
    initialBodyBytes: bodyBytes,
  });
  const finalStage = trimmed.adapted && !stage.endsWith("+history") ? `${stage}+history` : stage;
  if (trimmed.bodyBytes + overhead > limit) {
    throw requestBodyTooLargeError(trimmed.bodyBytes + overhead, limit, finalStage);
  }
  return {
    chat: trimmed.adapted ? workingChat : chat,
    bodyText: trimmed.bodyText,
    bodyBytes: trimmed.bodyBytes,
    targetBytes: limit,
    overBudget: false,
    adapted: trimmed.adapted,
    stage: finalStage,
    imagesOmitted: trimmed.imagesOmitted,
    toolOutputsOmitted: trimmed.toolOutputsOmitted,
  };
}

export async function prepareAntigravityChatPayload(chat, {
  assertActive,
  env,
  home,
  signal,
  maxBytes,
  maxImages = MAX_UPSTREAM_IMAGES,
  extraOverheadBytes = 0,
  enforceByteBudget = true,
  optimizeImage = optimizeImageDataUrl,
  profiles,
  skipInitialOptimization = false,
  concurrency,
} = {}) {
  assertActive?.();
  const config = imageOptimizationConfig({
    ...(env === undefined ? {} : { env }),
    ...(home === undefined ? {} : { home }),
  });
  const targetBytes = positiveInt(maxBytes, config.maxUpstreamBodyBytes);
  const overhead = Number.isFinite(extraOverheadBytes) && extraOverheadBytes > 0 ? Math.floor(extraOverheadBytes) : 0;
  const effectiveLimit = Math.max(0, targetBytes - overhead);
  const hasImages = chatHasImageParts(chat?.messages, assertActive);

  if (!hasImages) {
    const { bodyText, bodyBytes } = serializePayload(chat, assertActive);
    if (bodyBytes + overhead <= targetBytes || !enforceByteBudget) {
      return {
        chat,
        bodyText,
        bodyBytes,
        adapted: false,
        stage: "chat",
        targetBytes,
        overBudget: bodyBytes + overhead > targetBytes,
        imagesTotal: 0,
        imagesKept: 0,
        imagesOmitted: 0,
        toolOutputsOmitted: 0,
      };
    }
    const enforced = enforceAntigravityChatByteBudget(chat, {
      assertActive,
      targetBytes,
      initialBodyText: bodyText,
      initialBodyBytes: bodyBytes,
      stage: "chat",
      extraOverheadBytes: overhead,
    });
    return {
      ...enforced,
      imagesTotal: 0,
      imagesKept: 0,
    };
  }

  const workingChat = cloneChatForEdit(chat);
  const currentTurnStart = findAntigravityCurrentTurnStart(workingChat.messages);
  let adapted = false;
  let stage = skipInitialOptimization ? "preoptimized" : `q${config.quality}`;

  const imageLimit = enforceChatImageLimit(workingChat.messages, currentTurnStart, maxImages, assertActive);
  let imagesOmitted = imageLimit.omitted;
  if (imageLimit.omitted > 0) adapted = true;

  const shouldOptimizeImages = !config.disabled && !skipInitialOptimization;
  const activeConcurrency = positiveInt(concurrency, config.concurrency);
  const { refs } = collectChatImages(workingChat.messages, currentTurnStart, assertActive);
  const originalImages = shouldOptimizeImages ? uniqueInlineImages(refs, assertActive) : [];

  if (shouldOptimizeImages && refs.some(ref => ref.inline)) {
    const optimizedByIdentity = new Map();
    const optimizeOnce = dataUrl => {
      const identity = canonicalInlineImageIdentity(dataUrl) || dataUrl;
      if (!optimizedByIdentity.has(identity)) {
        optimizedByIdentity.set(identity, Promise.resolve().then(() => optimizeImage(dataUrl, {
          model: workingChat.model,
          quality: config.quality,
          signal,
        })));
      }
      return optimizedByIdentity.get(identity);
    };
    const tasks = refs.filter(ref => ref.inline).map(ref => async () => {
      assertActive?.();
      const updated = await optimizeOnce(ref.accessor.get());
      assertActive?.();
      if (ref.accessor.set(updated)) adapted = true;
    });
    if (tasks.length) {
      await measureRequestStageAsync("images", () => runWithConcurrency(tasks, activeConcurrency));
    }
  }

  let { bodyText, bodyBytes } = serializePayload(workingChat, assertActive);

  if (shouldOptimizeImages && originalImages.length > 0 && bodyBytes > effectiveLimit) {
    const oversizeProfiles = Array.isArray(profiles) ? profiles : config.oversizeProfiles;
    const batchSize = Math.max(1, activeConcurrency);
    for (const profile of oversizeProfiles) {
      assertActive?.();
      const beforeBytes = bodyBytes;
      let processed = 0;
      let dirty = false;
      stage = `q${positiveInt(profile.quality, config.quality, 100)}`;
      const orderedImages = orderImagesByCurrentWireBytes(originalImages);
      for (let index = 0; index < orderedImages.length && bodyBytes > effectiveLimit; index += batchSize) {
        assertActive?.();
        const batch = orderedImages.slice(index, index + batchSize);
        const candidates = await measureRequestStageAsync("images", () => Promise.all(batch.map(image => optimizeImage(image.dataUrl, {
          ...profile,
          force: true,
          model: workingChat.model,
          signal,
        }))));
        assertActive?.();
        for (let offset = 0; offset < batch.length && bodyBytes > effectiveLimit; offset += 1) {
          processed += 1;
          const applied = applyImageCandidate(batch[offset], candidates[offset], bodyBytes);
          bodyBytes = applied.bodyBytes;
          adapted ||= applied.changed;
          dirty ||= applied.changed;
          if (bodyBytes <= effectiveLimit) {
            ({ bodyText, bodyBytes } = serializePayload(workingChat, assertActive));
            dirty = false;
          }
        }
      }
      if (dirty) ({ bodyText, bodyBytes } = serializePayload(workingChat, assertActive));
      console.warn(status("warn", `antigravity payload ${beforeBytes}b exceeds ${effectiveLimit}b; image profile max_dim=${profile.maxDim} quality=${profile.quality} processed=${processed}/${orderedImages.length} -> ${bodyBytes}b`));
      if (bodyBytes <= effectiveLimit) break;
    }
  }

  let toolOutputsOmitted = 0;
  if (enforceByteBudget && bodyBytes + overhead > targetBytes) {
    const trimmed = trimChatHistoryToByteBudget(workingChat, {
      assertActive,
      currentTurnStart,
      targetBytes: effectiveLimit,
      initialBodyText: bodyText,
      initialBodyBytes: bodyBytes,
    });
    bodyText = trimmed.bodyText;
    bodyBytes = trimmed.bodyBytes;
    imagesOmitted += trimmed.imagesOmitted;
    toolOutputsOmitted += trimmed.toolOutputsOmitted;
    if (trimmed.adapted) {
      adapted = true;
      stage = `${stage}+history`;
    }
    if (bodyBytes + overhead > targetBytes) {
      throw requestBodyTooLargeError(bodyBytes + overhead, targetBytes, stage);
    }
  }

  assertActive?.();
  return {
    chat: adapted ? workingChat : chat,
    bodyText,
    bodyBytes,
    adapted,
    stage,
    targetBytes,
    overBudget: bodyBytes + overhead > targetBytes,
    imagesTotal: imageLimit.total,
    imagesKept: Math.max(0, imageLimit.total - imagesOmitted),
    imagesOmitted,
    toolOutputsOmitted,
  };
}
