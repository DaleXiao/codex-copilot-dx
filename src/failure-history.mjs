import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile } from "./atomic-file.mjs";
import { readBoundedFile, readBoundedFileSync } from "./bounded-file.mjs";
import { withFileLock } from "./lock.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";

const HOUR = 3600000, HOURS = 24, PER_HOUR = 32, MAX_BYTES = 512 * 1024, MAX_COMMITTED_BATCHES = 64, DEFAULT_LOCK_TIMEOUT_MS = 1000;
const APPS = new Set(["codex_app", "codex_cli", "codex", "claude_app", "claude_code", "claude", "gemini_app", "api"]);
const PHASES = new Set(["local", "send", "headers", "stream", "upstream", "unknown"]);
export const failureHistoryPath = (home = os.homedir()) => path.join(home, ".local", "share", "codex-copilot-dx", "failure-history.json");
const requestId = value => typeof value === "string" && /^[\da-f-]{36}$/i.test(value) ? value : null;
const modelName = value => typeof value === "string" && /^[\w][\w./:@+-]{0,119}$/.test(value) && redactDiagnosticText(value) === value ? value : "unknown";
const groupKey = value => JSON.stringify([value.application, value.model, value.phase]);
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
  const committed = new Map();
  for (const entry of parsed?.committed_batches || []) {
    const id = requestId(entry?.id);
    if (!id || !Number.isSafeInteger(entry?.at) || !keep(now, hour(entry.at))) continue;
    committed.set(id, entry.at);
  }
  return { buckets, committed };
}

function serializeCommitted(committed, now) {
  return [...committed.entries()]
    .filter(([, at]) => Number.isSafeInteger(at) && keep(now, hour(at)))
    .sort((a, b) => a[1] - b[1])
    .slice(-MAX_COMMITTED_BATCHES)
    .map(([id, at]) => ({ id, at }));
}

const options = { encoding: "utf8", maxBytes: MAX_BYTES };
const values = buckets => [...buckets.values()].flatMap(group => [...group.values()]);
const prune = (buckets, now) => { for (const key of buckets.keys()) if (!keep(now, key)) buckets.delete(key); };
function phase(details) {
  const attempt = details.attempt_timings?.at(-1);
  if (details.origin === "upstream_http") return "upstream";
  if (details.origin === "upstream_event" || details.origin === "upstream_response" || attempt?.headers_ms != null) return "stream";
  if (attempt?.body_sent_ms != null) return "headers";
  return details.upstream_attempts > 0 ? "send" : "local";
}

export function createFailureHistory({ file, now = Date.now, writeFile = atomicWriteFile, lockTimeoutMs: defaultLockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  let buckets = new Map(), pendingBatches = [], saving, cached, clock;
  if (file) try { buckets = parseState(readBoundedFileSync(file, options), now()).buckets; } catch { /* Optional local history is not required for startup. */ }
  function appendPending(row, at) {
    let tail = pendingBatches.at(-1);
    if (!tail || tail.attempted) pendingBatches.push(tail = { id: randomUUID(), buckets: new Map(), attempted: false });
    put(tail.buckets, row);
    prune(tail.buckets, at);
  }
  function requeue(batches) {
    const current = now();
    const kept = [];
    for (const batch of batches) {
      prune(batch.buckets, current);
      if (batch.buckets.size) kept.push(batch);
    }
    if (!kept.length) return;
    pendingBatches = [...kept, ...pendingBatches];
    while (pendingBatches.length > MAX_COMMITTED_BATCHES) {
      const oldest = pendingBatches.shift();
      const target = pendingBatches[0];
      for (const row of values(oldest.buckets)) if (keep(current, row.hour)) put(target.buckets, row);
    }
  }
  function flush(lockTimeoutMs = defaultLockTimeoutMs) {
    if (!file || saving || !pendingBatches.length) return saving;
    const batches = pendingBatches;
    pendingBatches = [];
    for (const batch of batches) batch.attempted = true;
    let failed = false;
    const timeoutMs = Number.isSafeInteger(lockTimeoutMs) && lockTimeoutMs > 0 ? lockTimeoutMs : defaultLockTimeoutMs;
    saving = withFileLock(file + ".lock", async () => {
      const current = now();
      let state = { buckets: new Map(), committed: new Map() };
      try { state = parseState(await readBoundedFile(file, options), current); }
      catch { /* Start a fresh bounded projection on unreadable history. */ }
      let changed = false;
      for (const batch of batches) {
        if (state.committed.has(batch.id)) continue;
        let batchApplied = false;
        for (const row of values(batch.buckets)) {
          if (!keep(current, row.hour)) continue;
          put(state.buckets, row);
          batchApplied = true;
        }
        if (batchApplied) {
          state.committed.set(batch.id, current);
          changed = true;
        }
      }
      if (changed) {
        const committed_batches = serializeCommitted(state.committed, current);
        await writeFile(file, JSON.stringify({ rows: values(state.buckets), committed_batches }), { mode: 0o600, preserveMode: false });
      }
      return true;
    }, { timeoutMs }).catch((error) => {
      if (error?.committed) return true;
      failed = true;
      requeue(batches);
      return false;
      /* An I/O error cannot delay or fail inference. */
    }).finally(() => {
      saving = undefined;
      if (!failed && pendingBatches.length) flush();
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
      if (file) { appendPending(row, at);flush(); }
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
      while (saving || pendingBatches.length) {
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
      return !saving && pendingBatches.length === 0;
    },
  };
}
