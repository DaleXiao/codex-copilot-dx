import { redactDiagnosticText } from "./diagnostic-text.mjs";

export const INCOMPLETE_REASONS = new Set(["max_output_tokens", "max_messages", "content_filter", "steered", "invalid_tool_call"]);
export const TERMINAL_ORIGINS = new Set([
  "upstream_response", "upstream_event", "chat_completion", "local_replay", "client_validation",
  "upstream_http", "transport", "privacy", "source_admission", "client_disconnect", "carbon_tool_validation", "unclassified",
]);
export const STOP_REASON_VALUES = new Set([
  "end_turn", "max_tokens", "tool_use", "stop_sequence",
  "pause_turn", "refusal", "model_context_window_exceeded", "content_filter",
]);
export const ANTIGRAVITY_PROGRESS = Object.freeze([
  "downstream_headers", "upstream_first_bytes", "upstream_first_content", "downstream_first_content",
]);
export const MAX_MODEL_OUTCOME_LABELS = 32;
export const MAX_RECENT_REQUESTS = 20;
export const MAX_ANTIGRAVITY_INCIDENTS = 12;
export const MAX_ACTIVE_REQUESTS = 64;
export const MAX_PROVIDER_LABELS = 18;
export const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

const HEALTH_PROBE_STATES = new Set(["recognized", "stored", "not_stored", "reused_recent", "reused_inflight"]);
const HEALTH_PROBE_SHAPES = new Set(["text", "empty", "thinking_only", "other_content", "invalid_message", "too_large", "http_status"]);
const VERIFIED_APPLICATIONS = new Set(["codex", "claude_app", "claude_code"]);
const REASONING_EFFORT_VALUES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "disabled"]);
const USAGE_STATE_VALUES = new Set(["pending", "reported", "partial", "missing", "unavailable"]);
const PRIVACY_STATE_VALUES = new Set(["checked", "partial", "rules_only", "failed", "cancelled"]);
const CONTEXT_INTEGER_KEYS = new Set([
  "payload_bytes", "images", "input_tokens", "context_window_tokens", "output_tokens",
  "max_output_tokens_requested", "max_output_tokens_sent", "compaction", "routing_reason",
  "privacy_count", "privacy_ms", "privacy_queue_ms", "privacy_engine_ms",
  "privacy_checked_texts", "privacy_fallback_texts", "privacy_pending_bytes", "privacy_new_bytes",
  "privacy_pending_windows", "privacy_wait_budget_ms", "privacy_buffered_bytes", "privacy_terminal_seen",
  "client_tool_errors_received", "gateway_tool_batch_replay", "zero_delivery_retry_allowed",
]);
const HEALTH_PROBE_GROUP_PATTERN = /^[a-f0-9]{16}$/;
const REQUESTED_MODEL_PATTERN = /^[\w][\w./:@+-]{0,159}$/;
const PRIVACY_TOKEN_PATTERN = /^[a-z0-9_.]{1,80}$/;
const CAPABILITY_TOKEN_PATTERN = /^[a-z0-9_,]{1,80}$/;

export function createInitialRequestContext() {
  return {
    payload_bytes: null,
    images: null,
    input_tokens: null,
    context_window_tokens: null,
    output_tokens: null,
    max_output_tokens_requested: null,
    max_output_tokens_sent: null,
  };
}

export function applyRequestObservation(context, values, { allowReconnectId = false, onCachedInput } = {}) {
  if (!values || typeof values !== "object") return;
  if (values.body_queue) context.body_queue = values.body_queue;
  if (Number.isSafeInteger(values.source_queue_ms) && values.source_queue_ms >= 0) context.source_queue_ms = values.source_queue_ms;
  if (values.delivery_cancelled === 1) context.delivery_cancelled = 1;
  if (Number.isSafeInteger(values.privacy_restored) && values.privacy_restored >= 0) context.privacy_restored = values.privacy_restored;
  if (Number.isSafeInteger(values.privacy_unresolved) && values.privacy_unresolved >= 0) context.privacy_unresolved = values.privacy_unresolved;
  if (allowReconnectId && typeof values.reconnect_request_id === "string" && SAFE_REQUEST_ID_PATTERN.test(values.reconnect_request_id)) {
    context.reconnect_request_id = values.reconnect_request_id;
  }
  if (values.health_probe_reused === 1) context.health_probe_reused = 1;
  if (values.health_probe_state && HEALTH_PROBE_STATES.has(values.health_probe_state)) {
    context.health_probe_state = values.health_probe_state;
    if (HEALTH_PROBE_SHAPES.has(values.health_probe_shape)) context.health_probe_shape = values.health_probe_shape;
    if (typeof values.health_probe_group === "string" && HEALTH_PROBE_GROUP_PATTERN.test(values.health_probe_group)) {
      context.health_probe_group = values.health_probe_group;
    }
  }
  if (VERIFIED_APPLICATIONS.has(values.verified_application)) context.verified_application = values.verified_application;
  if (Number.isSafeInteger(values.cached_input_tokens) && values.cached_input_tokens >= 0) {
    onCachedInput?.(values.cached_input_tokens);
  }
  for (const key in values) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (key === "reasoning_effort_requested" || key === "reasoning_effort_sent") {
      if (REASONING_EFFORT_VALUES.has(value)) context[key] = value;
      continue;
    }
    if (key === "requested_model") {
      if (typeof value === "string" && REQUESTED_MODEL_PATTERN.test(value) && redactDiagnosticText(value) === value) {
        context[key] = value;
      }
      continue;
    }
    if (key === "usage_state") {
      if (USAGE_STATE_VALUES.has(value)) context[key] = value;
      continue;
    }
    if (key === "privacy_state") {
      if (PRIVACY_STATE_VALUES.has(value)) context[key] = value;
      continue;
    }
    if (key === "privacy_error" || key === "privacy_event_type" || key === "privacy_channel_type") {
      if (typeof value === "string" && PRIVACY_TOKEN_PATTERN.test(value)) context[key] = value;
      continue;
    }
    if (key === "capability_revision" || key === "capability_constraints") {
      if (typeof value === "string" && CAPABILITY_TOKEN_PATTERN.test(value)) context[key] = value;
      continue;
    }
    if ((CONTEXT_INTEGER_KEYS.has(key) || Object.hasOwn(context, key))
      && Number.isSafeInteger(value) && value >= 0 && (!context.health_probe_state || !key.startsWith("health_probe_"))
      && (key !== "context_window_tokens" || value > 0)) {
      context[key] = value;
    }
  }
}
