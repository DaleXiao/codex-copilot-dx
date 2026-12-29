import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile, syncDirectoryAsync } from "./atomic-file.mjs";
import { readBoundedFile, readBoundedFileSync } from "./bounded-file.mjs";
import { withFileLock } from "./lock.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { TRANSPORT_ERROR_CODES } from "./operation-error.mjs";
import { REQUEST_ADMISSION_ERROR_CODES } from "./request-admission.mjs";
import { SAFE_UPSTREAM_REASON_CODES } from "./safe-upstream-error.mjs";

const HOUR = 3600000, HOURS = 24, PER_HOUR = 32, MAX_BYTES = 512 * 1024, READ_MAX_BYTES = 1024 * 1024, MAX_WRITERS = 32, MAX_WRITER_BYTES = 256 * 1024, MAX_EVICTED_WRITERS = 512, MAX_EVICTED_WRITER_BYTES = 32 * 1024, MAX_UNCERTAIN_ATTEMPTS = 64, DEFAULT_LOCK_TIMEOUT_MS = 1000;
const BASE_PAYLOAD_OVERHEAD_BYTES = Buffer.byteLength('{"rows":,"writers":[]}');
const EVICTED_PAYLOAD_OVERHEAD_BYTES = Buffer.byteLength(',"evicted_writers":[]');
const OVERFLOW_PAYLOAD_OVERHEAD_BYTES = Buffer.byteLength(',"evicted_writers_overflow_at":') + 16;
const APPS = new Set(["codex_app", "codex_cli", "codex", "claude_app", "claude_code", "claude", "gemini_app", "api"]);
const PHASES = new Set(["local", "send", "headers", "stream", "upstream", "unknown"]);
const TRANSPORT_REASONS = new Set([...TRANSPORT_ERROR_CODES].map(code => `transport_${code.toLowerCase()}`));
const UPSTREAM_SYNTHETIC_REASONS = new Set([
  "ccdx_upstream_empty_error_body",
  "ccdx_upstream_error_body_timeout",
  "ccdx_upstream_body_timeout",
  "ccdx_upstream_response_read_error",
  "ccdx_upstream_response_too_large",
  "ccdx_upstream_response_unreadable",
  "ccdx_upstream_stream_error",
  "ccdx_upstream_stream_incomplete",
  "ccdx_chat_no_visible_output",
  "ccdx_invalid_responses_response",
  "ccdx_invalid_compaction_response",
  "ccdx_copilot_messages_reply_invalid",
  "ccdx_antigravity_stream_failed",
  "ccdx_antigravity_upstream_finish_error",
  "ccdx_gemini_no_visible_output",
  "overloaded_error",
  "server_error",
  "api_error",
  "service_unavailable",
]);
const FIXED_REASONS = new Set([
  ...SAFE_UPSTREAM_REASON_CODES,
  ...TRANSPORT_REASONS,
  ...REQUEST_ADMISSION_ERROR_CODES,
  ...UPSTREAM_SYNTHETIC_REASONS,
  "upstream_timeout",
  "stream_handshake_timeout",
  "stream_idle_timeout",
  "responses_prepare_timeout",
  "messages_prepare_timeout",
  "compaction_idle_timeout",
  "transport_error",
  "client_aborted",
  "client_closed",
  "request_body_timeout",
  "upstream_http_error",
  "upstream_stream_error",
  "upstream_response_error",
  "source_admission_rejected",
  "client_validation_error",
  "privacy_error",
  "local_error",
  "ccdx_model_not_selected",
  "ccdx_model_ambiguous",
  "ccdx_model_catalog_unavailable",
  "ccdx_client_source_disabled",
  "ccdx_client_credential_required",
  "ccdx_client_effort_unavailable",
  "source_changed_tool_call_pending",
  "source_changed_tool_result_unmatched",
  "source_changed_tool_history_invalid",
  "source_changed_active_tool_turn",
  "prefix_changed_tool_call_pending",
  "prefix_changed_tool_result_unmatched",
  "prefix_changed_tool_history_invalid",
  "prefix_changed_active_tool_turn",
  "ccdx_request_admission_unavailable",
  "ccdx_request_body_too_large",
  "ccdx_visual_history_timeout",
  "ccdx_source_capacity",
  "ccdx_source_closed",
  "ccdx_source_limited",
  "ccdx_source_queue_full",
  "ccdx_source_queue_timeout",
  "ccdx_source_queue_cancelled",
  "ccdx_api_network_unavailable",
  "ccdx_api_cancelled",
  "ccdx_api_closed",
  "ccdx_api_config_invalid",
  "ccdx_api_cooling_down",
  "ccdx_api_environment_key_missing",
  "ccdx_api_not_ready",
  "ccdx_api_model_unavailable",
  "ccdx_api_effort_unavailable",
  "ccdx_api_output_limit_invalid",
  "ccdx_api_parameter_unavailable",
  "ccdx_api_reasoning_budget_invalid",
  "ccdx_api_reasoning_unavailable",
  "ccdx_api_redirect_refused",
  "ccdx_api_secret_unavailable",
  "ccdx_api_thinking_unavailable",
  "ccdx_api_tool_limit_exceeded",
  "ccdx_api_tools_unavailable",
  "ccdx_api_url_invalid",
  "ccdx_api_web_search_unavailable",
  "ccdx_model_catalog_empty",
  "ccdx_catalog_unavailable",
  "ccdx_internal_error",
  "ccdx_browser_origin_forbidden",
  "ccdx_local_only",
  "ccdx_gateway_auth",
  "ccdx_gateway_closed",
  "ccdx_gateway_error",
  "ccdx_invalid_path",
  "ccdx_not_found",
  "ccdx_method",
  "ccdx_media_type",
  "ccdx_claude_retired",
  "ccdx_messages_invalid",
  "ccdx_messages_system_invalid",
  "ccdx_messages_text_invalid",
  "ccdx_messages_sampling_removed",
  "ccdx_tool_input_invalid",
  "ccdx_custom_tools_require_responses",
  "ccdx_carbon_invalid_tool_call",
  "ccdx_carbon_tool_incompatible",
  "ccdx_responses_chat_incompatible",
  "ccdx_history_rebuild_required",
  "ccdx_provider_history_rebuild_required",
  "ccdx_conversation_state_invalid",
  "ccdx_copilot_messages_assistant_content_unsupported",
  "ccdx_copilot_messages_content_invalid",
  "ccdx_copilot_messages_content_unsupported",
  "ccdx_copilot_messages_image_unsupported",
  "ccdx_copilot_messages_output_format_unsupported",
  "ccdx_copilot_messages_role_unsupported",
  "ccdx_copilot_messages_stop_sequences_invalid",
  "ccdx_copilot_messages_system_unsupported",
  "ccdx_copilot_messages_thinking_unsupported",
  "ccdx_copilot_messages_tool_choice_unsupported",
  "ccdx_copilot_messages_tool_result_unsupported",
  "ccdx_copilot_messages_tool_results",
  "ccdx_copilot_messages_tool_unsupported",
  "ccdx_copilot_messages_tools_invalid",
  "ccdx_copilot_messages_top_k_unsupported",
  "ccdx_copilot_messages_reasoning_state_invalid",
  "ccdx_compaction_budget_unavailable",
  "ccdx_compaction_busy",
  "ccdx_compaction_failed",
  "ccdx_compaction_history_unavailable",
  "ccdx_compaction_key_unavailable",
  "ccdx_compaction_limit_unknown",
  "ccdx_compaction_native_unavailable",
  "ccdx_compaction_output_limit",
  "ccdx_compaction_privacy_unavailable",
  "ccdx_compaction_protected_history",
  "ccdx_compaction_protocol_unknown",
  "ccdx_compaction_result_invalid",
  "ccdx_compaction_source_busy",
  "ccdx_compaction_state_invalid",
  "ccdx_compaction_still_rejected",
  "ccdx_compaction_timeout",
  "ccdx_compaction_upstream_error",
  "ccdx_compaction_work_limit",
  "ccdx_history_transfer_busy",
  "ccdx_history_transfer_content_unsupported",
  "ccdx_history_transfer_invalid",
  "ccdx_history_transfer_rebuild_required",
  "ccdx_history_transfer_state_invalid",
  "ccdx_history_transfer_tool_incomplete",
  "ccdx_antigravity_model_placeholder",
  "ccdx_conversation_source_changed",
  "ccdx_antigravity_file_reference",
  "ccdx_antigravity_image_count_limit",
  "ccdx_antigravity_message_part",
  "ccdx_antigravity_part_metadata",
  "ccdx_antigravity_protocol",
  "ccdx_antigravity_reconnect_busy",
  "ccdx_antigravity_video_unsupported",
  "ccdx_antigravity_continuation_already_sent",
  "ccdx_antigravity_continuation_header_busy",
  "ccdx_antigravity_continuation_header_timeout",
  "ccdx_antigravity_continuation_legacy_recovery_pending",
  "ccdx_antigravity_continuation_previous_generation_failed",
  "ccdx_antigravity_continuation_source_limited",
  "ccdx_antigravity_continuation_source_refused",
  "ccdx_antigravity_continuation_storage",
  "ccdx_antigravity_continuation_capacity",
  "ccdx_antigravity_continuation_conversation_conflict",
  "ccdx_antigravity_continuation_conversation_missing",
  "ccdx_antigravity_continuation_recovery_expired",
  "ccdx_antigravity_continuation_tool_result_conflict",
  "ccdx_antigravity_continuation_tool_receipt_missing",
  "ccdx_antigravity_continuation_checkpoint_pending_tools",
  "ccdx_antigravity_continuation_tool_origin",
  "ccdx_antigravity_continuation_evidence",
  "ccdx_antigravity_continuation_tool_already_issued",
  "ccdx_antigravity_continuation_history_unverified",
  "ccdx_antigravity_continuation_outcome_unknown",
  "ccdx_antigravity_continuation_reply_not_delivered",
  "ccdx_antigravity_thought_signature",
  "ccdx_antigravity_tool_batch_conflict",
  "ccdx_antigravity_tool_batch_replayed",
  "ccdx_antigravity_tool_batch_result_changed",
  "ccdx_antigravity_tool_batch_delivery_changed",
  "ccdx_antigravity_tool_batch_issued_step",
  "ccdx_antigravity_tool_batch_issued_call",
  "ccdx_antigravity_tool_batch_advanced",
  "ccdx_antigravity_tool_batch_history_changed",
  "ccdx_antigravity_tool_batch_ambiguous",
  "ccdx_antigravity_ambiguous_tool_result",
  "ccdx_antigravity_incomplete_tool_turn",
  "ccdx_privacy_unavailable",
  "ccdx_privacy_busy",
  "ccdx_privacy_cancelled",
  "ccdx_privacy_check_timeout",
  "ccdx_privacy_load_timeout",
  "ccdx_privacy_engine_unavailable",
  "ccdx_privacy_engine_invalid",
  "ccdx_privacy_not_downloaded",
  "ccdx_privacy_response_invalid",
  "ccdx_privacy_stream_invalid",
  "ccdx_privacy_shared_cache_busy",
  "ccdx_privacy_image_unread",
  "ccdx_privacy_ocr_model_missing",
  "ccdx_privacy_image_component_upgrade_required",
  "ccdx_privacy_image_platform_unsupported",
  "ccdx_privacy_ocr_platform_unsupported",
  "ccdx_privacy_download_unavailable",
  "ccdx_privacy_settings_changed",
  "ccdx_privacy_action_invalid",
]);
const fixedReason = value => typeof value === "string" && value.length <= 64 && FIXED_REASONS.has(value) ? value : null;
const normalizeReason = value => fixedReason(value) || (typeof value === "string" && /^http_[45]\d\d$/.test(value) ? value : null);
const httpErrorStatus = value => Number.isInteger(value) && value >= 400 && value <= 599 ? value : null;

