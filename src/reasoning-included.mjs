const MAX_ENTRIES = 256;

// Extract reasoning.context from an OpenAI Responses resource.
// Returns "" when the response carries no reasoning object (leave prior memory unchanged),
// "-" when a reasoning object is present without a string context (revokes all_turns),
// or the declared context string (e.g. "all_turns", "current_turn").
export function responseReasoningContext(response) {
  const reasoning = response?.reasoning;
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) return "";
  return typeof reasoning.context === "string" && reasoning.context ? reasoning.context : "-";
}

export function createReasoningIncludedCache({ maxEntries = MAX_ENTRIES } = {}) {
  const remembered = new Map();
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_ENTRIES;
  return {
    has(key) {
      if (!key || !remembered.has(key)) return false;
      const value = remembered.get(key);
      remembered.delete(key);
      remembered.set(key, value);
      return value === true;
    },
    observe(key, context) {
      if (!key || !context) return;
      if (context === "all_turns") {
        remembered.delete(key);
        remembered.set(key, true);
        while (remembered.size > limit) remembered.delete(remembered.keys().next().value);
      } else {
        remembered.delete(key);
      }
    },
    clear() {
      remembered.clear();
    },
    get size() {
      return remembered.size;
    },
  };
}

export const defaultReasoningIncludedCache = createReasoningIncludedCache();
