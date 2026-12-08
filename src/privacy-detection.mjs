import { hash } from "node:crypto";
import { privacyFailure } from "./privacy-model.mjs";
import { validatePrivacyFindings } from "./privacy-findings.mjs";

export const PRIVACY_BATCH_BYTES = 16 * 1024;
const DEFAULT_WARM_GRACE_MS = 45_000;
const LARGE_TEXT_BYTES = 64 * 1024;
const PIECE_BYTES = 32 * 1024;
const PIECE_OVERLAP_BYTES = 4 * 1024;

function splitLargeText(text) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= LARGE_TEXT_BYTES) return null;
  const pieces = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + PIECE_BYTES, bytes.length);
    if (end < bytes.length) {
      const line = bytes.subarray(end - 2048, end).lastIndexOf(10);
      if (line >= 0) end += line + 1 - 2048;
      else while ((bytes[end] & 0xC0) === 0x80) end--;
    }
    pieces.push({ start, text: bytes.toString("utf8", start, end) });
    if (end === bytes.length) break;
    const overlap = end - PIECE_OVERLAP_BYTES;
    const line = bytes.subarray(overlap - 512, overlap).lastIndexOf(10);
    start = line >= 0 ? overlap + line + 1 - 512 : overlap;
    while ((bytes[start] & 0xC0) === 0x80) start++;
  }
  return pieces;
}