function failureReason(details) {
  if (!details || typeof details !== "object") return null;
  const localReason = fixedReason(details.reason);
  if (localReason) return localReason;
  if (typeof details.upstream_code === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.upstream_code)) {
    return details.upstream_code;
  }
  const transportCode = typeof details.transport?.code === "string" && TRANSPORT_ERROR_CODES.has(details.transport.code)
    ? `transport_${details.transport.code.toLowerCase()}`
    : null;
  if (transportCode) return transportCode;
  if (details.origin === "transport") {
    if (details.code === "upstream_timeout") return "upstream_timeout";
    if (details.code === "client_aborted" || details.code === "client_closed" || details.code === "request_body_timeout") return details.code;
    const known = fixedReason(details.code);
    if (known && known !== "ccdx_api_network_unavailable") return known;
    return "transport_error";
  }
  if (details.origin === "privacy") {
    return fixedReason(details.code) || "privacy_error";
  }
  if (details.origin === "upstream_http") {
    if (typeof details.code === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.code)) return details.code;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.code)) return details.code;
    if (typeof details.error_type === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.error_type)) return details.error_type;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.error_type)) return details.error_type;
    if (details.error_body === "empty") return "ccdx_upstream_empty_error_body";
    const status = httpErrorStatus(details.http_status) ?? httpErrorStatus(details.upstream_http_status);
    return status ? `http_${status}` : "upstream_http_error";
  }
  if (details.origin === "upstream_event") {
    if (typeof details.code === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.code)) return details.code;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.code)) return details.code;
    if (typeof details.error_type === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.error_type)) return details.error_type;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.error_type)) return details.error_type;
    return "upstream_stream_error";
  }
  if (details.origin === "upstream_response") {
    if (typeof details.code === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.code)) return details.code;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.code)) return details.code;
    if (typeof details.error_type === "string" && SAFE_UPSTREAM_REASON_CODES.has(details.error_type)) return details.error_type;
    if (UPSTREAM_SYNTHETIC_REASONS.has(details.error_type)) return details.error_type;
    return "upstream_response_error";
  }
  const known = fixedReason(details.code);
  if (known) return known;
  if (details.origin === "client_disconnect") return "client_aborted";
  if (details.origin === "source_admission") return "source_admission_rejected";
  if (details.origin === "client_validation") return "client_validation_error";
  const status = httpErrorStatus(details.http_status);
  return status ? `http_${status}` : "local_error";
}
export const failureHistoryPath = (home = os.homedir()) => path.join(home, ".local", "share", "codex-copilot-dx", "failure-history.json");
const requestId = value => typeof value === "string" && /^[\da-f-]{36}$/i.test(value) ? value : null;
const modelName = value => typeof value === "string" && /^[\w][\w./:@+-]{0,119}$/.test(value) && redactDiagnosticText(value) === value ? value : "unknown";
const groupKey = value => JSON.stringify([value.application, value.model, value.phase]);
const rowKey = value => `${value.hour}\0${groupKey(value)}`;
const hour = now => Math.floor(now / HOUR) * HOUR;
const keep = (now, value) => Number.isSafeInteger(value) && value >= hour(now) - (HOURS - 1) * HOUR && value <= hour(now) && value % HOUR === 0;

