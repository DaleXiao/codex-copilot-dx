const SAMPLING_FIELDS = [
  "temperature",
  "top_p",
  "top_k",
  "presence_penalty",
  "frequency_penalty",
];

const GEMINI_CAMEL_FIELDS = Object.freeze({
  temperature: "temperature",
  top_p: "topP",
  top_k: "topK",
  presence_penalty: "presencePenalty",
  frequency_penalty: "frequencyPenalty",
});

const CANONICAL_BY_FLAT = new Map(
  SAMPLING_FIELDS.map(field => [field.replaceAll("_", ""), field]),
);

const FIXED_SAMPLING_RE = /(?:^|[^\w-])(temperature|top_?p|top_?k|presence_?penalty|frequency_?penalty)\\?['"`]?\s*:?\s+only\s+(-?(?:0|[1-9]\d*)(?:\.\d+)?)\s+is\s+allowed\b/gi;
const ONLY_WORD_RE = /\bonly\b/gi;
const ONLY_DEFAULT_SAMPLING_RE = /['"`]?(temperature|top_?p|top_?k|presence_?penalty|frequency_?penalty)['"`]?\s+does\s+not\s+support\s+[^\r\n]{1,40}\s+with\s+this\s+model\.\s*only\s+the\s+default\s*\([^)\r\n]{1,16}\)\s+value\s+is\s+supported\b/gi;
const UNSUPPORTED_SAMPLING_RE = /unsupported\s+parameter\s*:\s*['"`]?(temperature|top_?p|top_?k|presence_?penalty|frequency_?penalty)['"`]?\s+is\s+not\s+supported(?:\s+with\s+this\s+model)?\b/gi;
const DEPRECATED_SAMPLING_RE = /(?:^|[^\w-])['"`]?(temperature|top_?p|top_?k|presence_?penalty|frequency_?penalty)['"`]?\s+is\s+deprecated\s+for\s+this\s+model\b/gi;
const UNSUPPORTED_CONFLICT_RE = /(?:^|[^\w-])['"`]?(temperature|top_?p|top_?k|presence_?penalty|frequency_?penalty)['"`]?\s+(?:is\s+)?(?:not\s+supported|unsupported|deprecated|not\s+allowed)\b/gi;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalSamplingField(raw) {
  if (typeof raw !== "string") return null;
  return CANONICAL_BY_FLAT.get(raw.toLowerCase().replaceAll("_", "")) || null;
}

function samplingValueInRange(field, rawValue) {
  if (typeof rawValue !== "string" || rawValue.length === 0 || rawValue.length > 12) return null;
  const num = Number(rawValue);
  if (!Number.isFinite(num)) return null;
  switch (field) {
    case "temperature":
      return num >= 0 && num <= 2 ? num : null;
    case "top_p":
      return num > 0 && num <= 1 ? num : null;
    case "top_k":
      return Number.isInteger(num) && num >= 1 && num <= 1000 ? num : null;
    case "presence_penalty":
    case "frequency_penalty":
      return num >= -2 && num <= 2 ? num : null;
    default:
      return null;
  }
}

function extractVendorErrorMessage(text) {
  if (typeof text !== "string" || !text || text.length > 65536) return "";
  let message = text;
  try {
    const parsed = JSON.parse(text);
    const err = parsed?.error ?? parsed;
    if (typeof err === "string") message = err;
    else if (typeof err?.message === "string") message = err.message;
  } catch {
    // Plain-text error body.
  }
  if (typeof message !== "string" || !message || message.length > 4096) return "";
  return message;
}

// Parse strict vendor refusals naming either a single allowed sampling value
// (e.g. Moonshot / Volcengine Ark "only 0.6 is allowed for this model") or an
// unsupported / deprecated / default-only sampling parameter. Ranges, lists,
// conflicting values, and out-of-range numbers return null so caller mistakes
// surface unchanged.
export function parseSamplingRefusal(status, text) {
  if (![400, 422].includes(status)) return null;
  const message = extractVendorErrorMessage(text);
  if (!message) return null;

  const fixedMatches = [...message.matchAll(FIXED_SAMPLING_RE)];
  const omitFields = new Set();
  for (const pattern of [ONLY_DEFAULT_SAMPLING_RE, UNSUPPORTED_SAMPLING_RE, DEPRECATED_SAMPLING_RE]) {
    for (const match of message.matchAll(pattern)) {
      const field = canonicalSamplingField(match[1]);
      if (field) omitFields.add(field);
    }
  }
  const conflictFields = new Set();
  for (const match of message.matchAll(UNSUPPORTED_CONFLICT_RE)) {
    const field = canonicalSamplingField(match[1]);
    if (field) conflictFields.add(field);
  }

  if (fixedMatches.length > 0) {
    if (omitFields.size > 0 || conflictFields.size > 0) return null;
    const onlyMatches = [...message.matchAll(ONLY_WORD_RE)];
    if (fixedMatches.length === onlyMatches.length) {
      let field = null;
      let value = null;
      let consistent = true;
      for (const match of fixedMatches) {
        const matchedField = canonicalSamplingField(match[1]);
        const matchedValue = matchedField ? samplingValueInRange(matchedField, match[2]) : null;
        if (!matchedField || matchedValue === null) {
          consistent = false;
          break;
        }
        if (field !== null && (field !== matchedField || value !== matchedValue)) {
          consistent = false;
          break;
        }
        field = matchedField;
        value = matchedValue;
      }
      if (consistent && field !== null && value !== null) {
        return { kind: "fixed_value", field, value };
      }
    }
    return null;
  }

  if (omitFields.size === 1) {
    return { kind: "omit", field: [...omitFields][0] };
  }
  return null;
}

// Scope learned sampling overrides by whether thinking/reasoning is off, on,
// or unspecified, since models such as Volcengine Ark Kimi and OpenAI
// reasoning models enforce different sampling rules per thinking mode.
export function samplingThinkingState(api, body) {
  if (!isPlainObject(body)) return "default";
  if (api === "gemini") {
    const gc = isPlainObject(body.generationConfig) ? body.generationConfig
      : isPlainObject(body.generation_config) ? body.generation_config : null;
    const tc = isPlainObject(gc?.thinkingConfig) ? gc.thinkingConfig
      : isPlainObject(gc?.thinking_config) ? gc.thinking_config : null;
    if (!tc) return "default";
    const rawBudget = tc.thinkingBudget ?? tc.thinking_budget;
    const budget = typeof rawBudget === "number" && Number.isFinite(rawBudget)
      ? rawBudget
      : typeof rawBudget === "string" && /^-?\d+$/.test(rawBudget.trim())
        ? Number(rawBudget.trim())
        : null;
    if (budget === 0) return "off";
    const rawLevel = tc.thinkingLevel ?? tc.thinking_level;
    const level = typeof rawLevel === "string" ? rawLevel.trim().toLowerCase() : "";
    if (level === "none") return "off";
    if (level && level !== "thinking_level_unspecified") return "on";
    if (budget !== null && budget > 0) return "on";
    return "default";
  }
  if (typeof body.thinking?.type === "string" && body.thinking.type.trim()) {
    const thinkingType = body.thinking.type.trim().toLowerCase();
    if (thinkingType === "disabled") return "off";
    if (thinkingType !== "auto") return "on";
  }
  if (typeof body.enable_thinking === "boolean") {
    return body.enable_thinking ? "on" : "off";
  }
  const effort = body.reasoning?.effort ?? body.reasoning_effort ?? body.output_config?.effort;
  if (typeof effort === "string" && effort.trim()) {
    return effort.trim().toLowerCase() === "none" ? "off" : "on";
  }
  return "default";
}

function geminiConfigInfo(body) {
  if (isPlainObject(body.generationConfig)) return { gcKey: "generationConfig", snake: false, gc: body.generationConfig };
  if (isPlainObject(body.generation_config)) return { gcKey: "generation_config", snake: true, gc: body.generation_config };
  return { gcKey: "generationConfig", snake: false, gc: null };
}

function wireKeyForField(api, field, snake = false) {
  if (api !== "gemini") return field;
  return snake ? field : GEMINI_CAMEL_FIELDS[field];
}

function readSamplingField(body, api, field) {
  if (!isPlainObject(body)) return { present: false, value: undefined };
  if (api === "gemini") {
    const { snake, gc } = geminiConfigInfo(body);
    if (!gc) return { present: false, value: undefined };
    const key = wireKeyForField(api, field, snake);
    if (Object.hasOwn(gc, key)) return { present: true, value: gc[key] };
    const alt = snake ? GEMINI_CAMEL_FIELDS[field] : field;
    if (alt !== key && Object.hasOwn(gc, alt)) return { present: true, value: gc[alt] };
    return { present: false, value: undefined };
  }
  return Object.hasOwn(body, field) ? { present: true, value: body[field] } : { present: false, value: undefined };
}

function setSamplingField(body, api, field, value) {
  if (api === "gemini") {
    const { gcKey, snake, gc } = geminiConfigInfo(body);
    const key = wireKeyForField(api, field, snake);
    const nextGc = { ...(gc || {}), [key]: value };
    const alt = snake ? GEMINI_CAMEL_FIELDS[field] : field;
    if (alt !== key) delete nextGc[alt];
    return { ...body, [gcKey]: nextGc };
  }
  return { ...body, [field]: value };
}

function omitSamplingField(body, api, field) {
  if (api === "gemini") {
    const { gcKey, snake, gc } = geminiConfigInfo(body);
    if (!gc) return body;
    const key = wireKeyForField(api, field, snake);
    const alt = snake ? GEMINI_CAMEL_FIELDS[field] : field;
    if (!Object.hasOwn(gc, key) && !Object.hasOwn(gc, alt)) return body;
    const nextGc = { ...gc };
    delete nextGc[key];
    delete nextGc[alt];
    return { ...body, [gcKey]: nextGc };
  }
  if (!Object.hasOwn(body, field)) return body;
  const next = { ...body };
  delete next[field];
  return next;
}

// Apply learned per-(api, model, thinkingState) sampling rules. Returns the
// original body reference unchanged whenever no rule alters the payload.
export function applyLearnedSamplingPolicy(body, api, rules) {
  if (!isPlainObject(body) || !isPlainObject(rules)) return { body, appliedFields: [] };
  let next = body;
  const appliedFields = [];
  for (const field of SAMPLING_FIELDS) {
    const rule = rules[field];
    if (!rule) continue;
    const current = readSamplingField(next, api, field);
    if (rule.kind === "omit") {
      if (current.present) {
        next = omitSamplingField(next, api, field);
        appliedFields.push(field);
      }
    } else if (rule.kind === "fixed_value") {
      if (!current.present || current.value !== rule.value) {
        next = setSamplingField(next, api, field, rule.value);
        appliedFields.push(field);
      }
    }
  }
  return { body: next, appliedFields };
}

// Compute the single retry payload for a parsed sampling refusal. Returns null
// if the refusal cannot be resolved without repeating the same request.
export function planSamplingRetry(body, api, refusal) {
  if (!isPlainObject(body) || !refusal?.field) return null;
  const current = readSamplingField(body, api, refusal.field);
  if (refusal.kind === "fixed_value") {
    if (current.present && current.value === refusal.value) return null;
    return {
      body: setSamplingField(body, api, refusal.field, refusal.value),
      rule: { kind: "fixed_value", value: refusal.value },
    };
  }
  if (refusal.kind === "omit") {
    if (!current.present) return null;
    return {
      body: omitSamplingField(body, api, refusal.field),
      rule: { kind: "omit" },
    };
  }
  return null;
}