function joinFindings(pieces, found) {
  const unique = new Map();
  for (let index = 0; index < pieces.length; index++) {
    const offset = pieces[index].start;
    for (const span of found[index]) {
      const start = span.start + offset, end = span.end + offset;
      const key = JSON.stringify([start, end, span.label]);
      if (!unique.has(key) || unique.get(key).score < span.score) unique.set(key, { ...span, start, end });
    }
  }
  return [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

// Other clients keep whole-text memoization and the native window cache.
export function createPrivacyDetection(model, {
  batchBytes = PRIVACY_BATCH_BYTES, maxCacheBytes = 4 * 1024 * 1024, maxCacheEntries = 5000,
  maxPendingBytes = 16 * 1024 * 1024, maxPendingEntries = 8192, maxConcurrent = 2,
} = {}) {
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1) throw new Error("Invalid privacy batch budget");
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) throw new Error("Invalid privacy concurrency budget");
  const cache = new Map(), flights = new Map(), turns = [], warmTimers = new Set();
  let cacheBytes = 0, pendingBytes = 0, running = 0, closed = false;
  const stats = { submitted_batches: 0, submitted_bytes: 0, cache_hits: 0, shared_hits: 0, skipped_texts: 0, window_evaluations: 0, window_hits: 0, window_shared: 0, cpu_batch_groups: 0, cpu_batch_windows: 0 };
  const copy = value => value.map(span => ({ ...span }));
  const needed = entry => entry.waiters > 0 || entry.warmCount > 0;
  const clearWarmTimers = () => { for (const timer of warmTimers) clearTimeout(timer);warmTimers.clear(); };
  function get(key) {
    const entry = cache.get(key);if (!entry) return undefined;
    cache.delete(key);cache.set(key, entry);stats.cache_hits++;return copy(entry.found);
  }
  function put(key, found) {
    if (closed) return;
    const bytes = Buffer.byteLength(JSON.stringify(found)) + 128;
    if (bytes > 1024 * 1024 || bytes > maxCacheBytes) return;
    const before = cache.get(key);if (before) cacheBytes -= before.bytes;
    cache.delete(key);cache.set(key, { found: copy(found), bytes });cacheBytes += bytes;
    while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
      const oldest = cache.keys().next().value;cacheBytes -= cache.get(oldest).bytes;cache.delete(oldest);
    }
  }
  function finish(entry, found, error) {
    if (entry.done) return;
    if (entry.wait) entry.wait.finishedAt = performance.now();
    entry.done = true;entry.warmCount = 0;entry.text = null;entry.batch = null;entry.plans.clear();
    if (flights.get(entry.key) === entry) { flights.delete(entry.key);pendingBytes -= entry.bytes; }
    if (!flights.size && warmTimers.size) clearWarmTimers();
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
        if (!needed(entry)) { stats.skipped_texts++;finish(entry, null, privacyFailure("cancelled"));turn.at++;continue; }
        if (batch.length && bytes + entry.bytes > batchBytes) break;
        batch.push(entry);bytes += entry.bytes;entry.submitted = true;entry.batch = lease;turn.at++;
        if (entry.wait) entry.wait.startedAt = performance.now();
      }
      if (batch.length) {
        let submitted = false;
        const onSubmitted = () => { if (!submitted) { submitted = true;stats.submitted_batches++;stats.submitted_bytes += bytes; } };
        const input = batch.map(entry => entry.text), result = await model.find(input, {
          isNeeded: () => batch.some(needed), workSignal: lease.controller.signal, onSubmitted,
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
        if (!closed && error.code === "ccdx_privacy_cancelled" && needed(entry)) {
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
  async function find(texts, { signal, createSignal, onPlan, onKey, onWait, keepActiveAfterTimeout, splitLargeTexts = false } = {}) {
    if (closed) throw privacyFailure("engine_unavailable");if (signal?.aborted) throw signal.reason;
    let staged, waiters, assemblies;
    const results = [];let newBytes = 0, waitingBytes = 0;
    const lookup = (text, key, known) => {
      if (known !== undefined) return known;
      staged ??= new Map();waiters ??= new Set();
      let entry = flights.get(key) || staged.get(key);
      if (!entry) {
        entry = Promise.withResolvers();Object.assign(entry, { key, text, bytes: Buffer.byteLength(text), waiters: 0, warmCount: 0, done: false, submitted: false, batch: null, plans: new Set(), nativePlan: null, wait: null });
        staged.set(key, entry);newBytes += entry.bytes;
      } else stats.shared_hits++;
      if (!waiters.has(entry)) waitingBytes += entry.bytes;
      waiters.add(entry);return entry.promise;
    };
    for (const text of texts) {
      const key = hash("sha256", text, "hex"), known = get(key);
      onKey?.(text, key);
      // A UTF-16 code unit encodes to at most three UTF-8 bytes.
      if (known === undefined && splitLargeTexts && text.length > LARGE_TEXT_BYTES / 3) {
        const assembledKey = "joined:" + key, complete = get(assembledKey);
        if (complete !== undefined) { results.push(complete);continue; }
        const pieces = splitLargeText(text);
        if (pieces) {
          const units = pieces.map(piece => {
            const pieceKey = "piece:" + hash("sha256", piece.text, "hex");
            return lookup(piece.text, pieceKey, get(pieceKey));
          });
          (assemblies ??= []).push({ key: assembledKey, index: results.length, pieces, units });
          results.push(null);
          continue;
        }
      }
      results.push(lookup(text, key, known));
    }
    if (pendingBytes + newBytes > maxPendingBytes || flights.size + (staged?.size ?? 0) > maxPendingEntries) throw privacyFailure("busy");
    if (waiters && createSignal) signal = createSignal();
    onPlan?.({ pending_bytes: waitingBytes, new_bytes: newBytes, texts: waiters?.size ?? 0 });
    if (assemblies) for (const { key, index, pieces, units } of assemblies) {
      const join = found => { const spans = joinFindings(pieces, found);put(key, spans);return spans; };
      results[index] = waiters ? Promise.all(units).then(join) : join(units);
    }
    if (!waiters) {
      if (signal) await Promise.resolve();
      if (signal?.aborted) throw signal.reason;
      return results;
    }
    for (const entry of staged.values()) { flights.set(entry.key, entry);pendingBytes += entry.bytes; }
    const startedAt = onWait && performance.now();
    for (const entry of waiters) {
      entry.waiters++;
      if (onPlan) { entry.plans.add(onPlan);if (entry.nativePlan) onPlan(entry.nativePlan); }
      if (onWait && !entry.wait) entry.wait = { startedAt: entry.submitted ? startedAt : null, finishedAt: null };
    }
    const work = Promise.all(results);
    if (staged.size) { turns.push({ entries: [...staged.values()], at: 0 });void pump(); }
    let listener;
    const aborted = new Promise((_, reject) => { listener = () => reject(signal.reason);if (signal?.aborted) listener();else signal?.addEventListener("abort", listener, { once: true }); });
    try { return await (signal ? Promise.race([work, aborted]) : work); }
    finally {
      signal?.removeEventListener("abort", listener);
      const keepActive = keepActiveAfterTimeout && keepActiveAfterTimeout();
      const warmMs = typeof keepActive === "number" && keepActive > 0 ? keepActive : keepActive === true ? DEFAULT_WARM_GRACE_MS : 0;
      let queueMs = 0, engineMs = 0, warming;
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
        if (warmMs > 0 && !entry.done) {
          entry.warmCount++;
          (warming ??= []).push(entry);
        } else if (!keepActive && lease && lease.entries.every(item => !needed(item))) lease.controller.abort(privacyFailure("cancelled"));
      }
      if (warming) {
        const timer = setTimeout(() => {
          warmTimers.delete(timer);
          for (const entry of warming) {
            entry.warmCount = Math.max(0, entry.warmCount - 1);
            if (entry.done || needed(entry)) continue;
            if (!entry.submitted) { stats.skipped_texts++;finish(entry, null, privacyFailure("cancelled")); }
            else if (entry.batch && entry.batch.entries.every(item => !needed(item))) entry.batch.controller.abort(privacyFailure("cancelled"));
          }
        }, warmMs);
        timer.unref?.();
        warmTimers.add(timer);
      }
      onWait?.({ queueMs: Math.round(queueMs), engineMs: Math.round(engineMs) });
    }
  }
  function cancelQueued() {
    clearWarmTimers();
    for (const entry of flights.values()) {
      entry.warmCount = 0;
      if (!entry.submitted) finish(entry, null, privacyFailure("cancelled"));
      else if (entry.batch && entry.batch.entries.every(item => !needed(item))) entry.batch.controller.abort(privacyFailure("cancelled"));
    }
    turns.length = 0;
  }
  return {
    find, cancelQueued,
    snapshot: () => ({ ...stats, cache_entries: cache.size, cache_bytes: cacheBytes, pending_texts: flights.size, pending_bytes: pendingBytes,
      max_cache_bytes: maxCacheBytes, max_pending_bytes: maxPendingBytes, batch_bytes: batchBytes, max_concurrent: maxConcurrent }),
    busy: () => running > 0 || flights.size > 0,
    close() { closed = true;cancelQueued();for (const entry of flights.values()) finish(entry, null, privacyFailure("engine_unavailable"));cache.clear();cacheBytes = 0; },
  };
}