function put(buckets, row) {
  let groups = buckets.get(row.hour);
  if (!groups) buckets.set(row.hour, groups = new Map());
  let key = groupKey(row);
  if (!groups.has(key) && groups.size >= PER_HOUR - 1) {
    row = { ...row, application: "api", model: "unknown", phase: "unknown" };
    key = groupKey(row);
  }
  const previous = groups.get(key);
  groups.set(key, { ...row, count: Math.min(Number.MAX_SAFE_INTEGER, (previous?.count || 0) + row.count),
    last: !previous || row.last.at >= previous.last.at ? row.last : previous.last });
}

function cloneBuckets(source) {
  const copy = new Map();
  for (const [bucketHour, groups] of source.entries()) {
    const clonedGroups = new Map();
    for (const [key, row] of groups.entries()) {
      clonedGroups.set(key, { ...row, last: { ...row.last } });
    }
    copy.set(bucketHour, clonedGroups);
  }
  return copy;
}

function parseState(text, now) {
  const parsed = JSON.parse(text);
  const buckets = new Map();
  for (const row of parsed?.rows || []) {
    if (!row || !keep(now, row.hour) || !APPS.has(row.application) || !PHASES.has(row.phase) ||
      !Number.isSafeInteger(row.count) || row.count < 1 || !Number.isSafeInteger(row.last?.at) || hour(row.last.at) !== row.hour) continue;
    const reason = normalizeReason(row.last.reason);
    put(buckets, { hour: row.hour, application: row.application, model: modelName(row.model), phase: row.phase, count: row.count,
      last: { at: row.last.at, status: httpErrorStatus(row.last.status),
        request_id: requestId(row.last.request_id), client_request_id: requestId(row.last.client_request_id),
        ...(reason ? { reason } : {}) } });
  }
  const writers = new Map();
  for (const entry of parsed?.writers || []) {
    const id = requestId(entry?.id);
    if (!id || !Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at)) || !Array.isArray(entry?.rows)) continue;
    const seq = Number.isSafeInteger(entry?.seq) && entry.seq >= 0 ? entry.seq : 0;
    const counts = new Map();
    for (const item of entry.rows) {
      if (!Array.isArray(item) || item.length !== 5) continue;
      const [rowHour, application, rawModel, rowPhase, count] = item;
      if (!keep(now, rowHour) || !APPS.has(application) || !PHASES.has(rowPhase) || !Number.isSafeInteger(count) || count < 1) continue;
      const row = { hour: rowHour, application, model: modelName(rawModel), phase: rowPhase, count };
      counts.set(rowKey(row), row);
    }
    if (counts.size) writers.set(id, { at: entry.at, seq, counts });
  }
  const evictedWriters = new Map();
  for (const entry of parsed?.evicted_writers || []) {
    if (!Array.isArray(entry) || entry.length !== 3) continue;
    const [rawId, at, seq] = entry;
    const id = requestId(rawId);
    if (!id || !Number.isSafeInteger(at) || !keep(now, hour(at)) || !Number.isSafeInteger(seq) || seq < 0) continue;
    const prev = evictedWriters.get(id);
    if (!prev || seq > prev.seq || (seq === prev.seq && at > prev.at)) {
      evictedWriters.set(id, { at: Math.max(prev?.at || 0, at), seq: Math.max(prev?.seq || 0, seq) });
    }
  }
  const evictedWritersOverflowAt = Number.isSafeInteger(parsed?.evicted_writers_overflow_at) && keep(now, hour(parsed.evicted_writers_overflow_at))
    ? parsed.evicted_writers_overflow_at
    : 0;
  return { buckets, writers, evictedWriters, evictedWritersOverflowAt };
}

