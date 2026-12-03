export const NATIVE_PREDICTION_GATE = "4290031608";
export const BOOTSTRAP_CACHE_HINT_HEADER = "x-codex-statsig-cache-v1";

const BOOTSTRAP_PART_COUNT = 32;
const BOOTSTRAP_GATE_PART_COUNT = 4;
const UNCACHED_PART_HASH = "0".repeat(64);

const LOCAL_PREDICTION_CONFIG = Object.freeze({
  is_enabled: true,
  prompt: 'Predict one useful next message the user may send, based on the conversation. Write from the user\'s perspective and use the user\'s language. Do not answer the message, call tools, or invent new requests, consent, or permission. Prefer a short, natural follow-up. If no useful follow-up is apparent, use an empty string. Return only a JSON object with exactly one key: {"suggestion":"the predicted user message"}.',
  prompt_version: "ccdx-native-prediction-v1",
  prediction_reasoning_effort: "low",
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseBody(body) {
  if (typeof body !== "string" && !Buffer.isBuffer(body)) return null;
  try { return JSON.parse(body.toString()); } catch { return null; }
}

function encodeBody(value, original) {
  const text = JSON.stringify(value);
  return Buffer.isBuffer(original) ? Buffer.from(text) : text;
}

export function classifyNativePredictionPath({ hostname, pathname } = {}) {
  const host = typeof hostname === "string" ? hostname.toLowerCase() : "";
  if (host === "chatgpt.com") {
    if (pathname === "/backend-api/wham/statsig/bootstrap") return "bootstrap";
    if (pathname === "/backend-api/wham/predictions/config") return "config";
  }
  if (host === "ab.chatgpt.com" && pathname === "/v1/initialize") return "refresh";
  return null;
}

function enablePredictionGate(payload, allowInsert = true) {
  if (!isObject(payload) || (payload.response_mode === "live_overlay" ? payload.has_updates === false : payload.has_updates !== true) ||
      (payload.is_delta !== undefined && payload.is_delta !== false) ||
      (payload.response_mode !== undefined && !["full", "live_overlay"].includes(payload.response_mode)) ||
      !isObject(payload.feature_gates)) return false;
  // Statsig V1 first resolves the literal name, then its djb2 lookup key.
  let hash = 0;
  for (const char of NATIVE_PREDICTION_GATE) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  const hashedKey = String(hash >>> 0);
  const key = Object.hasOwn(payload.feature_gates, NATIVE_PREDICTION_GATE) ? NATIVE_PREDICTION_GATE
    : Object.hasOwn(payload.feature_gates, hashedKey) ? hashedKey : NATIVE_PREDICTION_GATE;
  const gate = payload.feature_gates[key];
  if (gate === undefined && !allowInsert) return false;
  if (gate !== undefined && (!isObject(gate) || typeof gate.value !== "boolean" || gate.value === true)) return false;
  if (payload.response_mode === "live_overlay" && !Array.isArray(payload.live_entity_names?.feature_gates)) return false;
  if (gate) gate.value = true;
  else payload.feature_gates[key] = { name: key, value: true, rule_id: "ccdx-local-compatibility", secondary_exposures: [] };
  if (payload.response_mode === "live_overlay" && !payload.live_entity_names.feature_gates.includes(key)) {
    payload.live_entity_names.feature_gates.push(key);
  }
  return key;
}

function enableBootstrapPredictionGate(payload) {
  if (!isObject(payload) || !Object.hasOwn(payload, "codexEvaluationPartsV1")) return enablePredictionGate(payload);
  const { codexEvaluationPartsV1: parts, metadata } = payload;
  if (!isObject(metadata) || !Array.isArray(parts) || parts.length !== BOOTSTRAP_PART_COUNT ||
      !parts.every(part => part === null || typeof part === "string" && part.startsWith("{") && part.endsWith("}"))) return false;
  // The desktop reconstructs feature gates from the first four parts. Null parts
  // come from its local cache and must stay null.
  const gateParts = parts.slice(0, BOOTSTRAP_GATE_PART_COUNT).map(part => part === null ? null : parseBody(part));
  if (gateParts.some((part, index) => !isObject(part) && parts[index] !== null)) return false;
  const featureGates = Object.assign(Object.create(null), ...gateParts);
  const key = enablePredictionGate({ ...metadata, feature_gates: featureGates }, gateParts.every(Boolean));
  if (!key) return false;
  const existing = gateParts.findLastIndex(part => part && Object.hasOwn(part, key));
  const index = existing < 0 ? gateParts.length - 1 : existing;
  parts[index] = JSON.stringify({ ...gateParts[index], [key]: featureGates[key] });
  return true;
}

export function normalizeBootstrapCacheHint(hint) {
  if (typeof hint !== "string") return hint;
  const parts = hint.split(",");
  if (parts.length !== BOOTSTRAP_PART_COUNT || !parts.every(part => /^[0-9a-f]{64}$/.test(part))) return hint;
  // Ask the server for feature gates even when the App cached their upstream
  // values. A missing part would use those values without passing the overlay.
  parts.fill(UNCACHED_PART_HASH, 0, BOOTSTRAP_GATE_PART_COUNT);
  return parts.join(",");
}

// No-op results retain the original bytes; callers own HTTP headers and decoding.
export function applyNativePredictionOverlay({ hostname, pathname, statusCode, body, enabled = false } = {}) {
  const kind = classifyNativePredictionPath({ hostname, pathname });
  const result = { body, statusCode, changed: false, official: false, kind };
  if (!enabled || !kind) return result;
  if (kind === "config" && statusCode === 404) {
    return { ...result, statusCode: 200, body: encodeBody(LOCAL_PREDICTION_CONFIG, body), changed: true };
  }
  if (statusCode !== 200) return result;
  const parsed = parseBody(body);
  if (!isObject(parsed)) return result;
  if (kind === "config") {
    if (parsed.is_enabled === true) return { ...result, official: true };
    if (parsed.is_enabled !== false || typeof parsed.prompt !== "string" || !parsed.prompt.trim()) return result;
    parsed.is_enabled = true;
  } else if (kind === "bootstrap") {
    const stringPayload = typeof parsed.statsigPayload === "string";
    const payload = stringPayload ? parseBody(parsed.statsigPayload) : parsed.statsigPayload;
    if (!enableBootstrapPredictionGate(payload)) return result;
    if (stringPayload) parsed.statsigPayload = JSON.stringify(payload);
  } else if (!enablePredictionGate(parsed)) return result;
  return { ...result, body: encodeBody(parsed, body), changed: true };
}

// Overlaying a delta would invalidate its checksum. Ask for a full response instead.
export function normalizeStatsigRequest({ hostname, pathname, body, enabled = false } = {}) {
  const result = { body, changed: false };
  if (!enabled || classifyNativePredictionPath({ hostname, pathname }) !== "refresh") return result;
  const parsed = parseBody(body);
  if (!isObject(parsed) || !isObject(parsed.user) ||
      (parsed.responseMode !== undefined && !["full", "live_overlay"].includes(parsed.responseMode))) return result;
  if (parsed.deltasResponseRequested === false && parsed.full_checksum === null && parsed.sinceTime === 0) return result;
  parsed.deltasResponseRequested = false;
  parsed.full_checksum = null;
  parsed.sinceTime = 0;
  return { body: encodeBody(parsed, body), changed: true };
}
