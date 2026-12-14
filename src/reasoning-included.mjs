import { createHmac, randomBytes } from "node:crypto";

const MAX_ENTRIES = 256;
const SESSION_SALT = randomBytes(32);

function boundedIdentifier(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  return trimmed;
}

// Extract reasoning.context from an OpenAI Responses resource.
// Returns "" when the response carries no reasoning object (leave prior memory unchanged),
// "-" when a reasoning object is present without a string context (revokes all_turns),
// or the declared context string (e.g. "all_turns", "current_turn").
export function responseReasoningContext(response) {
  const reasoning = response?.reasoning;
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) return "";
  return typeof reasoning.context === "string" && reasoning.context ? reasoning.context : "-";
}

// Extract an explicit upstream X-Reasoning-Included header value (lowercased), or "".
export function explicitReasoningIncludedHeader(headers) {
  if (!headers) return "";
  const raw = typeof headers.get === "function"
    ? headers.get("x-reasoning-included")
    : headers["x-reasoning-included"] ?? headers["X-Reasoning-Included"];
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

// Derive an in-memory HMAC token for an explicit client session/conversation ID
// so raw session identifiers are never retained in cache keys.
export function reasoningContinuationSessionToken(headers, body) {
  const rawHeader = headers?.session_id ?? headers?.["session-id"] ?? headers?.["x-conversation-id"];
  const rawConversation = typeof body?.conversation === "string"
    ? body.conversation
    : body?.conversation?.id;
  const session = boundedIdentifier(rawHeader) || boundedIdentifier(rawConversation);
  if (!session) return null;
  return createHmac("sha256", SESSION_SALT).update(session).digest("hex");
}

// Scope X-Reasoning-Included continuation inference to custom API Responses relays
// ("api_*") only. Inheritance is strictly tied to a verified continuation key
// (verified previous_response_id parent or explicit session/conversation ID).
export function resolveReasoningIncludedScope(provider, routePlan, upstreamModel, headers, body) {
  if (!provider?.id?.startsWith("api_") || !routePlan?.profile || !upstreamModel) return null;
  return {
    scope: `${routePlan.profile}\0${upstreamModel}`,
    sessionToken: reasoningContinuationSessionToken(headers, body),
  };
}

export function createReasoningIncludedCache({ maxEntries = MAX_ENTRIES } = {}) {
  const remembered = new Map();
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_ENTRIES;
  const has = (key) => {
    if (!key || !remembered.has(key)) return false;
    const value = remembered.get(key);
    remembered.delete(key);
    remembered.set(key, value);
    return value === true;
  };
  const observe = (key, context) => {
    if (!key || !context) return;
    if (context === "all_turns") {
      remembered.delete(key);
      remembered.set(key, true);
      while (remembered.size > limit) remembered.delete(remembered.keys().next().value);
    } else {
      remembered.delete(key);
    }
  };
  const shouldInfer = ({ scope, sessionToken, parentId, bodyContext } = {}) => {
    if (!scope) return false;
    if (bodyContext) return bodyContext === "all_turns";
    if (parentId) return has(`${scope}\0resp\0${parentId}`);
    if (sessionToken) return has(`${scope}\0sess\0${sessionToken}`);
    return false;
  };
  const recordTurn = ({ scope, sessionToken, responseId, bodyContext, upstreamHeader, inherited } = {}) => {
    if (!scope) return;
    let nextContext = "";
    if (upstreamHeader && upstreamHeader !== "true") {
      nextContext = "-";
    } else if (bodyContext) {
      nextContext = bodyContext;
    } else if (inherited) {
      nextContext = "all_turns";
    } else {
      return;
    }
    if (sessionToken) observe(`${scope}\0sess\0${sessionToken}`, nextContext);
    if (responseId) observe(`${scope}\0resp\0${responseId}`, nextContext);
  };
  return {
    has,
    observe,
    shouldInfer,
    recordTurn,
    clear() {
      remembered.clear();
    },
    get size() {
      return remembered.size;
    },
  };
}

export const defaultReasoningIncludedCache = createReasoningIncludedCache();
