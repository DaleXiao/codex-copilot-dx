import { hash } from "node:crypto";
import { privacyFailure } from "./privacy-model.mjs";

export const PRIVACY_UTF16_SPANS = Symbol("privacy-utf16-spans");
const EMPTY_UTF16_SPANS = Object.freeze([]);
const EMPTY_SPANS = Object.freeze(Object.defineProperty([], PRIVACY_UTF16_SPANS, { value: EMPTY_UTF16_SPANS }));

function utf8ByteToUtf16Offset(bytes, fromByte, fromUtf16, targetByte) {
  let units = fromUtf16;
  for (let i = fromByte; i < targetByte; i++) {
    const b = bytes[i];
    if (b < 0x80) units += 1;
    else if ((b & 0xC0) !== 0x80) units += b >= 0xF0 ? 2 : 1;
  }
  return units;
}

function freezeFindingSpans(text, items, existingBytes = null) {
  if (!items.length) return EMPTY_SPANS;
  const bytes = existingBytes || Buffer.from(text);
  const isAscii = bytes.length === text.length;
  const frozen = new Array(items.length);
  const utf16 = new Array(items.length);
  let cursorByte = 0, cursorUtf16 = 0;
  for (let i = 0; i < items.length; i++) {
    const span = items[i];
    const copy = Object.freeze({ ...span });
    frozen[i] = copy;
    if (isAscii) {
      utf16[i] = copy;
    } else {
      if (span.start < cursorByte) { cursorByte = 0;cursorUtf16 = 0; }
      const start = utf8ByteToUtf16Offset(bytes, cursorByte, cursorUtf16, span.start);
      const end = utf8ByteToUtf16Offset(bytes, span.start, start, span.end);
      cursorByte = span.end;cursorUtf16 = end;
      utf16[i] = Object.freeze({ start, end, label: span.label, score: span.score });
    }
  }
  Object.defineProperty(frozen, PRIVACY_UTF16_SPANS, { value: Object.freeze(utf16) });
  return Object.freeze(frozen);
}

export function validatePrivacyFindings(texts, found) {
  if (!Array.isArray(found) || found.length !== texts.length) throw privacyFailure("engine_invalid");
  return found.map((items, index) => {
    if (items === null) return EMPTY_SPANS;
    if (!Array.isArray(items)) throw privacyFailure("engine_invalid");
    if (items.length === 0) return EMPTY_SPANS;
    const text = texts[index], bytes = Buffer.from(text);
    for (const span of items) {
      if (!span || !Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start
        || span.end > bytes.length || !Number.isFinite(span.score) || span.score < 0 || span.score > 1 || typeof span.label !== "string"
        || (bytes[span.start] & 0xC0) === 0x80 || span.end < bytes.length && (bytes[span.end] & 0xC0) === 0x80) throw privacyFailure("engine_invalid");
    }
    return freezeFindingSpans(text, items, bytes);
  });
}

