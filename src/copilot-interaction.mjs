import { createHmac, randomBytes } from "node:crypto";
import { isAntigravityUserInput, recoveryHistoryItem } from "./antigravity-continuation-digest.mjs";

const INTERACTION_SALT = randomBytes(32);
const MAX_INTERACTION_ID_LENGTH = 128;
const MAX_TEXT_SAMPLE_CHARS = 4096;
const HALF_TEXT_SAMPLE_CHARS = 2048;
const IMAGE_EDGE_SAMPLE_CHARS = 64;
const VALID_INTERACTION_ID = /^[\x21-\x7e]+$/;

export function isValidInteractionId(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_INTERACTION_ID_LENGTH
    && VALID_INTERACTION_ID.test(value);
}

function formatUuidV4(digest) {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function feedField(hmac, value) {
  const text = String(value);
  hmac.update(String(text.length));
  hmac.update(":");
  hmac.update(text);
  hmac.update("\0");
}

function feedBoundedText(hmac, text) {
  feedField(hmac, String(text.length));
  if (text.length <= MAX_TEXT_SAMPLE_CHARS) {
    feedField(hmac, text);
    return;
  }
  feedField(hmac, text.slice(0, HALF_TEXT_SAMPLE_CHARS));
  feedField(hmac, text.slice(-HALF_TEXT_SAMPLE_CHARS));
}

function feedBoundedUserTurnItem(hmac, item) {
  const normalized = recoveryHistoryItem(item);
  const parts = Array.isArray(normalized?.parts) ? normalized.parts : [];
  feedField(hmac, String(parts.length));
  for (const part of parts) {
    if (typeof part?.text === "string") {
      feedField(hmac, "text");
      feedBoundedText(hmac, part.text);
      continue;
    }
    const image = part?.inlineData ?? part?.inline_data;
    if (image && typeof image.data === "string") {
      const mime = typeof image.mimeType === "string"
        ? image.mimeType
        : typeof image.mime_type === "string" ? image.mime_type : "";
      const data = image.data;
      feedField(hmac, "image");
      feedField(hmac, mime);
      feedField(hmac, String(data.length));
      feedField(
        hmac,
        data.length <= IMAGE_EDGE_SAMPLE_CHARS * 2
          ? data
          : `${data.slice(0, IMAGE_EDGE_SAMPLE_CHARS)}:${data.slice(-IMAGE_EDGE_SAMPLE_CHARS)}`,
      );
    }
  }
}

function hasUserRequestEnvelope(item) {
  return isAntigravityUserInput(item)
    && item.parts.some(part => typeof part?.text === "string" && part.text.trimStart().startsWith("<USER_REQUEST>"));
}

function isEphemeralUserMessage(item) {
  return isAntigravityUserInput(item)
    && item.parts.every(part => typeof part?.text === "string"
      && (!part.text.trim() || part.text.trimStart().startsWith("<EPHEMERAL_MESSAGE>")));
}

function isSettledModelReply(item) {
  return item?.role === "model"
    && Array.isArray(item.parts)
    && item.parts.length > 0
    && !item.parts.some(part => Boolean(part?.functionCall));
}

// Locate the start of the active authored user turn in canonical Antigravity
// contents with a single linear backward pass. Explicit <USER_REQUEST> envelopes
// always start a turn; non-enveloped user-input runs start a turn only at index 0
// or after a settled model reply, keeping tool responses, mid-turn ephemeral
// reminders, tool-result image runs, and terminal compaction prompts anchored to
// the initiating user turn.
export function antigravityInteractionTurnAnchor(contents, { compacting = false } = {}) {
  if (!Array.isArray(contents) || !contents.length) return null;
  let end = contents.length;
  if (compacting && end > 1) {
    const last = contents[end - 1];
    if (isAntigravityUserInput(last) && !hasUserRequestEnvelope(last)) end--;
  }
  for (let i = end - 1; i >= 0; i--) {
    const item = contents[i];
    if (!isAntigravityUserInput(item)) continue;
    let start = i;
    let envelopeIndex = hasUserRequestEnvelope(item) ? i : -1;
    let envelopeItem = envelopeIndex >= 0 ? item : null;
    let firstAuthoredIndex = isEphemeralUserMessage(item) ? -1 : i;
    let firstAuthoredItem = firstAuthoredIndex >= 0 ? item : null;
    let beforeRun = null;
    while (start > 0) {
      const prev = contents[start - 1];
      if (!isAntigravityUserInput(prev)) {
        beforeRun = prev;
        break;
      }
      start--;
      if (envelopeIndex < 0 && hasUserRequestEnvelope(prev)) {
        envelopeIndex = start;
        envelopeItem = prev;
      }
      if (!isEphemeralUserMessage(prev)) {
        firstAuthoredIndex = start;
        firstAuthoredItem = prev;
      }
    }
    if (envelopeIndex >= 0) return { index: envelopeIndex, item: envelopeItem };
    if (firstAuthoredIndex >= 0 && (start === 0 || isSettledModelReply(beforeRun))) {
      return { index: firstAuthoredIndex, item: firstAuthoredItem };
    }
    // Skip the entire consecutive user-input run (and the non-user-input entry
    // already read at start - 1) so each history index is visited at most once.
    i = start - 1;
  }
  return null;
}

export function antigravityInteractionId({
  owner = "",
  conversationKey,
  model = "",
  contents,
  compacting = false,
  salt = INTERACTION_SALT,
} = {}) {
  if (typeof conversationKey !== "string" || !conversationKey.trim()) return undefined;
  const anchor = antigravityInteractionTurnAnchor(contents, { compacting });
  if (!anchor) return undefined;
  const hmac = createHmac("sha256", salt);
  feedField(hmac, "antigravity-interaction-v1");
  feedField(hmac, owner);
  feedField(hmac, conversationKey.trim());
  feedField(hmac, model);
  feedField(hmac, String(anchor.index));
  feedBoundedUserTurnItem(hmac, anchor.item);
  return formatUuidV4(hmac.digest());
}