function serializeWriters(
  writers,
  now,
  currentWriterId,
  previousEvicted = new Map(),
  previousOverflowAt = 0,
  { maxMetadataBytes = MAX_WRITER_BYTES + MAX_EVICTED_WRITER_BYTES } = {},
) {
  const entries = [];
  for (const [id, entry] of writers.entries()) {
    if (!Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at))) continue;
    const seq = Number.isSafeInteger(entry?.seq) && entry.seq >= 0 ? entry.seq : 0;
    const rows = [];
    for (const row of entry.counts.values()) {
      if (!keep(now, row.hour) || !Number.isSafeInteger(row.count) || row.count < 1) continue;
      rows.push([row.hour, row.application, row.model, row.phase, row.count]);
    }
    if (!rows.length) continue;
    const serialized = { id, at: entry.at, ...(seq > 0 ? { seq } : {}), rows };
    entries.push({ id, at: entry.at, seq, serialized, bytes: Buffer.byteLength(JSON.stringify(serialized)) });
  }
  entries.sort((a, b) => {
    if (a.id === currentWriterId) return 1;
    if (b.id === currentWriterId) return -1;
    return a.at - b.at;
  });
  const totalMetadataBudget = Math.max(0, maxMetadataBytes);
  const evictedReserve = Math.min(MAX_EVICTED_WRITER_BYTES, Math.floor(totalMetadataBudget / 4));
  const writerBudget = Math.min(MAX_WRITER_BYTES, Math.max(0, totalMetadataBudget - evictedReserve));
  const kept = [];
  const keptIds = new Set();
  const dropped = [];
  let totalBytes = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const nextBytes = totalBytes + (kept.length > 0 ? 1 : 0) + entry.bytes;
    const fitsBudget = kept.length === 0
      ? nextBytes <= totalMetadataBudget
      : nextBytes <= writerBudget;
    if (kept.length >= MAX_WRITERS || !fitsBudget) {
      dropped.push(entry);
      continue;
    }
    kept.push(entry.serialized);
    keptIds.add(entry.id);
    totalBytes = nextBytes;
  }
  const evictedMap = new Map();
  for (const [id, entry] of previousEvicted.entries()) {
    if (keptIds.has(id) || !Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at))) continue;
    const seq = Number.isSafeInteger(entry?.seq) && entry.seq >= 0 ? entry.seq : 0;
    evictedMap.set(id, { at: entry.at, seq });
  }
  for (const entry of dropped) {
    const prev = evictedMap.get(entry.id);
    evictedMap.set(entry.id, {
      at: Math.max(prev?.at || 0, entry.at),
      seq: Math.max(prev?.seq || 0, entry.seq),
    });
  }
  const evictedEntries = [];
  for (const [id, entry] of evictedMap.entries()) {
    const serialized = [id, entry.at, entry.seq];
    evictedEntries.push({ at: entry.at, serialized, bytes: Buffer.byteLength(JSON.stringify(serialized)) });
  }
  evictedEntries.sort((a, b) => a.at - b.at);
  const evictedBudget = Math.min(MAX_EVICTED_WRITER_BYTES, Math.max(0, totalMetadataBudget - totalBytes));
  const keptEvicted = [];
  let evictedBytes = 0;
  let overflowAt = Number.isSafeInteger(previousOverflowAt) && keep(now, hour(previousOverflowAt))
    ? previousOverflowAt
    : 0;
  for (let index = evictedEntries.length - 1; index >= 0; index--) {
    const entry = evictedEntries[index];
    const nextEvictedBytes = evictedBytes + (keptEvicted.length > 0 ? 1 : 0) + entry.bytes;
    if (keptEvicted.length >= MAX_EVICTED_WRITERS || nextEvictedBytes > evictedBudget) {
      if (entry.at > overflowAt) overflowAt = entry.at;
      continue;
    }
    keptEvicted.push(entry.serialized);
    evictedBytes = nextEvictedBytes;
  }
  return {
    writers: kept.reverse(),
    evictedWriters: keptEvicted.reverse(),
    evictedWritersOverflowAt: overflowAt,
  };
}

