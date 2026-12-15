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

function hasUserImagePart(item) {
  return isAntigravityUserInput(item)
    && item.parts.some(part => {
      const image = part?.inlineData ?? part?.inline_data;
      return typeof image?.data === "string" && image.data.length > 0;
    });
}

function isSettledModelReply(item) {
  return item?.role === "model"
    && Array.isArray(item.parts)
    && !item.parts.some(part => Boolean(part?.functionCall));
}

// Locate the start of the active authored user turn in canonical Antigravity
// contents. Tool responses, mid-turn ephemeral text reminders, tool-result
// image attachments, and terminal compaction prompts remain anchored to the
// user turn that initiated them.
export function antigravityInteractionTurnAnchor(contents, { compacting = false } = {}) {
  if (!Array.isArray(contents) || !contents.length) return null;
  let end = contents.length;
  if (contents.some(hasUserRequestEnvelope)) {
    for (let i = end - 1; i >= 0; i--) {
      if (hasUserRequestEnvelope(contents[i])) return { index: i, item: contents[i] };
      if (hasUserImagePart(contents[i]) && !(compacting && i === end - 1)) {
        let start = i;
        while (start > 0 && isAntigravityUserInput(contents[start - 1])) {
          start--;
          if (hasUserRequestEnvelope(contents[start])) return { index: start, item: contents[start] };
        }
        if (start > 0 && isSettledModelReply(contents[start - 1])) {
          return { index: start, item: contents[start] };
        }
      }
    }
    return null;
  }

  if (compacting && end > 1 && isAntigravityUserInput(contents[end - 1])) {
    for (let i = end - 2; i >= 0; i--) {
      if (isAntigravityUserInput(contents[i])) {
        end--;
        break;
      }
    }
  }
  for (let i = end - 1; i >= 0; i--) {
    if (!isAntigravityUserInput(contents[i])) continue;
    let start = i;
    while (start > 0 && isAntigravityUserInput(contents[start - 1])) start--;
    return { index: start, item: contents[start] };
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
