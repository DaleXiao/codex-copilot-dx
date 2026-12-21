import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile, syncDirectoryAsync } from "./atomic-file.mjs";
import { readBoundedFile, readBoundedFileSync } from "./bounded-file.mjs";
import { withFileLock } from "./lock.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";

const HOUR = 3600000, HOURS = 24, PER_HOUR = 32, MAX_BYTES = 512 * 1024, MAX_WRITERS = 32, MAX_WRITER_BYTES = 256 * 1024, MAX_UNCERTAIN_ATTEMPTS = 64, DEFAULT_LOCK_TIMEOUT_MS = 1000;
const APPS = new Set(["codex_app", "codex_cli", "codex", "claude_app", "claude_code", "claude", "gemini_app", "api"]);
const PHASES = new Set(["local", "send", "headers", "stream", "upstream", "unknown"]);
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
    put(buckets, { hour: row.hour, application: row.application, model: modelName(row.model), phase: row.phase, count: row.count,
      last: { at: row.last.at, status: Number.isInteger(row.last.status) && row.last.status >= 400 && row.last.status <= 599 ? row.last.status : null,
        request_id: requestId(row.last.request_id), client_request_id: requestId(row.last.client_request_id) } });
  }
  const writers = new Map();
  for (const entry of parsed?.writers || []) {
    const id = requestId(entry?.id);
    if (!id || !Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at)) || !Array.isArray(entry?.rows)) continue;
    const counts = new Map();
    for (const item of entry.rows) {
      if (!Array.isArray(item) || item.length !== 5) continue;
      const [rowHour, application, rawModel, rowPhase, count] = item;
      if (!keep(now, rowHour) || !APPS.has(application) || !PHASES.has(rowPhase) || !Number.isSafeInteger(count) || count < 1) continue;
      const row = { hour: rowHour, application, model: modelName(rawModel), phase: rowPhase, count };
      counts.set(rowKey(row), row);
    }
    if (counts.size) writers.set(id, { at: entry.at, counts });
  }
  const writersEvictedAt = Number.isSafeInteger(parsed?.writers_evicted_at) && keep(now, hour(parsed.writers_evicted_at))
    ? parsed.writers_evicted_at
    : 0;
  return { buckets, writers, writersEvictedAt };
}

function serializeWriters(writers, now, currentWriterId, previousEvictedAt = 0) {
  const entries = [];
  for (const [id, entry] of writers.entries()) {
    if (!Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at))) continue;
    const rows = [];
    for (const row of entry.counts.values()) {
      if (!keep(now, row.hour) || !Number.isSafeInteger(row.count) || row.count < 1) continue;
      rows.push([row.hour, row.application, row.model, row.phase, row.count]);
    }
    if (!rows.length) continue;
    const serialized = { id, at: entry.at, rows };
    entries.push({ id, at: entry.at, serialized, bytes: Buffer.byteLength(JSON.stringify(serialized)) });
  }
  entries.sort((a, b) => {
    if (a.id === currentWriterId) return 1;
    if (b.id === currentWriterId) return -1;
    return a.at - b.at;
  });
  const kept = [];
  let totalBytes = 0;
  let evictedAt = Number.isSafeInteger(previousEvictedAt) && keep(now, hour(previousEvictedAt))
    ? previousEvictedAt
    : 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (kept.length >= MAX_WRITERS || (kept.length > 0 && totalBytes + entry.bytes > MAX_WRITER_BYTES)) {
      if (entry.at > evictedAt) evictedAt = entry.at;
      continue;
    }
    kept.push(entry.serialized);
    totalBytes += entry.bytes;
  }
  return { writers: kept.reverse(), writersEvictedAt: evictedAt };
}

function coversCounts(onDisk, expected) {
  for (const [key, entry] of expected.entries()) {
    if ((onDisk.get(key)?.count || 0) < entry.count) return false;
  }
  return true;
}

