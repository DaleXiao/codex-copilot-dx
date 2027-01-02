export function isResponsesToolOutputItem(item) {
  return item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
}

const INLINE_IMAGE_DATA_HEADER = /^data:(image\/[a-z+.-]+);base64,/i;
const toolOutputPartsCache = new WeakMap();

export function parseInlineImageDataHeader(dataUrl) {
  if (typeof dataUrl !== "string" || dataUrl.length < 15) return null;
  const match = INLINE_IMAGE_DATA_HEADER.exec(dataUrl.slice(0, 128));
  if (!match) return null;
  const headerLength = match[0].length;
  if (dataUrl.length <= headerLength) return null;
  if (dataUrl.indexOf("\n", headerLength) >= 0 || dataUrl.indexOf("\r", headerLength) >= 0) return null;
  return { rawMime: match[1], canonicalMime: match[1].toLowerCase(), headerLength };
}

export function clearResponsesToolOutputPartsCache(inputItems) {
  if (!Array.isArray(inputItems)) return;
  for (const item of inputItems) {
    if (item && typeof item === "object") toolOutputPartsCache.delete(item);
  }
}

export function canonicalInlineImageIdentity(dataUrl) {
  const parsed = parseInlineImageDataHeader(dataUrl);
  if (!parsed) return null;
  return parsed.rawMime === parsed.canonicalMime
    ? dataUrl
    : `data:${parsed.canonicalMime};base64,${dataUrl.slice(parsed.headerLength)}`;
}

function imageUrlAccessor(part) {
  if (!part || (part.type !== "input_image" && part.type !== "image_url")) return null;
  if (typeof part.image_url === "string") return { owner: part, key: "image_url" };
  if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string") {
    return { owner: part.image_url, key: "url" };
  }
  if (part.type === "image_url" && typeof part.url === "string") return { owner: part, key: "url" };
  if (part.type === "image_url" && part.url && typeof part.url === "object" && typeof part.url.url === "string") {
    return { owner: part.url, key: "url" };
  }
  return null;
}

export function readResponsesImagePart(part) {
  const accessor = imageUrlAccessor(part);
  if (accessor) {
    return {
      get dataUrl() {
        return accessor.owner[accessor.key];
      },
      get identity() {
        return canonicalInlineImageIdentity(accessor.owner[accessor.key]);
      },
      setDataUrl(value) {
        if (typeof value !== "string" || accessor.owner[accessor.key] === value) return false;
        accessor.owner[accessor.key] = value;
        return true;
      },
    };
  }

  if (part?.type !== "image" || part.source?.type !== "base64" || typeof part.source.data !== "string") {
    return null;
  }
  return {
    get dataUrl() {
      return `data:${part.source.media_type || "image/png"};base64,${part.source.data}`;
    },
    get identity() {
      return canonicalInlineImageIdentity(`data:${part.source.media_type || "image/png"};base64,${part.source.data}`);
    },
    setDataUrl(value) {
      const parsed = parseInlineImageDataHeader(value);
      if (!parsed) return false;
      const mediaType = parsed.canonicalMime;
      const data = value.slice(parsed.headerLength);
      if (part.source.media_type === mediaType && part.source.data === data) return false;
      part.source.media_type = mediaType;
      part.source.data = data;
      return true;
    },
  };
}

function startsWithArrayBracket(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 91 /* [ */) return true;
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0xFEFF) continue;
    if (code > 127) return text.trimStart().startsWith("[");
    return false;
  }
  return false;
}

export function readResponsesToolOutputParts(item) {
  if (!isResponsesToolOutputItem(item)) return null;
  if (Array.isArray(item.output)) return { parts: item.output, commit: null };
  const source = item.output;
  if (typeof source !== "string" || !startsWithArrayBracket(source)) return null;

  const cached = toolOutputPartsCache.get(item);
  if (cached?.source === source) {
    if (!cached.parts) return null;
    return {
      parts: cached.parts,
      commit: () => {
        const nextSource = JSON.stringify(cached.parts);
        item.output = nextSource;
        cached.source = nextSource;
      },
    };
  }

  try {
    const parts = JSON.parse(source);
    if (!Array.isArray(parts)) {
      toolOutputPartsCache.set(item, { source, parts: null });
      return null;
    }
    const entry = { source, parts };
    toolOutputPartsCache.set(item, entry);
    return {
      parts,
      commit: () => {
        const nextSource = JSON.stringify(parts);
        item.output = nextSource;
        entry.source = nextSource;
      },
    };
  } catch {
    toolOutputPartsCache.set(item, { source, parts: null });
    return null;
  }
}

export function imageOmissionMarkerPart(record, text) {
  if (record.kind === "message") {
    return {
      type: record.role === "assistant" ? "output_text" : "input_text",
      text,
    };
  }
  return { type: record.usesAnthropicParts ? "text" : "input_text", text };
}

