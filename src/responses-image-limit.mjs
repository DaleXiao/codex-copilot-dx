import {
  applyResponsesImageDrops,
  collectDuplicateImageRefIndexes,
  collectResponsesImageContainers,
  readResponsesImagePart,
} from "./responses-content.mjs";

export const MAX_UPSTREAM_IMAGES = 50;

function isImagePart(part) {
  return part && typeof part === "object"
    && ["input_image", "image", "image_url"].includes(part.type);
}

function imageIdentity(part) {
  if (!isImagePart(part)) return null;

  const inlineIdentity = readResponsesImagePart(part)?.identity;
  if (inlineIdentity) return { kind: "inline:data", value: inlineIdentity };

  if (part.type === "image") {
    const source = part.source;
    if (typeof source?.url === "string") {
      return { kind: `url:${part.detail || ""}`, value: source.url };
    }
  }

  const raw = part.image_url ?? part.url;
  const url = typeof raw === "string" ? raw : raw?.url;
  if (typeof url === "string") {
    const detail = part.detail ?? raw?.detail ?? "";
    return { kind: `url:${detail}`, value: url };
  }
  if (typeof part.file_id === "string") {
    return { kind: "file", value: part.file_id };
  }
  return null;
}

function matchImagePart(part) {
  return isImagePart(part) ? { identity: imageIdentity(part) } : null;
}

export function enforceResponsesImageLimit(inputItems, {
  assertActive,
  currentInputStart = 0,
  maxImages = MAX_UPSTREAM_IMAGES,
  beforeMutate = () => {},
} = {}) {
  const limit = Number.isFinite(maxImages) && maxImages > 0
    ? Math.floor(maxImages)
    : MAX_UPSTREAM_IMAGES;
  if (!Array.isArray(inputItems)) {
    return { total: 0, kept: 0, omitted: 0, duplicates: 0, historicalOmitted: 0, currentOmitted: 0 };
  }

  assertActive?.();
  const { records, refs } = collectResponsesImageContainers(inputItems, {
    assertActive,
    matchPart: matchImagePart,
    shareTopLevelRecord: true,
  });
  if (refs.length <= limit) {
    return { total: refs.length, kept: refs.length, omitted: 0, duplicates: 0, historicalOmitted: 0, currentOmitted: 0 };
  }

  const dropped = new Set();
  const duplicateCandidates = collectDuplicateImageRefIndexes(refs, { assertActive });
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
    if (dropped.has(index)) continue;
    dropped.add(index);
    kept -= 1;
  }

  let historicalOmitted = 0;
  let currentOmitted = 0;
  let omittedIndex = 0;
  for (const index of dropped) {
    if ((omittedIndex & 63) === 0) assertActive?.();
    omittedIndex += 1;
    if (refs[index].itemIndex >= currentInputStart) currentOmitted += 1;
    else historicalOmitted += 1;
  }
  beforeMutate({ historicalOmitted, currentOmitted });
  assertActive?.();
  applyResponsesImageDrops(records, refs, dropped, {
    assertActive,
    markerText: `[Earlier image omitted to stay within the upstream ${limit}-image request limit.]`,
  });
  assertActive?.();

  return {
    total: refs.length,
    kept,
    omitted: dropped.size,
    duplicates,
    historicalOmitted,
    currentOmitted,
  };
}