export const PRIVACY_BATCH_BYTES = 16 * 1024;
const DEFAULT_WARM_GRACE_MS = 45_000;
const DEFAULT_MAX_WARM_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_WARM_REQUESTS = 4;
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
  persistentCache = null, requireComponentAttribution = false, getPersistencePolicyState = null, onBatchExecuted = null,
} = {}) {
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1) throw new Error("Invalid privacy batch budget");
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) throw new Error("Invalid privacy concurrency budget");
  if (!Number.isSafeInteger(maxWarmBytes) || maxWarmBytes < 0) throw new Error("Invalid privacy warm byte budget");
  if (!Number.isSafeInteger(maxWarmRequests) || maxWarmRequests < 0) throw new Error("Invalid privacy warm request budget");
  const cache = new Map(), flights = new Map(), turns = [], warmingRequests = new Set();
  let cacheBytes = 0, pendingBytes = 0, running = 0, closed = false, cacheEpoch = 0;
  const captureDiskEpoch = () => persistentCache?.captureEpoch ? persistentCache.captureEpoch() : undefined;
  const capturePolicyState = () => (typeof getPersistencePolicyState === "function" ? getPersistencePolicyState() : null);
  const stats = { submitted_batches: 0, submitted_bytes: 0, cache_hits: 0, shared_hits: 0, skipped_texts: 0, evicted_warm_requests: 0, window_evaluations: 0, window_hits: 0, window_shared: 0, cpu_batch_groups: 0, cpu_batch_windows: 0 };
  const needed = entry => entry.waiters > 0 || Boolean(entry.warming?.size);
  const currentWarmBytes = () => {
    let total = 0;
    for (const entry of flights.values()) if (!entry.done && entry.waiters === 0 && entry.warming?.size) total += entry.bytes;
    return total;
  };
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
    const entry = cache.get(key);
    if (entry) {
      cache.delete(key);cache.set(key, entry);stats.cache_hits++;return entry.found;
    }
    if (persistentCache && typeof text === "string") {
      const persisted = persistentCache.lookup(key, text, validatePrivacyFindings);
      if (persisted !== undefined) {
        put(key, persisted, { fromDisk: true });
        stats.cache_hits++;
        return persisted;
      }
    }
    return undefined;
  }
  function put(key, found, { fromDisk = false, expectedCacheEpoch, diskEpoch, executedRelease, coldStartPersist = false } = {}) {
    if (closed) return;
    if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== cacheEpoch) return;
    const offsets = found[PRIVACY_UTF16_SPANS];
    const bytes = found.length ? Buffer.byteLength(JSON.stringify(found)) + 128
      + (offsets ? offsets.length * 8 + offsets.filter((offset, index) => offset !== found[index]).length * 32 : 0) : 130;
    if (bytes > 1024 * 1024 || bytes > maxCacheBytes) return;
    const before = cache.get(key);if (before) cacheBytes -= before.bytes;
    const stored = Object.isFrozen(found) ? found : Object.freeze(found.map(span => Object.freeze({ ...span })));
    cache.delete(key);cache.set(key, { found: stored, bytes });cacheBytes += bytes;
    while (cache.size > maxCacheEntries || cacheBytes > maxCacheBytes) {
      const oldest = cache.keys().next().value;cacheBytes -= cache.get(oldest).bytes;cache.delete(oldest);
    }
    if (!fromDisk && persistentCache) {
      if (requireComponentAttribution) {
        const hasRelease = typeof executedRelease === "string" && executedRelease.length > 0;
        if (diskEpoch !== undefined && diskEpoch >= 0) {
          if (executedRelease === undefined || hasRelease) {
            persistentCache.record(key, stored, {
              epoch: diskEpoch,
              ...(hasRelease ? { componentRelease: executedRelease } : {}),
            });
          }
        } else if (coldStartPersist && hasRelease) {
          persistentCache.record(key, stored, { componentRelease: executedRelease });
        }
      } else {
        persistentCache.record(key, stored, diskEpoch !== undefined ? { epoch: diskEpoch } : undefined);
      }
    }
  }
  function finish(entry, found, error) {
    if (entry.done) return;
    entry.finishedAt = performance.now();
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
        entry.startedAt = performance.now();
      }
      if (batch.length) {
        let submitted = false, submittedRelease = null;
        const beforeSnap = typeof model.snapshot === "function" ? model.snapshot() : null;
        const onSubmitted = info => {
          if (typeof info?.componentRelease === "string" && info.componentRelease) submittedRelease = info.componentRelease;
          if (!submitted) { submitted = true;stats.submitted_batches++;stats.submitted_bytes += bytes; }
        };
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
        const afterSnap = typeof model.snapshot === "function" ? model.snapshot() : null;
        let executedRelease = submittedRelease;
        if (!executedRelease && afterSnap?.state === "ready" && typeof afterSnap.component_release === "string" && afterSnap.component_release) {
          const beforeRelease = typeof beforeSnap?.component_release === "string" && beforeSnap.component_release ? beforeSnap.component_release : null;
          if (beforeRelease === null || beforeRelease === afterSnap.component_release) {
            executedRelease = afterSnap.component_release;
          }
        }
        onBatchExecuted?.({ executedRelease, beforeSnapshot: beforeSnap, afterSnapshot: afterSnap });
        const canPersistColdResult = batch.some(entry => entry.diskEpoch === -1 && entry.allowedAtStart);
        const afterPolicyState = canPersistColdResult ? capturePolicyState() : null;
        for (let index = 0; index < batch.length; index++) {
          const entry = batch[index];
          const coldStartPersist = Boolean(
            entry.diskEpoch === -1
            && entry.allowedAtStart
            && afterPolicyState?.allowed === true
            && afterPolicyState.policyEpoch === entry.policyEpoch
          );
          put(entry.key, found[index], {
            expectedCacheEpoch: entry.cacheEpoch,
            diskEpoch: entry.diskEpoch,
            ...(requireComponentAttribution ? { executedRelease, coldStartPersist } : {}),
          });
          finish(entry, found[index]);
        }
      }
    } catch (error) {
      for (const entry of batch.length ? batch : turn.entries) {
        // A new waiter that joined a canceling native job resumes only after
        // physical acknowledgement; completed native windows remain reusable.
        if (!closed && lease.controller.signal.aborted && error.code === "ccdx_privacy_cancelled" && needed(entry)) {
          entry.submitted = false;entry.batch = null;
          entry.startedAt = null;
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
    const findCacheEpoch = cacheEpoch;
    let diskState, staged, waiters, assemblies;
    const diskStateForWork = () => diskState ??= { epoch: captureDiskEpoch(), policy: capturePolicyState() };
    const results = [], slots = allowPartial ? [] : null;let newBytes = 0, waitingBytes = 0;
    const lookup = (text, key, known) => {
      if (known !== undefined) return { value: known, entry: null };
      staged ??= new Map();waiters ??= new Set();
      let entry = flights.get(key) || staged.get(key);
      if (!entry) {
        const { epoch, policy } = diskStateForWork();
        entry = Promise.withResolvers();entry.promise.catch(() => {});
        Object.assign(entry, { key, text, bytes: Buffer.byteLength(text), waiters: 0, done: false, result: null, error: null, submitted: false, batch: null, plans: new Set(), nativePlan: null, startedAt: null, finishedAt: null, cacheEpoch: findCacheEpoch, diskEpoch: epoch, policyEpoch: policy?.policyEpoch, allowedAtStart: policy?.allowed === true });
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
          if (slot.entry.done && !slot.entry.error) { checkedTexts++;return slot.entry.result; }
          fallbackTexts++;return EMPTY_SPANS;
        }
        let allDone = true;
        const pieceFound = slot.items.map(item => {
          if (item.kind === "cached") return item.value;
          if (item.entry.done && !item.entry.error) return item.entry.result;
          allDone = false;return EMPTY_SPANS;
        });
        const joined = freezeFindingSpans(slot.text, joinFindings(slot.pieces, pieceFound));
        if (allDone) { checkedTexts++;put(slot.key, joined, { expectedCacheEpoch: slot.cacheEpoch, diskEpoch: slot.diskEpoch }); }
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
      if (known !== undefined) {
        results.push(known);
        slots?.push({ kind: "cached", value: known });
        continue;
      }
      // A UTF-16 code unit encodes to at most three UTF-8 bytes.
      if (splitLargeTexts && text.length > LARGE_TEXT_BYTES / 3) {
        const assembledKey = "joined:" + key, complete = get(assembledKey, text);
        if (complete !== undefined) { results.push(complete);slots?.push({ kind: "cached", value: complete });continue; }
        const pieces = splitLargeText(text);
        if (pieces) {
          const pieceLookups = pieces.map(piece => {
            const pieceKey = "piece:" + hash("sha256", piece.text, "hex");
            return lookup(piece.text, pieceKey, get(pieceKey, piece.text));
          });
          const pieceEntries = pieceLookups.filter(item => item.entry).map(item => item.entry);
          const assemblyCacheEpoch = pieceEntries.every(entry => entry.cacheEpoch === findCacheEpoch) ? findCacheEpoch : -1;
          const { epoch } = diskStateForWork();
          const assemblyDiskEpoch = epoch === undefined
            ? undefined
            : (epoch >= 0 && pieceEntries.every(entry => entry.diskEpoch === epoch) ? epoch : -1);
          (assemblies ??= []).push({ key: assembledKey, index: results.length, text, pieces, units: pieceLookups.map(item => item.value), cacheEpoch: assemblyCacheEpoch, diskEpoch: assemblyDiskEpoch });
          slots?.push({ kind: "assembly", key: assembledKey, text, pieces, cacheEpoch: assemblyCacheEpoch, diskEpoch: assemblyDiskEpoch, items: pieceLookups.map(item => item.entry ? { kind: "entry", entry: item.entry } : { kind: "cached", value: item.value }) });
          results.push(null);
          continue;
        }
      }
      const item = lookup(text, key);
      results.push(item.value);
      slots?.push(item.entry ? { kind: "entry", entry: item.entry } : { kind: "cached", value: item.value });
    }
    if (pendingBytes + newBytes > maxPendingBytes || flights.size + (staged?.size ?? 0) > maxPendingEntries) {
      if (allowPartial) return buildPartial("busy", "ccdx_privacy_busy");
      throw privacyFailure("busy");
    }
    if (waiters && createSignal) signal = createSignal();
    onPlan?.({ pending_bytes: waitingBytes, new_bytes: newBytes, texts: waiters?.size ?? 0 });
    if (assemblies) for (const { key, index, text, pieces, units, cacheEpoch: assemblyCacheEpoch, diskEpoch: assemblyDiskEpoch } of assemblies) {
      const join = found => { const spans = freezeFindingSpans(text, joinFindings(pieces, found));put(key, spans, { expectedCacheEpoch: assemblyCacheEpoch, diskEpoch: assemblyDiskEpoch });return spans; };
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
      if (signal?.aborted && error?.code === "ccdx_privacy_check_timeout") return buildPartial("timeout", error.code);
      if (!["ccdx_privacy_engine_unavailable", "ccdx_privacy_not_downloaded", "ccdx_privacy_load_timeout",
        "ccdx_privacy_check_timeout", "ccdx_privacy_busy"].includes(error?.code)) throw error;
      return buildPartial("engine_error", error.code);
    }
    finally {
      signal?.removeEventListener("abort", listener);
      const keepActive = !closed && keepActiveAfterTimeout && keepActiveAfterTimeout();
      const warmMs = typeof keepActive === "number" && keepActive > 0 ? keepActive : keepActive === true ? DEFAULT_WARM_GRACE_MS : 0;
      const allowWarm = warmMs > 0 && maxWarmBytes > 0 && maxWarmRequests > 0;
      let firstStarted = Infinity, lastFinished = startedAt, warming;
      const now = onWait && performance.now();
      for (const entry of waiters) {
        if (onWait) {
          const finished = entry.finishedAt ?? now;
          const started = entry.startedAt !== null ? Math.min(finished, Math.max(startedAt, entry.startedAt)) : finished;
          if (started < firstStarted) firstStarted = started;
          if (finished > lastFinished) lastFinished = finished;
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
          while (warmingRequests.size > maxWarmRequests || currentWarmBytes() > maxWarmBytes) {
            const oldest = warmingRequests.values().next().value;
            clearWarming(oldest, true);
            stats.evicted_warm_requests++;
          }
        }
      }
      if (onWait) {
        const queueMs = Number.isFinite(firstStarted) ? Math.max(0, firstStarted - startedAt) : 0;
        const engineMs = Number.isFinite(firstStarted) ? Math.max(0, lastFinished - firstStarted) : 0;
        onWait({ queueMs: Math.round(queueMs), engineMs: Math.round(engineMs) });
      }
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
  function clearMemoryCache() {
    cacheEpoch++;cache.clear();cacheBytes = 0;
  }
  return {
    find, cancelQueued, clearMemoryCache,
    clearCache() { clearMemoryCache();persistentCache?.clear(); },
    snapshot: () => ({ ...stats, cache_entries: cache.size, cache_bytes: cacheBytes, pending_texts: flights.size, pending_bytes: pendingBytes,
      warm_requests: warmingRequests.size, warm_bytes: currentWarmBytes(), max_warm_bytes: maxWarmBytes,
      max_cache_bytes: maxCacheBytes, max_pending_bytes: maxPendingBytes, batch_bytes: batchBytes, max_concurrent: maxConcurrent,
      ...(persistentCache ? { disk_cache: persistentCache.snapshot() } : {}) }),
    busy: () => running > 0 || flights.size > 0,
    close() {
      closed = true;
      cacheEpoch++;
      cancelQueued();
      for (const entry of flights.values()) finish(entry, null, privacyFailure("engine_unavailable"));
      cache.clear();cacheBytes = 0;
      persistentCache?.close();
    },
  };
}