const options = { encoding: "utf8", maxBytes: MAX_BYTES };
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
  let buckets = new Map(), saving, cached, clock, dirty = false, needsDirSync = false;
  const emitted = new Map(), confirmed = new Map(), uncertain = new Map();
  if (file) try { buckets = parseState(readBoundedFileSync(file, options), now()).buckets; } catch { /* Optional local history is not required for startup. */ }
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
  function recordUncertain(counts, attemptAt) {
    pruneUncertain(attemptAt);
    for (const [key, entry] of counts.entries()) {
      if (!keep(attemptAt, entry.hour)) continue;
      const confirmedCount = confirmed.get(key)?.count || 0;
      if (entry.count <= confirmedCount) continue;
      let record = uncertain.get(key);
      if (!record) uncertain.set(key, record = { hour: entry.hour, attempts: [] });
      const last = record.attempts.at(-1);
      if (last && last.count >= entry.count) continue;
      if (last && last.at === attemptAt) {
        last.count = Math.max(last.count, entry.count);
      } else {
        record.attempts.push({ count: entry.count, at: attemptAt });
        if (record.attempts.length > MAX_UNCERTAIN_ATTEMPTS) {
          const [first, second] = record.attempts.splice(0, 2);
          record.attempts.unshift({ count: Math.max(first.count, second.count), at: first.at });
        }
      }
    }
  }
  function resolveEvictedUncertain(writersEvictedAt, current) {
    pruneUncertain(current);
    if (!writersEvictedAt) return;
    for (const [key, record] of uncertain.entries()) {
      if (!keep(current, record.hour)) { uncertain.delete(key); continue; }
      let evictedCount = 0;
      const remaining = [];
      for (const item of record.attempts) {
        if (item.at <= writersEvictedAt) evictedCount = Math.max(evictedCount, item.count);
        else remaining.push(item);
      }
      if (evictedCount > 0) {
        const prev = confirmed.get(key)?.count || 0;
        if (evictedCount > prev) confirmed.set(key, { hour: record.hour, count: evictedCount });
      }
      if (remaining.length) record.attempts = remaining;
      else uncertain.delete(key);
    }
  }
  function flush(lockTimeoutMs = defaultLockTimeoutMs) {
    if (!file || saving || (!dirty && !needsDirSync)) return saving;
    let failed = false, clearedDirty = false, attemptedPersist = false, verifiedCommitted = false, pendingConfirmed = null, pendingConfirmedAt = 0;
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
      pruneUncertain(current);
      const snapshot = cloneBuckets(emitted);
      let state = { buckets: new Map(), writers: new Map(), writersEvictedAt: 0 };
      try { state = parseState(await readBoundedFile(file, options), current); }
      catch { /* Start a fresh bounded projection on unreadable history. */ }
      const previous = state.writers.get(writerId)?.counts || new Map();
      if (previous.size) markConfirmed(previous, current);
      else resolveEvictedUncertain(state.writersEvictedAt, current);
      const nextCounts = new Map();
      let changed = false;
      for (const row of values(snapshot)) {
        if (!keep(current, row.hour)) continue;
        const key = rowKey(row);
        const prevCount = Math.max(previous.get(key)?.count || 0, confirmed.get(key)?.count || 0);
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
        if (nextCounts.size) state.writers.set(writerId, { at: current, counts: nextCounts });
        else state.writers.delete(writerId);
        const { writers, writersEvictedAt } = serializeWriters(state.writers, current, writerId, state.writersEvictedAt);
        const payload = JSON.stringify({
          rows: values(state.buckets),
          writers,
          ...(writersEvictedAt ? { writers_evicted_at: writersEvictedAt } : {}),
        });
        attemptedPersist = true;
        pendingConfirmed = nextCounts;
        pendingConfirmedAt = current;
        try {
          await persistFile(file, payload, { mode: 0o600, preserveMode: false });
        } catch (error) {
          if (error?.committed === undefined) {
            try {
              const verified = parseState(await readBoundedFile(file, options), current);
              const onDisk = verified.writers.get(writerId)?.counts;
              if (onDisk?.size) {
                markConfirmed(onDisk, current);
                if (coversCounts(onDisk, nextCounts)) verifiedCommitted = true;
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
      } else if (error?.committed === false) {
        if (clearedDirty) dirty = true;
      } else {
        if (clearedDirty) dirty = true;
        if (attemptedPersist) needsDirSync = true;
        if (pendingConfirmed) recordUncertain(pendingConfirmed, pendingConfirmedAt);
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
      const at = now(), row = { hour: hour(at), application: APPS.has(details.application) ? details.application : "api",
        model: modelName(details.model), phase: phase(details), count: 1,
        last: { at, status: Number.isInteger(details.http_status) && details.http_status >= 400 ? details.http_status : null,
          request_id: requestId(details.request_id), client_request_id: requestId(details.attempt_timings?.at(-1)?.client_request_id) } };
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
      return !saving && !dirty && !needsDirSync;
    },
  };
}
