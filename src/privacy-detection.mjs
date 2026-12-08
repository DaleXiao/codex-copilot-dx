import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { hash, randomUUID } from "node:crypto";
import { privacyFailure, PRIVACY_MODEL_REVISION } from "./privacy-model.mjs";
import { validatePrivacyFindings } from "./privacy-findings.mjs";

export const PRIVACY_BATCH_BYTES = 16 * 1024;
const DEFAULT_WARM_GRACE_MS = 45_000;
const DEFAULT_MAX_WARM_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_WARM_REQUESTS = 4;
const DEFAULT_SAVE_DEBOUNCE_MS = 2_000;
const DISK_CACHE_VERSION = 1;
const CACHE_KEY_PATTERN = /^(?:(?:piece|joined):)?[a-f0-9]{64}$/;
const LABEL_PATTERN = /^[a-z_]{1,32}$/;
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
      const key = `${start}:${end}:${span.label}`;
      if (!unique.has(key) || unique.get(key).score < span.score) unique.set(key, { ...span, start, end });
    }
  }
  return [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

// Other clients keep whole-text memoization and the native window cache.
export function createPrivacyDetection(model, {
  batchBytes = PRIVACY_BATCH_BYTES, maxCacheBytes = 4 * 1024 * 1024, maxCacheEntries = 5000,
  maxPendingBytes = 16 * 1024 * 1024, maxPendingEntries = 8192, maxConcurrent = 2,
  maxWarmBytes = Math.min(DEFAULT_MAX_WARM_BYTES, maxPendingBytes), maxWarmRequests = DEFAULT_MAX_WARM_REQUESTS,
  cacheFile = null, cacheRevision = PRIVACY_MODEL_REVISION, saveDebounceMs = DEFAULT_SAVE_DEBOUNCE_MS,
} = {}) {
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1) throw new Error("Invalid privacy batch budget");
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) throw new Error("Invalid privacy concurrency budget");
  if (!Number.isSafeInteger(maxWarmBytes) || maxWarmBytes < 0) throw new Error("Invalid privacy warm byte budget");
  if (!Number.isSafeInteger(maxWarmRequests) || maxWarmRequests < 0) throw new Error("Invalid privacy warm request budget");
  const cache = new Map(), flights = new Map(), turns = [], warmingRequests = new Set();
  let cacheBytes = 0, pendingBytes = 0, running = 0, closed = false;
  let diskLoaded = !cacheFile, dirty = false, saveTimer = null, diskWrite = null, resave = false, diskGeneration = 0;
  const stats = { submitted_batches: 0, submitted_bytes: 0, cache_hits: 0, shared_hits: 0, skipped_texts: 0, evicted_warm_requests: 0, disk_cache_loaded: 0, window_evaluations: 0, window_hits: 0, window_shared: 0, cpu_batch_groups: 0, cpu_batch_windows: 0 };
  const copy = value => value.length ? value.map(span => ({ ...span })) : [];
  const needed = entry => entry.waiters > 0 || Boolean(entry.warming?.size);
  const currentWarmBytes = () => {
    let total = 0;
    for (const entry of flights.values()) if (!entry.done && entry.waiters === 0 && entry.warming?.size) total += entry.bytes;
    return total;
  };
  function ensureDiskCacheLoaded() {
    if (diskLoaded || !cacheFile) return;
    diskLoaded = true;
    try {
      const stat = fsSync.statSync(cacheFile, { throwIfNoEntry: false });
      const maxDiskBytes = Math.max(maxCacheBytes * 2, 8 * 1024 * 1024);
      if (!stat || !stat.isFile() || stat.size === 0 || stat.size > maxDiskBytes) return;
      const parsed = JSON.parse(fsSync.readFileSync(cacheFile, "utf8"));
      if (!parsed || parsed.version !== DISK_CACHE_VERSION || parsed.model_revision !== cacheRevision || !Array.isArray(parsed.entries)) return;
      for (const row of parsed.entries) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const [key, rawSpans] = row;
        if (typeof key !== "string" || !CACHE_KEY_PATTERN.test(key) || !Array.isArray(rawSpans) || cache.has(key)) continue;
        const spans = [];
        let valid = true;
        for (const tuple of rawSpans) {
          if (!Array.isArray(tuple) || tuple.length !== 4) { valid = false;break; }
          const [start, end, label, score] = tuple;
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start
            || typeof label !== "string" || !LABEL_PATTERN.test(label) || !Number.isFinite(score) || score < 0 || score > 1) { valid = false;break; }
          spans.push({ start, end, label, score });
        }
        if (!valid) continue;
        const bytes = spans.length ? Buffer.byteLength(JSON.stringify(spans)) + 128 : 130;
        if (bytes > 1024 * 1024 || bytes > maxCacheBytes) continue;
        cache.set(key, { found: spans, bytes, fromDisk: true });
        cacheBytes += bytes;
        stats.disk_cache_loaded++;
        while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
          const oldest = cache.keys().next().value;cacheBytes -= cache.get(oldest).bytes;cache.delete(oldest);
        }
      }
    } catch { /* Corrupt or unreadable cache files never block detection. */ }
  }
  function serializeDiskCache() {
    const entries = [];
    for (const [key, value] of cache) entries.push([key, value.found.map(span => [span.start, span.end, span.label, span.score])]);
    return JSON.stringify({ version: DISK_CACHE_VERSION, model_revision: cacheRevision, entries });
  }
  function flushDiskCache() {
    if (!cacheFile) return Promise.resolve();
    if (diskWrite) { if (dirty) resave = true;return diskWrite; }
    if (!dirty) return Promise.resolve();
    dirty = false;
    const gen = diskGeneration, payload = serializeDiskCache();
    diskWrite = (async () => {
      const temp = `${cacheFile}.${randomUUID()}`;
      try {
        if (gen !== diskGeneration) return;
        await fs.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, payload, { mode: 0o600, flag: "wx" });
        if (gen !== diskGeneration) return;
        await fs.rename(temp, cacheFile);
      } catch { /* Disk persistence is best-effort and never breaks detection. */ }
      finally {
        await fs.rm(temp, { force: true }).catch(() => {});
        diskWrite = null;
        if (resave && dirty && !closed && gen === diskGeneration) { resave = false;void flushDiskCache(); }
        else resave = false;
      }
    })();
    return diskWrite;
  }
  function writeDiskCacheSync() {
    if (!cacheFile || !dirty || diskWrite) return;
    dirty = false;
    const temp = `${cacheFile}.${randomUUID()}`;
    try {
      fsSync.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      fsSync.writeFileSync(temp, serializeDiskCache(), { mode: 0o600, flag: "wx" });
      fsSync.renameSync(temp, cacheFile);
    } catch { /* Best-effort shutdown flush. */ }
    finally { try { fsSync.rmSync(temp, { force: true }); } catch {} }
  }
  function scheduleDiskSave() {
    if (closed || !cacheFile || saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null;void flushDiskCache(); }, saveDebounceMs);
    saveTimer.unref?.();
  }
  function clearWarming(request, cancel) {
    clearTimeout(request.timer);
    request.unsubscribe?.();
    warmingRequests.delete(request);
    for (const entry of request.entries) {
      entry.warming.delete(request);
      if (!cancel || entry.done || needed(entry)) continue;
      if (!entry.submitted) { stats.skipped_texts++;finish(entry, null, privacyFailure("cancelled")); }
      else if (entry.batch?.entries.every(item => !needed(item))) entry.batch.controller.abort(privacyFailure("cancelled"));
    }
    request.entries.clear();
  }
  function get(key, text) {
    const entry = cache.get(key);if (!entry) return undefined;
    if (entry.fromDisk) {
      if (typeof text === "string") {
        try { validatePrivacyFindings([text], [entry.found]); }
        catch { cacheBytes -= entry.bytes;cache.delete(key);return undefined; }
      }
      entry.fromDisk = false;
    }
    cache.delete(key);cache.set(key, entry);stats.cache_hits++;return copy(entry.found);
  }
  function put(key, found) {
    if (closed) return;
    const bytes = found.length ? Buffer.byteLength(JSON.stringify(found)) + 128 : 130;
    if (bytes > 1024 * 1024 || bytes > maxCacheBytes) return;
    const before = cache.get(key);if (before) cacheBytes -= before.bytes;
    cache.delete(key);cache.set(key, { found: copy(found), bytes, fromDisk: false });cacheBytes += bytes;
    while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
      const oldest = cache.keys().next().value;cacheBytes -= cache.get(oldest).bytes;cache.delete(oldest);
    }
    if (cacheFile) { dirty = true;scheduleDiskSave(); }
  }
  function finish(entry, found, error) {
    if (entry.done) return;
    if (entry.wait) entry.wait.finishedAt = performance.now();
    entry.done = true;entry.result = error ? null : found;entry.error = error || null;entry.text = null;entry.batch = null;entry.plans.clear();
    if (entry.warming) for (const request of entry.warming) {
      request.entries.delete(entry);
      if (!request.entries.size) clearWarming(request, false);
    }
    entry.warming?.clear();
    if (flights.get(entry.key) === entry) { flights.delete(entry.key);pendingBytes -= entry.bytes; }
    if (error) entry.reject(error);else entry.resolve(found);
  }
  function pickNextTurn() {
    let write = 0;
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      while (turn.at < turn.entries.length) {
        const head = turn.entries[turn.at];
        if (head.done) { turn.at++;continue; }
        if (!needed(head)) { stats.skipped_texts++;finish(head, null, privacyFailure("cancelled"));turn.at++;continue; }
        break;
      }
      if (turn.at < turn.entries.length) turns[write++] = turn;
    }
    turns.length = write;
    let bestIndex = -1, bestTier = Infinity, bestBytes = Infinity;
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      let hasForeground = false, hasWarming = false, fgBytes = 0, warmBytes = 0;
      for (let j = turn.at; j < turn.entries.length; j++) {
        const entry = turn.entries[j];
        if (entry.done) continue;
        if (entry.waiters > 0) { hasForeground = true;fgBytes += entry.bytes; }
        else if (entry.warming?.size) { hasWarming = true;warmBytes += entry.bytes; }
      }
      if (!hasForeground && !hasWarming) continue;
      const tier = hasForeground ? 0 : 1;
      const remaining = tier === 0 ? fgBytes : warmBytes;
      if (tier < bestTier || (tier === bestTier && remaining < bestBytes)) {
        bestTier = tier;bestBytes = remaining;bestIndex = i;
      }
    }
    if (bestIndex < 0) return null;
    return turns.splice(bestIndex, 1)[0];
  }
  async function pump() {
    if (running >= maxConcurrent || closed || !turns.length) return;
    const turn = pickNextTurn();
    if (!turn) return;
    running++;const batch = [];let bytes = 0;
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
  async function find(texts, { signal, createSignal, onPlan, onKey, onWait, keepActiveAfterTimeout, subscribeWarmCancel, splitLargeTexts = false, newestFirst = false, allowPartial = false, onPartial } = {}) {
    if (closed) throw privacyFailure("engine_unavailable");if (signal?.aborted) throw signal.reason;
    const callerSignal = signal;
    ensureDiskCacheLoaded();
    let staged, waiters, assemblies;
    const results = [], slots = allowPartial ? [] : null;let newBytes = 0, waitingBytes = 0;
    const lookup = (text, key, known) => {
      if (known !== undefined) return { value: known, entry: null };
      staged ??= new Map();waiters ??= new Set();
      let entry = flights.get(key) || staged.get(key);
      if (!entry) {
        entry = Promise.withResolvers();entry.promise.catch(() => {});
        Object.assign(entry, { key, text, bytes: Buffer.byteLength(text), waiters: 0, done: false, result: null, error: null, submitted: false, batch: null, plans: new Set(), nativePlan: null, wait: null });
        staged.set(key, entry);newBytes += entry.bytes;
      } else stats.shared_hits++;
      if (!waiters.has(entry)) waitingBytes += entry.bytes;
      waiters.add(entry);return { value: entry.promise, entry };
    };
    const buildPartial = (reason, errorCode) => {
      let checkedTexts = 0, fallbackTexts = 0;
      const partial = slots.map(slot => {
        if (slot.kind === "cached") { checkedTexts++;return slot.value; }
        if (slot.kind === "entry") {
          if (slot.entry.done && !slot.entry.error) { checkedTexts++;return copy(slot.entry.result); }
          fallbackTexts++;return [];
        }
        let allDone = true;
        const pieceFound = slot.items.map(item => {
          if (item.kind === "cached") return item.value;
          if (item.entry.done && !item.entry.error) return copy(item.entry.result);
          allDone = false;return [];
        });
        const joined = joinFindings(slot.pieces, pieceFound);
        if (allDone) { checkedTexts++;put(slot.key, joined); }
        else fallbackTexts++;
        return joined;
      });
      onPartial?.({ state: checkedTexts > 0 ? "partial" : "rules_only", reason, error_code: errorCode,
        checked_texts: checkedTexts, fallback_texts: fallbackTexts, total_texts: texts.length });
      return partial;
    };
    for (const text of texts) {
      const key = hash("sha256", text, "hex"), known = get(key, text);
      onKey?.(text, key);
      // A UTF-16 code unit encodes to at most three UTF-8 bytes.
      if (known === undefined && splitLargeTexts && text.length > LARGE_TEXT_BYTES / 3) {
        const assembledKey = "joined:" + key, complete = get(assembledKey, text);
        if (complete !== undefined) { results.push(complete);slots?.push({ kind: "cached", value: complete });continue; }
        const pieces = splitLargeText(text);
        if (pieces) {
          const pieceLookups = pieces.map(piece => {
            const pieceKey = "piece:" + hash("sha256", piece.text, "hex");
            return lookup(piece.text, pieceKey, get(pieceKey, piece.text));
          });
          (assemblies ??= []).push({ key: assembledKey, index: results.length, pieces, units: pieceLookups.map(item => item.value) });
          slots?.push({ kind: "assembly", key: assembledKey, pieces, items: pieceLookups.map(item => item.entry ? { kind: "entry", entry: item.entry } : { kind: "cached", value: item.value }) });
          results.push(null);
          continue;
        }
      }
      const item = lookup(text, key, known);
      results.push(item.value);
      slots?.push(item.entry ? { kind: "entry", entry: item.entry } : { kind: "cached", value: item.value });
    }
    if (pendingBytes + newBytes > maxPendingBytes || flights.size + (staged?.size ?? 0) > maxPendingEntries) {
      if (allowPartial) return buildPartial("busy", "ccdx_privacy_busy");
      throw privacyFailure("busy");
    }
    if (waiters && createSignal) signal = createSignal();
    onPlan?.({ pending_bytes: waitingBytes, new_bytes: newBytes, texts: waiters?.size ?? 0 });
    if (assemblies) for (const { key, index, pieces, units } of assemblies) {
      const join = found => { const spans = joinFindings(pieces, found);put(key, spans);return spans; };
      if (waiters) { const assembled = Promise.all(units).then(join);assembled.catch(() => {});results[index] = assembled; }
      else results[index] = join(units);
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
    const work = Promise.all(results);work.catch(() => {});
    if (staged.size) {
      const entries = [...staged.values()];
      if (newestFirst) entries.reverse();
      turns.push({ entries, at: 0 });void pump();
    }
    let listener;
    const aborted = new Promise((_, reject) => { listener = () => reject(signal.reason);if (signal?.aborted) listener();else signal?.addEventListener("abort", listener, { once: true }); });
    aborted.catch(() => {});
    try { return await (signal ? Promise.race([work, aborted]) : work); }
    catch (error) {
      if (!allowPartial || closed || callerSignal?.aborted) throw error;
      if (signal?.aborted) return buildPartial("timeout", "ccdx_privacy_check_timeout");
      const code = /^ccdx_privacy_[a-z_]+$/.test(error?.code || "") ? error.code : "ccdx_privacy_unavailable";
      return buildPartial("engine_error", code);
    }
    finally {
      signal?.removeEventListener("abort", listener);
      const keepActive = !closed && keepActiveAfterTimeout && keepActiveAfterTimeout();
      const warmMs = typeof keepActive === "number" && keepActive > 0 ? keepActive : keepActive === true ? DEFAULT_WARM_GRACE_MS : 0;
      const allowWarm = warmMs > 0 && maxWarmBytes > 0 && maxWarmRequests > 0;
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
        if (allowWarm && !entry.done) {
          warming ??= { entries: new Set() };
          warming.entries.add(entry);
          (entry.warming ??= new Set()).add(warming);
        } else if (lease && lease.entries.every(item => !needed(item))) lease.controller.abort(privacyFailure("cancelled"));
      }
      if (warming) {
        let keptBytes = 0;
        for (const entry of warming.entries) if (entry.submitted && entry.waiters === 0) keptBytes += entry.bytes;
        for (const entry of [...warming.entries]) {
          if (entry.submitted) continue;
          if (keptBytes + entry.bytes <= maxWarmBytes) { keptBytes += entry.bytes;continue; }
          warming.entries.delete(entry);
          entry.warming.delete(warming);
          if (!entry.done && !needed(entry)) { stats.skipped_texts++;finish(entry, null, privacyFailure("cancelled")); }
        }
        if (warming.entries.size) {
          const cancel = () => clearWarming(warming, true);
          warming.timer = setTimeout(cancel, warmMs);
          warming.timer.unref?.();
          warmingRequests.add(warming);
          warming.unsubscribe = subscribeWarmCancel?.(cancel);
          if (!warmingRequests.has(warming)) warming.unsubscribe?.();
          while (warmingRequests.size > 1 && (warmingRequests.size > maxWarmRequests || currentWarmBytes() > maxWarmBytes)) {
            const oldest = warmingRequests.values().next().value;
            if (!oldest || oldest === warming) break;
            clearWarming(oldest, true);
            stats.evicted_warm_requests++;
          }
        }
      }
      onWait?.({ queueMs: Math.round(queueMs), engineMs: Math.round(engineMs) });
    }
  }
  function cancelQueued() {
    for (const request of warmingRequests) clearWarming(request, true);
    for (const entry of flights.values()) {
      if (!entry.submitted) finish(entry, null, privacyFailure("cancelled"));
      else if (entry.batch && entry.batch.entries.every(item => !needed(item))) entry.batch.controller.abort(privacyFailure("cancelled"));
    }
    turns.length = 0;
  }
  async function clearCache({ removeDisk = false } = {}) {
    diskGeneration++;clearTimeout(saveTimer);saveTimer = null;dirty = false;resave = false;
    cache.clear();cacheBytes = 0;diskLoaded = true;
    if (diskWrite) await diskWrite.catch(() => {});
    if (removeDisk && cacheFile) { try { fsSync.rmSync(cacheFile, { force: true }); } catch {} }
  }
  return {
    find, cancelQueued, loadDiskCache: ensureDiskCacheLoaded, flushDiskCache, clearCache,
    snapshot: () => ({ ...stats, cache_entries: cache.size, cache_bytes: cacheBytes, pending_texts: flights.size, pending_bytes: pendingBytes,
      warm_requests: warmingRequests.size, warm_bytes: currentWarmBytes(), max_warm_bytes: maxWarmBytes,
      max_cache_bytes: maxCacheBytes, max_pending_bytes: maxPendingBytes, batch_bytes: batchBytes, max_concurrent: maxConcurrent }),
    busy: () => running > 0 || flights.size > 0,
    close() {
      closed = true;clearTimeout(saveTimer);saveTimer = null;
      writeDiskCacheSync();
      cancelQueued();
      for (const entry of flights.values()) finish(entry, null, privacyFailure("engine_unavailable"));
      cache.clear();cacheBytes = 0;
    },
  };
}
