import fs from "node:fs";
import path from "node:path";
import { hash, randomUUID } from "node:crypto";
import { privacyFailure } from "./privacy-model.mjs";
import { validatePrivacyFindings } from "./privacy-findings.mjs";

export const PRIVACY_BATCH_BYTES = 16 * 1024;
export const PRIVACY_PIECE_THRESHOLD_BYTES = 64 * 1024;
export const PRIVACY_PIECE_BYTES = 32 * 1024;
export const PRIVACY_PIECE_OVERLAP_BYTES = 512;

function snapUtf8Start(buf, pos) {
  while (pos < buf.length && (buf[pos] & 0xc0) === 0x80) pos++;
  return pos;
}
function snapUtf8End(buf, target, minPos) {
  let end = Math.min(target, buf.length);
  if (end >= buf.length) return buf.length;
  const floor = Math.max(minPos, end - 2048);
  for (let i = end - 1; i >= floor; i--) {
    if (buf[i] === 0x0a) return i + 1;
  }
  while (end > minPos && (buf[end] & 0xc0) === 0x80) end--;
  return end;
}
export function splitPrivacyPieces(text, {
  thresholdBytes = PRIVACY_PIECE_THRESHOLD_BYTES,
  pieceBytes = PRIVACY_PIECE_BYTES,
  overlapBytes = PRIVACY_PIECE_OVERLAP_BYTES,
} = {}) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= thresholdBytes) return null;
  const pieces = [];
  let start = 0;
  while (start < buf.length) {
    const minEnd = Math.min(buf.length, start + Math.max(1, Math.floor(pieceBytes / 2)));
    const end = snapUtf8End(buf, start + pieceBytes, minEnd);
    pieces.push({ byteOffset: start, text: buf.subarray(start, end).toString("utf8") });
    if (end >= buf.length) break;
    let next = Math.max(start + 1, end - overlapBytes);
    const searchFloor = Math.max(start + 1, next - 256);
    let snapped = -1;
    for (let i = next; i >= searchFloor; i--) {
      if (buf[i - 1] === 0x0a) { snapped = i;break; }
    }
    start = snapped > start && snapped < end ? snapped : snapUtf8Start(buf, next);
    if (start >= end) start = end;
  }
  return pieces.length > 1 ? pieces : null;
}
function mergePieceFindings(pieces, pieceResults) {
  const best = new Map();
  for (let i = 0; i < pieces.length; i++) {
    const offset = pieces[i].byteOffset;
    for (const span of pieceResults[i] || []) {
      const start = span.start + offset, end = span.end + offset;
      const key = `${start}:${end}:${span.label}`;
      const prev = best.get(key);
      if (!prev || span.score > prev.score) best.set(key, { start, end, label: span.label, score: span.score });
    }
  }
  return [...best.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

// Whole-text memoization remains compatible with older components. Oversized
// prompts split into line-aligned overlapping pieces cached independently (and
// optionally persisted by SHA-256 hash without plaintext) so retries and
// restarts reuse completed progress.
export function createPrivacyDetection(model, {
  batchBytes = PRIVACY_BATCH_BYTES, maxCacheBytes = 4 * 1024 * 1024, maxCacheEntries = 5000,
  maxPendingBytes = 16 * 1024 * 1024, maxPendingEntries = 8192, maxConcurrent = 2,
  pieceThresholdBytes = PRIVACY_PIECE_THRESHOLD_BYTES, pieceBytes = PRIVACY_PIECE_BYTES, pieceOverlapBytes = PRIVACY_PIECE_OVERLAP_BYTES,
  cacheFile = null, cacheSaveDelayMs = 1500,
} = {}) {
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1) throw new Error("Invalid privacy batch budget");
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) throw new Error("Invalid privacy concurrency budget");
  const cache = new Map(), flights = new Map(), turns = [];
  let cacheBytes = 0, pendingBytes = 0, running = 0, closed = false, cacheLoaded = false, cacheDirty = false, saveTimer = null;
  const stats = { submitted_batches: 0, submitted_bytes: 0, cache_hits: 0, shared_hits: 0, skipped_texts: 0, window_evaluations: 0, window_hits: 0, window_shared: 0, cpu_batch_groups: 0, cpu_batch_windows: 0 };
  const copy = value => value.map(span => ({ ...span }));
  function insertCache(key, found) {
    const bytes = Buffer.byteLength(JSON.stringify(found)) + 128;
    if (bytes > 1024 * 1024 || bytes > maxCacheBytes) return false;
    const before = cache.get(key);if (before) cacheBytes -= before.bytes;
    cache.delete(key);cache.set(key, { found: copy(found), bytes });cacheBytes += bytes;
    while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
      const oldest = cache.keys().next().value;cacheBytes -= cache.get(oldest).bytes;cache.delete(oldest);
    }
    return true;
  }
  function loadDiskCache() {
    if (cacheLoaded || !cacheFile) return;
    cacheLoaded = true;
    try {
      const stat = fs.statSync(cacheFile, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0 || stat.size > Math.max(maxCacheBytes * 2, 1024 * 1024)) return;
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (parsed?.v !== 1 || !Array.isArray(parsed.entries)) return;
      for (const item of parsed.entries) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || !/^[a-f0-9]{64}$/.test(item[0]) || !Array.isArray(item[1])) continue;
        const found = [];
        let valid = true;
        for (const raw of item[1]) {
          if (!Array.isArray(raw) || raw.length !== 4 || !Number.isSafeInteger(raw[0]) || !Number.isSafeInteger(raw[1])
            || raw[0] < 0 || raw[1] <= raw[0] || typeof raw[2] !== "string" || !raw[2] || typeof raw[3] !== "number" || !Number.isFinite(raw[3])) { valid = false;break; }
          found.push({ start: raw[0], end: raw[1], label: raw[2], score: raw[3] });
        }
        if (valid) insertCache(item[0], found);
      }
    } catch { /* Missing or unreadable disk cache starts cold safely. */ }
  }
  function saveDiskCache() {
    if (!cacheFile || !cacheDirty || !cache.size) return;
    cacheDirty = false;
    try {
      const dir = path.dirname(cacheFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const entries = [];
      for (const [key, entry] of cache) {
        entries.push([key, entry.found.map(s => [s.start, s.end, s.label, s.score])]);
      }
      const temp = `${cacheFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify({ v: 1, entries }), { mode: 0o600, flag: "wx" });
        fs.renameSync(temp, cacheFile);
      } catch {
        try { fs.rmSync(temp, { force: true }); } catch {}
      }
    } catch { /* Persistence is best-effort and never blocks inference. */ }
  }
  function scheduleSave() {
    if (!cacheFile || closed) return;
    cacheDirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null;saveDiskCache(); }, cacheSaveDelayMs);
    saveTimer.unref?.();
  }
  function get(key) {
    const entry = cache.get(key);if (!entry) return undefined;
    cache.delete(key);cache.set(key, entry);stats.cache_hits++;return copy(entry.found);
  }
  function put(key, found) {
    if (closed) return;
    if (insertCache(key, found)) scheduleSave();
  }
  function finish(entry, found, error) {
    if (entry.done) return;
    if (entry.wait) entry.wait.finishedAt = performance.now();
    entry.done = true;entry.text = null;entry.batch = null;entry.plans.clear();
    if (flights.get(entry.key) === entry) { flights.delete(entry.key);pendingBytes -= entry.bytes; }
    if (error) entry.reject(error);else entry.resolve(found);
  }
  async function pump() {
    if (running >= maxConcurrent || closed || !turns.length) return;
    running++;const turn = turns.shift(), batch = [];let bytes = 0;
    const lease = { controller: new AbortController(), entries: batch };
    try {
      while (turn.at < turn.entries.length && batch.length < 64) {
        const entry = turn.entries[turn.at];
        if (entry.done) { turn.at++;continue; }
        if (!entry.waiters) { stats.skipped_texts++;finish(entry, null, privacyFailure("cancelled"));turn.at++;continue; }
        if (batch.length && bytes + entry.bytes > batchBytes) break;
        batch.push(entry);bytes += entry.bytes;entry.submitted = true;entry.batch = lease;turn.at++;
        if (entry.wait) entry.wait.startedAt = performance.now();
      }
      if (batch.length) {
        let submitted = false;
        const onSubmitted = () => { if (!submitted) { submitted = true;stats.submitted_batches++;stats.submitted_bytes += bytes; } };
        const input = batch.map(entry => entry.text), result = await model.find(input, {
          isNeeded: () => batch.some(entry => entry.waiters > 0), workSignal: lease.controller.signal, onSubmitted,
          onWindowWork(work) { stats.window_evaluations += work.evaluated || 0;stats.window_hits += work.hits || 0;stats.window_shared += work.shared || 0;stats.cpu_batch_groups += work.cpu_batch_groups || 0;stats.cpu_batch_windows += work.cpu_batch_windows || 0; },
          onPlan(plan) {
            const entry = batch[plan.text_index];if (!entry || entry.done) return;
            entry.nativePlan = { pending_windows: plan.pending_windows, total_windows: plan.total_windows };
            for (const notify of entry.plans) notify(entry.nativePlan);
          },
        });
        onSubmitted();const found = validatePrivacyFindings(input, result);
        for (let index = 0; index < batch.length; index++) { put(batch[index].key, found[index]);finish(batch[index], found[index]); }
      }
    } catch (error) {
      for (const entry of batch.length ? batch : turn.entries) {
        // A new waiter that joined a canceling native job resumes only after
        // physical acknowledgement; completed native windows remain reusable.
        if (!closed && error.code === "ccdx_privacy_cancelled" && entry.waiters > 0) {
          entry.submitted = false;entry.batch = null;
          if (entry.wait) entry.wait.startedAt = null;
          turn.entries.push(entry);
        } else finish(entry, null, error);
      }
    } finally {
      running--;
      if (!closed && turn.at < turn.entries.length) turns.push(turn);
      if (!closed && turns.length) setImmediate(() => { for (let worker = running; worker < maxConcurrent && turns.length; worker++) void pump(); });
    }
  }
  async function find(texts, { signal, createSignal, onPlan, onKey, onWait, keepRunningOnAbort } = {}) {
    if (closed) throw privacyFailure("engine_unavailable");if (signal?.aborted) throw signal.reason;
    loadDiskCache();
    let staged, waiters;
    const results = [], assembly = [];let newBytes = 0, waitingBytes = 0;
    const queueUnit = (unitText, key) => {
      const known = get(key);
      if (known !== undefined) return known;
      staged ??= new Map();waiters ??= new Set();
      let entry = flights.get(key) || staged.get(key);
      if (!entry) {
        entry = Promise.withResolvers();Object.assign(entry, { key, text: unitText, bytes: Buffer.byteLength(unitText), waiters: 0, done: false, submitted: false, batch: null, plans: new Set(), nativePlan: null, wait: null });
        staged.set(key, entry);newBytes += entry.bytes;
      } else stats.shared_hits++;
      if (!waiters.has(entry)) waitingBytes += entry.bytes;
      waiters.add(entry);return entry.promise;
    };
    for (const text of texts) {
      const key = hash("sha256", text, "hex");
      onKey?.(text, key);
      const known = get(key);
      if (known !== undefined) { results.push(known);continue; }
      const pieces = splitPrivacyPieces(text, { thresholdBytes: pieceThresholdBytes, pieceBytes, overlapBytes: pieceOverlapBytes });
      if (pieces) {
        const piecePromises = pieces.map(piece => queueUnit(piece.text, hash("sha256", piece.text, "hex")));
        const index = results.length;
        results.push(Promise.all(piecePromises));
        assembly.push({ index, pieces });
      } else {
        results.push(queueUnit(text, key));
      }
    }
    if (pendingBytes + newBytes > maxPendingBytes || flights.size + (staged?.size ?? 0) > maxPendingEntries) throw privacyFailure("busy");
    if (waiters && createSignal) signal = createSignal();
    onPlan?.({ pending_bytes: waitingBytes, new_bytes: newBytes, texts: waiters?.size ?? 0 });
    if (!waiters) {
      if (signal) await Promise.resolve();
      if (signal?.aborted) throw signal.reason;
      const settled = await Promise.all(results);
      for (const item of assembly) settled[item.index] = mergePieceFindings(item.pieces, settled[item.index]);
      return settled;
    }
    for (const entry of staged.values()) { flights.set(entry.key, entry);pendingBytes += entry.bytes; }
    const startedAt = onWait && performance.now();
    for (const entry of waiters) {
      entry.waiters++;
      if (onPlan) { entry.plans.add(onPlan);if (entry.nativePlan) onPlan(entry.nativePlan); }
      if (onWait && !entry.wait) entry.wait = { startedAt: entry.submitted ? startedAt : null, finishedAt: null };
    }
    const work = Promise.all(results).then(settled => {
      for (const item of assembly) settled[item.index] = mergePieceFindings(item.pieces, settled[item.index]);
      return settled;
    });
    work.catch(() => {});
    if (staged.size) { turns.push({ entries: [...staged.values()], at: 0 });void pump(); }
    let listener;
    const aborted = new Promise((_, reject) => { listener = () => reject(signal.reason);if (signal?.aborted) listener();else signal?.addEventListener("abort", listener, { once: true }); });
    try { return await (signal ? Promise.race([work, aborted]) : work); }
    finally {
      signal?.removeEventListener("abort", listener);
      const keepActive = Boolean(keepRunningOnAbort?.());
      let queueMs = 0, engineMs = 0;
      const now = onWait && performance.now();
      for (const entry of waiters) {
        if (onWait) {
          const finished = entry.wait.finishedAt ?? now;
          const started = Math.max(startedAt, entry.wait.startedAt ?? finished);
          queueMs = Math.max(queueMs, started - startedAt);
          engineMs = Math.max(engineMs, finished - started);
        }
        if (onPlan) entry.plans.delete(onPlan);
        entry.waiters--;const lease = entry.batch;
        if (!keepActive && lease && lease.entries.every(item => !item.waiters)) lease.controller.abort(privacyFailure("cancelled"));
      }
      onWait?.({ queueMs: Math.round(queueMs), engineMs: Math.round(engineMs) });
    }
  }
  function cancelQueued() {
    for (const entry of flights.values()) if (!entry.submitted) finish(entry, null, privacyFailure("cancelled"));turns.length = 0;
  }
  return {
    find, cancelQueued,
    flushCache: saveDiskCache,
    snapshot: () => ({ ...stats, cache_entries: cache.size, cache_bytes: cacheBytes, pending_texts: flights.size, pending_bytes: pendingBytes,
      max_cache_bytes: maxCacheBytes, max_pending_bytes: maxPendingBytes, batch_bytes: batchBytes, max_concurrent: maxConcurrent }),
    busy: () => running > 0 || flights.size > 0,
    close() {
      if (saveTimer) { clearTimeout(saveTimer);saveTimer = null; }
      saveDiskCache();
      closed = true;cancelQueued();for (const entry of flights.values()) finish(entry, null, privacyFailure("engine_unavailable"));cache.clear();cacheBytes = 0;
    },
  };
}