function coversCounts(onDisk, expected) {
  for (const [key, entry] of expected.entries()) {
    if ((onDisk.get(key)?.count || 0) < entry.count) return false;
  }
  return true;
}

const readOptions = { encoding: "utf8", maxBytes: READ_MAX_BYTES };
const values = buckets => [...buckets.values()].flatMap(group => [...group.values()]);
const prune = (buckets, now) => { for (const key of buckets.keys()) if (!keep(now, key)) buckets.delete(key); };
const pruneConfirmed = (counts, now) => { for (const [key, entry] of counts.entries()) if (!keep(now, entry.hour)) counts.delete(key); };
function phase(details) {
  const attempt = details.attempt_timings?.at(-1);
  if (details.origin === "upstream_http") return "upstream";
  if (details.origin === "upstream_event" || details.origin === "upstream_response" || attempt?.headers_ms != null) return "stream";
  if (attempt?.body_sent_ms != null) return "headers";
  return details.upstream_attempts > 0 ? "send" : "local";
}

export function createFailureHistory({
  file,
  now = Date.now,
  writeFile,
  syncDirectory,
  lockTimeoutMs: defaultLockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
} = {}) {
  const writerId = randomUUID();
  const hasCustomWriteFile = typeof writeFile === "function";
  const hasCustomSyncDirectory = typeof syncDirectory === "function";
  const syncDir = hasCustomSyncDirectory ? syncDirectory : syncDirectoryAsync;
  const persistFile = hasCustomWriteFile
    ? writeFile
    : (target, data, opts) => atomicWriteFile(target, data, { ...opts, syncDirectory: syncDir });
  let buckets = new Map(), saving, cached, clock, dirty = false, needsDirSync = false, writeSeq = 0;
  const emitted = new Map(), confirmed = new Map(), uncertain = new Map(), unconfirmed = new Map();
  if (file) try { buckets = parseState(readBoundedFileSync(file, readOptions), now()).buckets; } catch { /* Optional local history is not required for startup. */ }
  function pruneUncertain(current) {
    for (const [key, entry] of uncertain.entries()) {
      if (!keep(current, entry.hour) || !entry.attempts.length) uncertain.delete(key);
    }
  }
  function clearUncertainThrough(key, count) {
    const record = uncertain.get(key);
    if (!record) return;
    record.attempts = record.attempts.filter(item => item.count > count);
    if (!record.attempts.length) uncertain.delete(key);
  }
  function markConfirmed(counts, current) {
    pruneConfirmed(confirmed, current);
    for (const [key, entry] of counts.entries()) {
      if (!keep(current, entry.hour)) continue;
      const prev = confirmed.get(key)?.count || 0;
      const next = Math.max(prev, entry.count);
      if (next > prev) confirmed.set(key, { hour: entry.hour, count: next });
      clearUncertainThrough(key, next);
    }
  }
  function recordUncertain(counts, attemptAt, attemptSeq) {
    pruneUncertain(attemptAt);
    for (const [key, entry] of counts.entries()) {
      if (!keep(attemptAt, entry.hour)) continue;
      const baseline = Math.max(confirmed.get(key)?.count || 0, unconfirmed.get(key)?.count || 0);
      if (entry.count <= baseline) continue;
      let record = uncertain.get(key);
      if (!record) uncertain.set(key, record = { hour: entry.hour, attempts: [] });
      const last = record.attempts.at(-1);
      if (last && last.count >= entry.count) continue;
      if (last && last.seq === attemptSeq) {
        last.count = Math.max(last.count, entry.count);
      } else {
        record.attempts.push({ count: entry.count, at: attemptAt, seq: attemptSeq, minSeq: attemptSeq });
        if (record.attempts.length > MAX_UNCERTAIN_ATTEMPTS) {
          const [first, second] = record.attempts.splice(0, 2);
          record.attempts.unshift({
            count: Math.max(first.count, second.count),
            at: first.at,
            seq: Math.max(first.seq, second.seq),
            minSeq: Math.min(first.minSeq, second.minSeq),
          });
        }
      }
    }
  }
  function pruneProvenUncommitted(onDiskSeq, current) {
    pruneUncertain(current);
    for (const [key, record] of uncertain.entries()) {
      record.attempts = record.attempts.filter(item => item.seq <= onDiskSeq);
      if (!record.attempts.length) uncertain.delete(key);
    }
  }
  function resolveAbsentReceipt(evictedEntry, overflowAt, readSucceeded, current) {
    pruneUncertain(current);
    pruneConfirmed(unconfirmed, current);
    const evictedSeq = evictedEntry?.seq || 0;
    for (const [key, record] of uncertain.entries()) {
      if (!keep(current, record.hour)) { uncertain.delete(key); continue; }
      let confirmedCount = 0;
      let unconfirmedCount = 0;
      const remaining = [];
      for (const item of record.attempts) {
        if (evictedSeq > 0 && item.seq <= evictedSeq) {
          confirmedCount = Math.max(confirmedCount, item.count);
        } else if ((evictedSeq > 0 && evictedSeq >= item.minSeq) || (overflowAt > 0 && item.at <= overflowAt)) {
          unconfirmedCount = Math.max(unconfirmedCount, item.count);
        } else if (!readSucceeded) {
          remaining.push(item);
        }
      }
      if (confirmedCount > 0) {
        const prev = confirmed.get(key)?.count || 0;
        if (confirmedCount > prev) confirmed.set(key, { hour: record.hour, count: confirmedCount });
      }
      if (unconfirmedCount > confirmedCount) {
        const prev = unconfirmed.get(key)?.count || 0;
        if (unconfirmedCount > prev) unconfirmed.set(key, { hour: record.hour, count: unconfirmedCount });
      }
      if (remaining.length) record.attempts = remaining;
      else uncertain.delete(key);
    }
  }
  function flush(lockTimeoutMs = defaultLockTimeoutMs) {
    if (!file || saving || (!dirty && !needsDirSync)) return saving;
    let failed = false, clearedDirty = false, attemptedPersist = false, verifiedCommitted = false, verifiedUncommitted = false, pendingConfirmed = null, pendingConfirmedAt = 0, pendingAttemptSeq = 0;
    const timeoutMs = Number.isSafeInteger(lockTimeoutMs) && lockTimeoutMs > 0 ? lockTimeoutMs : defaultLockTimeoutMs;
    saving = withFileLock(file + ".lock", async () => {
      if (!dirty && needsDirSync && (!hasCustomWriteFile || hasCustomSyncDirectory)) {
        attemptedPersist = true;
        await syncDir(path.dirname(file));
        needsDirSync = false;
        return true;
      }
      if (dirty) {
        dirty = false;
        clearedDirty = true;
      }
      const current = now();
      prune(emitted, current);
      pruneConfirmed(confirmed, current);
      pruneConfirmed(unconfirmed, current);
      pruneUncertain(current);
      const snapshot = cloneBuckets(emitted);
      let readSucceeded = false;
      let state = { buckets: new Map(), writers: new Map(), evictedWriters: new Map(), evictedWritersOverflowAt: 0 };
      try {
        state = parseState(await readBoundedFile(file, readOptions), current);
        readSucceeded = true;
      } catch (error) {
        if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) {
          // Preserve existing history on transient read errors or oversized files rather than wiping it.
          throw error;
        }
        /* Missing or corrupt JSON starts a fresh bounded projection. */
      }
      const previousEntry = state.writers.get(writerId);
      const previous = previousEntry?.counts || new Map();
      if (previous.size) {
        markConfirmed(previous, current);
        if (readSucceeded) pruneProvenUncommitted(previousEntry.seq || 0, current);
      } else {
        resolveAbsentReceipt(state.evictedWriters.get(writerId), state.evictedWritersOverflowAt, readSucceeded, current);
      }
      const nextCounts = new Map();
      let changed = false;
      for (const row of values(snapshot)) {
        if (!keep(current, row.hour)) continue;
        const key = rowKey(row);
        const prevCount = Math.max(previous.get(key)?.count || 0, confirmed.get(key)?.count || 0, unconfirmed.get(key)?.count || 0);
        const delta = row.count - prevCount;
        if (delta > 0) {
          put(state.buckets, { ...row, count: delta });
          changed = true;
        }
        nextCounts.set(key, {
          hour: row.hour,
          application: row.application,
          model: row.model,
          phase: row.phase,
          count: Math.max(prevCount, row.count),
        });
      }
      if (changed || (needsDirSync && hasCustomWriteFile && !hasCustomSyncDirectory)) {
        const attemptSeq = ++writeSeq;
        if (nextCounts.size) state.writers.set(writerId, { at: current, seq: attemptSeq, counts: nextCounts });
        else state.writers.delete(writerId);
        const rows = values(state.buckets);
        const rowsBytes = Buffer.byteLength(JSON.stringify(rows));
        const maxMetadataBytes = Math.max(
          0,
          MAX_BYTES - BASE_PAYLOAD_OVERHEAD_BYTES - EVICTED_PAYLOAD_OVERHEAD_BYTES - OVERFLOW_PAYLOAD_OVERHEAD_BYTES - rowsBytes,
        );
        const { writers, evictedWriters, evictedWritersOverflowAt } = serializeWriters(
          state.writers,
          current,
          writerId,
          state.evictedWriters,
          state.evictedWritersOverflowAt,
          { maxMetadataBytes },
        );
        const payload = JSON.stringify({
          rows,
          writers,
          ...(evictedWriters.length ? { evicted_writers: evictedWriters } : {}),
          ...(evictedWritersOverflowAt ? { evicted_writers_overflow_at: evictedWritersOverflowAt } : {}),
        });
        attemptedPersist = true;
        pendingConfirmed = nextCounts;
        pendingConfirmedAt = current;
        pendingAttemptSeq = attemptSeq;
        try {
          await persistFile(file, payload, { mode: 0o600, preserveMode: false });
        } catch (error) {
          if (error?.committed === undefined) {
            try {
              const verified = parseState(await readBoundedFile(file, readOptions), current);
              const onDiskEntry = verified.writers.get(writerId);
              const onDisk = onDiskEntry?.counts;
              if (onDisk?.size) {
                markConfirmed(onDisk, current);
                if (coversCounts(onDisk, nextCounts)) verifiedCommitted = true;
                else verifiedUncommitted = true;
              } else {
                verifiedUncommitted = true;
              }
            } catch { /* File missing or unreadable; leave commit state unresolved. */ }
          }
          throw error;
        }
        markConfirmed(nextCounts, current);
        needsDirSync = false;
        return true;
      }
      if (needsDirSync) {
        attemptedPersist = true;
        await syncDir(path.dirname(file));
        needsDirSync = false;
      }
      return true;
    }, { timeoutMs }).catch((error) => {
      failed = true;
      if (error?.committed === true || verifiedCommitted) {
        if (pendingConfirmed) markConfirmed(pendingConfirmed, pendingConfirmedAt);
        needsDirSync = true;
      } else if (error?.committed === false || verifiedUncommitted) {
        if (clearedDirty) dirty = true;
      } else {
        if (clearedDirty) dirty = true;
        if (attemptedPersist) needsDirSync = true;
        if (pendingConfirmed) recordUncertain(pendingConfirmed, pendingConfirmedAt, pendingAttemptSeq);
      }
      return false;
      /* An I/O error cannot delay or fail inference. */
    }).finally(() => {
      saving = undefined;
      if (!failed && (dirty || needsDirSync)) flush();
    });
    return saving;
  }
  return {
    record(details) {
      const at = now(), reason = failureReason(details), row = { hour: hour(at), application: APPS.has(details.application) ? details.application : "api",
        model: modelName(details.model), phase: phase(details), count: 1,
        last: { at, status: httpErrorStatus(details.http_status) ?? httpErrorStatus(details.upstream_http_status),
          request_id: requestId(details.request_id), client_request_id: requestId(details.attempt_timings?.at(-1)?.client_request_id),
          ...(reason ? { reason } : {}) } };
      put(buckets, row);prune(buckets, at);cached = null;
      if (file) { put(emitted, row);prune(emitted, at);dirty = true;flush(); }
    },
    snapshot() {
      const at = now(), current = hour(at);
      if (cached && clock === current) return cached;
      prune(buckets, at);clock = current;
      const groups = new Map();
      for (const row of values(buckets)) {
        const key = groupKey(row), previous = groups.get(key);
        groups.set(key, { application: row.application, model: row.model, phase: row.phase, count: (previous?.count || 0) + row.count,
          last: !previous || row.last.at >= previous.last.at ? row.last : previous.last });
      }
      const all = [...groups.values()].sort((a, b) => b.count - a.count || b.last.at - a.last.at);
      return cached = { from: new Date(clock - (HOURS - 1) * HOUR).toISOString(),
        total: all.reduce((sum, group) => sum + group.count, 0), groups: all.slice(0, 40), omitted: Math.max(0, all.length - 40) };
    },
    async flush({ lockTimeoutMs } = {}) {
      let retried = false;
      while (saving || dirty || needsDirSync) {
        if (saving) {
          const ok = await saving;
          if (!ok) {
            if (retried) break;
            retried = true;
          }
          continue;
        }
        const run = flush(lockTimeoutMs);
        if (!run) break;
        const ok = await run;
        if (!ok) break;
      }
      pruneConfirmed(unconfirmed, now());
      return !saving && !dirty && !needsDirSync && unconfirmed.size === 0;
    },
  };
}