export function collectResponsesImageContainers(inputItems, {
  assertActive,
  currentInputStart = 0,
  matchPart,
  shareTopLevelRecord = false,
} = {}) {
  const records = [];
  const refs = [];
  const topLevelRecord = shareTopLevelRecord
    ? { parts: inputItems, kind: "top-level", role: "user", commit: null, usesAnthropicParts: false }
    : null;
  let hasTopLevelImages = false;
  const addContainer = (parts, options) => {
    if (!Array.isArray(parts)) return;
    const record = {
      parts,
      kind: options.kind,
      role: options.role,
      commit: options.commit,
      stringified: options.stringified,
      originalOutput: options.originalOutput,
      usesAnthropicParts: false,
    };
    const before = refs.length;
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      if ((partIndex & 63) === 0) assertActive?.();
      const part = parts[partIndex];
      const matched = matchPart(part);
      if (!matched) continue;
      if (part.type === "image") record.usesAnthropicParts = true;
      refs.push({
        record,
        partIndex,
        itemIndex: options.itemIndex,
        historical: options.historical,
        identity: matched.identity,
      });
    }
    if (refs.length > before) records.push(record);
  };

  const historyBoundary = Math.min(Math.max(0, currentInputStart), inputItems.length);
  for (let itemIndex = 0; itemIndex < inputItems.length; itemIndex += 1) {
    if ((itemIndex & 63) === 0) assertActive?.();
    const item = inputItems[itemIndex];
    if (!item || typeof item !== "object") continue;
    const historical = itemIndex < historyBoundary;
    const matched = matchPart(item);
    if (matched) {
      if (shareTopLevelRecord) {
        hasTopLevelImages = true;
        refs.push({ record: topLevelRecord, partIndex: itemIndex, itemIndex, historical, identity: matched.identity });
      } else {
        const record = {
          parts: inputItems,
          partIndex: itemIndex,
          kind: "top-level",
          role: "user",
          commit: null,
          usesAnthropicParts: false,
        };
        refs.push({ record, partIndex: itemIndex, itemIndex, historical, identity: matched.identity });
        records.push(record);
      }
    }
    if (item.type === "message") {
      addContainer(item.content, { kind: "message", role: item.role, itemIndex, historical });
      if (!shareTopLevelRecord) continue;
    }
    const toolOutput = readResponsesToolOutputParts(item);
    if (toolOutput) {
      addContainer(toolOutput.parts, {
        kind: "tool-output",
        commit: toolOutput.commit,
        itemIndex,
        historical,
        stringified: typeof item.output === "string",
        originalOutput: item.output,
      });
    }
  }
  if (hasTopLevelImages) records.push(topLevelRecord);
  return { records, refs };
}

export function collectDuplicateImageRefIndexes(refs, { assertActive, includeRef = () => true } = {}) {
  const seenByKind = new Map();
  const duplicates = [];
  for (let index = refs.length - 1; index >= 0; index -= 1) {
    if ((index & 63) === 0) assertActive?.();
    const identity = refs[index].identity;
    if (!identity) continue;
    let seen = seenByKind.get(identity.kind);
    if (!seen) {
      seen = new Set();
      seenByKind.set(identity.kind, seen);
    }
    if (seen.has(identity.value)) {
      if (includeRef(refs[index])) duplicates.push(index);
    } else {
      seen.add(identity.value);
    }
  }
  duplicates.sort((left, right) => left - right);
  return duplicates;
}

export function applyResponsesImageDrops(records, refs, selected, {
  assertActive,
  markerText,
  replaceTopLevel = false,
} = {}) {
  const byRecord = new Map();
  let selectedIndex = 0;
  for (const index of selected) {
    if ((selectedIndex & 63) === 0) assertActive?.();
    selectedIndex += 1;
    const ref = refs[index];
    let indexes = byRecord.get(ref.record);
    if (!indexes) {
      indexes = new Set();
      byRecord.set(ref.record, indexes);
    }
    indexes.add(ref.partIndex);
  }

  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    if ((recordIndex & 63) === 0) assertActive?.();
    const record = records[recordIndex];
    const indexes = byRecord.get(record);
    if (!indexes) continue;
    if (replaceTopLevel && record.kind === "top-level") {
      for (const index of indexes) {
        record.parts[index] = {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: markerText }],
        };
      }
      continue;
    }
    const kept = record.parts.filter((_, index) => !indexes.has(index));
    if (!kept.length && record.kind !== "top-level") kept.push(imageOmissionMarkerPart(record, markerText));
    record.parts.splice(0, record.parts.length, ...kept);
    record.commit?.();
  }
}
