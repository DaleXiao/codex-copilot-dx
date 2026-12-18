import { deflateRaw, inflateRawSync } from "node:zlib";
import { httpError } from "./http-errors.mjs";
import { cloneJson } from "./copilot-responses-policy.mjs";
import { clearResponsesToolOutputPartsCache } from "./responses-content.mjs";
import { loadRuntimeConfig, MAX_TIMER_DELAY_MS, parsePositiveInteger, RUNTIME_DEFAULTS } from "./runtime-config.mjs";
import { currentRequestContext } from "./request-context.mjs";

const DEFAULT_MAX_BYTES = RUNTIME_DEFAULTS.responseHistoryMaxBytes;
const DEFAULT_MAX_ENTRIES = RUNTIME_DEFAULTS.responseHistoryMaxEntries;
const DEFAULT_HOT_MAX_TREES = 4;
const DEFAULT_HOT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_COLD_IDLE_MS = 30_000;
const DEFAULT_OVERFLOW_IDLE_MS = 1_000;
const DEFAULT_BATCH_MAX_ENTRIES = 4;
const DEFAULT_BATCH_MAX_BYTES = 512 * 1024;
const DEFAULT_BATCH_INTERVAL_MS = 50;
const COMPRESS_MIN_BYTES = 1024;
// Single items larger than 2 MiB are never serialized synchronously on the event loop.
const COMPRESS_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const COMPRESS_MAX_ITEM_BYTES = COMPRESS_MAX_ENTRY_BYTES;
// Multi-item entries above 2 MiB are serialized item-by-item in bounded event-loop slices.
const COMPRESS_MAX_CHUNKED_ENTRY_BYTES = 16 * 1024 * 1024;
const COMPRESS_SERIALIZE_SLICE_BYTES = 512 * 1024;
const COMPRESS_MAX_RATIO = 0.70;
const COMPRESS_LEVEL = 1;

function historyKey(id, namespace = currentRequestContext()?.historyNamespace) {
  if (typeof id === "string" && id.includes("\0")) throw httpError("Invalid previous_response_id", 400);
  return namespace && id ? `\0${namespace}\0${id}` : id;
}

function readableHistoryKey(id) {
  const current = historyKey(id), transfer = currentRequestContext()?.historyTransferNamespace;
  if (!transfer) return current;
  const previous = historyKey(id, transfer);
  if (previous === current) return current;
  if (histories.has(current) && histories.has(previous)) throw httpError("previous_response_id is ambiguous across providers; replay the full plaintext conversation", 400);
  return histories.has(current) ? current : previous;
}

function jsonStringByteLength(value) {
  let start = 0;
  let bytes = 2;
  if (value.length >= 1024) {
    const firstEscape = /["\\\u0000-\u001f\uD800-\uDFFF]/u.exec(value);
    if (!firstEscape) return Buffer.byteLength(value) + 2;
    start = firstEscape.index;
    bytes += Buffer.byteLength(value.slice(0, start));
  }
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonByteLength(value, seen = new Set()) {
  if (value === null) return 4;
  if (typeof value === "string") return jsonStringByteLength(value);
  if (typeof value === "number") return Buffer.byteLength(JSON.stringify(value));
  if (typeof value === "boolean") return value ? 4 : 5;
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("Circular response history value");
    seen.add(value);
    let bytes = 2 + Math.max(0, value.length - 1);
    for (const item of value) {
      bytes += item === undefined || typeof item === "function" || typeof item === "symbol"
        ? 4
        : jsonByteLength(item, seen);
    }
    seen.delete(value);
    return bytes;
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) throw new TypeError("Circular response history value");
    seen.add(value);
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined && typeof item !== "function" && typeof item !== "symbol");
    let bytes = 2 + Math.max(0, entries.length - 1);
    for (const [key, item] of entries) bytes += jsonStringByteLength(key) + 1 + jsonByteLength(item, seen);
    seen.delete(value);
    return bytes;
  }
  return 4;
}

const histories = new Map();
const childrenById = new Map();
const treeLru = new Map();
const hotTrees = new Map();
const treeLogicalBytes = new Map();
const treeHotBytes = new Map();
const treeHotEntries = new Map();
const pinnedTrees = new Map();
const evictedIds = new Set();
let totalBytes = 0;
let totalStoredBytes = 0;
let totalHotBytes = 0;
let compressedEntriesCount = 0;
let evictedEntriesTotal = 0;
let lookupMisses = 0;
let evictedLookupMisses = 0;
const HISTORY_RUNTIME_CONFIG = loadRuntimeConfig();
let maxBytes = HISTORY_RUNTIME_CONFIG.responseHistoryMaxBytes;
let maxEntries = HISTORY_RUNTIME_CONFIG.responseHistoryMaxEntries;
let hotMaxTrees = DEFAULT_HOT_MAX_TREES;
let hotMaxBytes = DEFAULT_HOT_MAX_BYTES;
let coldIdleMs = DEFAULT_COLD_IDLE_MS;
let overflowIdleMs = DEFAULT_OVERFLOW_IDLE_MS;
let batchMaxEntries = DEFAULT_BATCH_MAX_ENTRIES;
let batchMaxBytes = DEFAULT_BATCH_MAX_BYTES;
let batchIntervalMs = DEFAULT_BATCH_INTERVAL_MS;
let nowFn = () => Date.now();
let sweepTimer = null;
let sweepDueAt = Number.POSITIVE_INFINITY;
let compressionInFlight = false;
let inFlightBatchPromise = null;
let compressionGeneration = 0;

function nowMs() {
  return nowFn();
}

function effectiveHotMaxBytes() {
  return Math.min(hotMaxBytes, maxBytes);
}

function parseNonNegativeMs(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(Math.floor(parsed), MAX_TIMER_DELAY_MS) : fallback;
}

function rememberEvictedId(id) {
  evictedIds.add(id);
  while (evictedIds.size > 256) evictedIds.delete(evictedIds.values().next().value);
}

function adjustTreeLogicalBytes(rootId, delta) {
  if (!rootId || !delta) return;
  const next = (treeLogicalBytes.get(rootId) || 0) + delta;
  if (next <= 0) treeLogicalBytes.delete(rootId);
  else treeLogicalBytes.set(rootId, next);
}

function measureItemArrayBytes(items, seen) {
  if (!Array.isArray(items)) {
    const bytes = items === undefined || typeof items === "function" || typeof items === "symbol"
      ? 4
      : jsonByteLength(items, seen);
    return { bytes, maxItemBytes: bytes };
  }
  if (seen.has(items)) throw new TypeError("Circular response history value");
  seen.add(items);
  let bytes = 2 + Math.max(0, items.length - 1);
  let maxItemBytes = 0;
  for (const item of items) {
    const itemBytes = item === undefined || typeof item === "function" || typeof item === "symbol"
      ? 4
      : jsonByteLength(item, seen);
    bytes += itemBytes;
    if (itemBytes > maxItemBytes) maxItemBytes = itemBytes;
  }
  seen.delete(items);
  return { bytes, maxItemBytes };
}

function measureHistoryEntryBytes(inputItems, outputItems, routeAffinity, hasOpaque) {
  const seen = new Set();
  const input = measureItemArrayBytes(inputItems, seen);
  const output = measureItemArrayBytes(outputItems, seen);
  let bytes = (routeAffinity ? 4 : 3) + input.bytes + output.bytes;
  if (routeAffinity) bytes += jsonByteLength({ routeAffinity, hasOpaque: hasOpaque === true }, seen);
  return { bytes, maxItemBytes: Math.max(input.maxItemBytes, output.maxItemBytes) };
}

function isHotCompressible(entry) {
  return Boolean(
    entry
    && !entry.compressedPayload
    && !entry.incompressible
    && entry.bytes >= COMPRESS_MIN_BYTES
    && entry.bytes <= COMPRESS_MAX_CHUNKED_ENTRY_BYTES
    && (entry.bytes <= COMPRESS_MAX_ENTRY_BYTES || (entry.maxItemBytes || 0) <= COMPRESS_MAX_ITEM_BYTES)
    && Array.isArray(entry.inputItems)
    && Array.isArray(entry.outputItems),
  );
}

function addHotEntryAccounting(entry, touchedAt = nowMs()) {
  if (!isHotCompressible(entry)) return;
  const { rootId, bytes } = entry;
  treeHotEntries.set(rootId, (treeHotEntries.get(rootId) || 0) + 1);
  treeHotBytes.set(rootId, (treeHotBytes.get(rootId) || 0) + bytes);
  totalHotBytes += bytes;
  if (!hotTrees.has(rootId)) hotTrees.set(rootId, touchedAt);
}

function removeHotEntryAccounting(entry) {
  if (!isHotCompressible(entry)) return;
  const { rootId, bytes } = entry;
  const nextCount = (treeHotEntries.get(rootId) || 0) - 1;
  const nextBytes = Math.max(0, (treeHotBytes.get(rootId) || 0) - bytes);
  totalHotBytes = Math.max(0, totalHotBytes - bytes);
  if (nextCount <= 0) {
    treeHotEntries.delete(rootId);
    treeHotBytes.delete(rootId);
    hotTrees.delete(rootId);
  } else {
    treeHotEntries.set(rootId, nextCount);
    treeHotBytes.set(rootId, nextBytes);
  }
}

function cancelCompressionSweep() {
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  sweepDueAt = Number.POSITIVE_INFINITY;
}

function compactCompressedBuffer(compressed) {
  if (!compressed || compressed.buffer.byteLength <= compressed.byteLength + 1024) return compressed;
  const compact = Buffer.allocUnsafeSlow(compressed.byteLength);
  compressed.copy(compact);
  return compact;
}

function decodeEntryPayloads(entry) {
  if (!entry.compressedPayload) {
    return { inputItems: entry.inputItems, outputItems: entry.outputItems };
  }
  const [inputItems, outputItems] = JSON.parse(inflateRawSync(entry.compressedPayload).toString("utf8"));
  return { inputItems, outputItems };
}

function hydrateEntry(entry, touchedAt = nowMs()) {
  if (!entry.compressedPayload) return false;
  const { inputItems, outputItems } = decodeEntryPayloads(entry);
  totalStoredBytes += entry.bytes - entry.storedBytes;
  entry.inputItems = inputItems;
  entry.outputItems = outputItems;
  entry.compressedPayload = null;
  entry.storedBytes = entry.bytes;
  compressedEntriesCount -= 1;
  addHotEntryAccounting(entry, touchedAt);
  return true;
}

function classifyHotTrees(now = nowMs()) {
  const byteBudget = effectiveHotMaxBytes();
  const ordered = [...hotTrees.entries()];
  const hotKeep = new Set();
  let keptTrees = 0;
  let keptBytes = 0;

  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const [rootId, lastTouchedAt] = ordered[index];
    if (!histories.has(rootId) || (treeHotEntries.get(rootId) || 0) <= 0) continue;
    if ((now - lastTouchedAt) >= coldIdleMs) continue;
    const bytes = treeLogicalBytes.get(rootId) || treeHotBytes.get(rootId) || 0;
    const isNewest = keptTrees === 0;
    const fitsBudget = keptTrees < hotMaxTrees && (keptBytes + bytes) <= byteBudget;
    if (!isNewest && !fitsBudget) break;
    hotKeep.add(rootId);
    keptTrees += 1;
    keptBytes += bytes;
  }

  const eligibleRoots = [];
  let nextDueAt = Number.POSITIVE_INFINITY;
  for (const [rootId, lastTouchedAt] of ordered) {
    if (!histories.has(rootId) || (treeHotEntries.get(rootId) || 0) <= 0) continue;
    if (treeIsPinned(rootId)) continue;
    const dueAt = hotKeep.has(rootId)
      ? lastTouchedAt + coldIdleMs
      : Math.min(lastTouchedAt + coldIdleMs, lastTouchedAt + overflowIdleMs);
    if (now >= dueAt) {
      eligibleRoots.push(rootId);
    } else if (dueAt < nextDueAt) {
      nextDueAt = dueAt;
    }
  }
  return { eligibleRoots, nextDueAt };
}

function hotSetOverflowsBudget() {
  if (hotTrees.size > hotMaxTrees) return true;
  const byteBudget = effectiveHotMaxBytes();
  if (totalHotBytes > byteBudget) return true;
  if (compressedEntriesCount === 0) return false;
  let logicalHotBytes = 0;
  for (const rootId of hotTrees.keys()) {
    logicalHotBytes += treeLogicalBytes.get(rootId) || 0;
    if (logicalHotBytes > byteBudget) return true;
  }
  return false;
}

function fastDesiredSweepDueAt() {
  if (hotTrees.size === 0 || compressionInFlight) return Number.POSITIVE_INFINITY;
  let oldestUnpinned = Number.POSITIVE_INFINITY;
  let unpinnedCount = 0;
  if (pinnedTrees.size === 0) {
    oldestUnpinned = hotTrees.values().next().value;
    unpinnedCount = hotTrees.size;
  } else {
    for (const [rootId, lastTouchedAt] of hotTrees) {
      if (!treeIsPinned(rootId)) {
        if (oldestUnpinned === Number.POSITIVE_INFINITY) oldestUnpinned = lastTouchedAt;
        unpinnedCount += 1;
        if (unpinnedCount >= 2) break;
      }
    }
    if (unpinnedCount === 0) return Number.POSITIVE_INFINITY;
  }
  let dueAt = oldestUnpinned + coldIdleMs;
  if (unpinnedCount > 1 && hotSetOverflowsBudget()) {
    const overflowDue = oldestUnpinned + overflowIdleMs;
    if (overflowDue < dueAt) dueAt = overflowDue;
  }
  return dueAt;
}

function armSweepTimer(dueAt, now = nowMs()) {
  if (!Number.isFinite(dueAt)) return;
  if (sweepTimer && sweepDueAt <= dueAt) return;
  cancelCompressionSweep();
  const delay = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, Math.ceil(dueAt - now)));
  sweepDueAt = now + delay;
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepDueAt = Number.POSITIVE_INFINITY;
    void runCompressionBatch({ scheduleNext: true });
  }, delay);
  sweepTimer.unref?.();
}

function scheduleCompressionSweep(now = nowMs()) {
  const dueAt = fastDesiredSweepDueAt();
  if (Number.isFinite(dueAt)) armSweepTimer(dueAt, now);
}

function collectBatchCandidates(eligibleRoots) {
  const candidates = [];
  let batchBytes = 0;
  for (const rootId of eligibleRoots) {
    const pending = [rootId];
    const seen = new Set();
    while (pending.length) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = histories.get(id);
      if (entry && isHotCompressible(entry)) {
        if (candidates.length > 0 && (candidates.length >= batchMaxEntries || batchBytes + entry.bytes > batchMaxBytes)) {
          return candidates;
        }
        candidates.push({ id, entry });
        batchBytes += entry.bytes;
      }
      const children = childrenById.get(id);
      if (children) pending.push(...children);
    }
  }
  return candidates;
}

function serializeEntryForCompression(entry, id, generation, onDone) {
  if (entry.bytes <= COMPRESS_MAX_ENTRY_BYTES) {
    try {
      const raw = Buffer.from(JSON.stringify([entry.inputItems, entry.outputItems]), "utf8");
      onDone({ raw });
    } catch {
      onDone({ incompressible: true });
    }
    return;
  }
  const inputItems = entry.inputItems;
  const outputItems = entry.outputItems;
  const chunks = [Buffer.from("[[", "utf8")];
  let phase = 0;
  let cursor = 0;
  const pump = () => {
    if (generation !== compressionGeneration) {
      onDone({ cancelled: true });
      return;
    }
    if (histories.get(id) !== entry || !isHotCompressible(entry) || treeIsPinned(entry.rootId)) {
      onDone({ skipped: true });
      return;
    }
    let sliceBytes = 0;
    try {
      while (phase < 2) {
        const items = phase === 0 ? inputItems : outputItems;
        while (cursor < items.length) {
          const serialized = JSON.stringify(items[cursor]);
          const piece = (cursor > 0 ? "," : "") + (serialized === undefined ? "null" : serialized);
          const buf = Buffer.from(piece, "utf8");
          chunks.push(buf);
          sliceBytes += buf.length;
          cursor += 1;
          if (sliceBytes >= COMPRESS_SERIALIZE_SLICE_BYTES) {
            setImmediate(pump);
            return;
          }
        }
        if (phase === 0) chunks.push(Buffer.from("],[", "utf8"));
        phase += 1;
        cursor = 0;
      }
      chunks.push(Buffer.from("]]", "utf8"));
      onDone({ raw: Buffer.concat(chunks) });
    } catch {
      onDone({ incompressible: true });
    }
  };
  pump();
}

function runCompressionBatch({ scheduleNext = true } = {}) {
  if (compressionInFlight) return inFlightBatchPromise;
  cancelCompressionSweep();
  const startNow = nowMs();
  const { eligibleRoots, nextDueAt } = classifyHotTrees(startNow);
  if (eligibleRoots.length === 0) {
    if (scheduleNext && Number.isFinite(nextDueAt)) armSweepTimer(nextDueAt, startNow);
    return Promise.resolve({ processed: 0, compressed: 0, incompressible: 0, hasMore: false });
  }

  const candidates = collectBatchCandidates(eligibleRoots);
  if (candidates.length === 0) {
    for (const rootId of eligibleRoots) {
      hotTrees.delete(rootId);
      treeHotEntries.delete(rootId);
      treeHotBytes.delete(rootId);
    }
    if (scheduleNext) {
      const next = classifyHotTrees(nowMs());
      if (Number.isFinite(next.nextDueAt)) armSweepTimer(next.nextDueAt);
    }
    return Promise.resolve({ processed: 0, compressed: 0, incompressible: 0, hasMore: false });
  }

  const generation = compressionGeneration;
  compressionInFlight = true;
  const summary = { processed: 0, compressed: 0, incompressible: 0, hasMore: false };

  const promise = new Promise((resolve) => {
    const finish = () => {
      compressionInFlight = false;
      inFlightBatchPromise = null;
      if (generation !== compressionGeneration) {
        scheduleCompressionSweep();
        resolve({ ...summary, hasMore: false });
        return;
      }
      const doneNow = nowMs();
      const next = classifyHotTrees(doneNow);
      summary.hasMore = next.eligibleRoots.length > 0;
      if (scheduleNext) {
        if (summary.hasMore) armSweepTimer(doneNow + batchIntervalMs, doneNow);
        else if (Number.isFinite(next.nextDueAt)) armSweepTimer(next.nextDueAt, doneNow);
      }
      resolve(summary);
    };

    const step = (index) => {
      if (generation !== compressionGeneration) {
        finish();
        return;
      }
      while (index < candidates.length) {
        const { id, entry } = candidates[index];
        index += 1;
        if (histories.get(id) !== entry || !isHotCompressible(entry) || treeIsPinned(entry.rootId)) continue;
        const nextIndex = index;
        serializeEntryForCompression(entry, id, generation, (serialized) => {
          if (serialized.cancelled || generation !== compressionGeneration) {
            finish();
            return;
          }
          if (serialized.skipped) {
            step(nextIndex);
            return;
          }
          if (serialized.incompressible || !serialized.raw || serialized.raw.length < COMPRESS_MIN_BYTES) {
            if (histories.get(id) === entry && isHotCompressible(entry) && !treeIsPinned(entry.rootId)) {
              removeHotEntryAccounting(entry);
              entry.incompressible = true;
              summary.processed += 1;
              summary.incompressible += 1;
            }
            step(nextIndex);
            return;
          }
          let raw = serialized.raw;
          const rawLength = raw.length;
          deflateRaw(raw, { level: COMPRESS_LEVEL }, (error, compressed) => {
            if (generation !== compressionGeneration) {
              finish();
              return;
            }
            if (histories.get(id) === entry && isHotCompressible(entry) && !treeIsPinned(entry.rootId)) {
              if (error || !compressed || compressed.length > Math.floor(rawLength * COMPRESS_MAX_RATIO)) {
                removeHotEntryAccounting(entry);
                entry.incompressible = true;
                summary.processed += 1;
                summary.incompressible += 1;
              } else {
                const { eligibleRoots: currentEligible } = classifyHotTrees(nowMs());
                if (currentEligible.includes(entry.rootId)) {
                  const stored = compactCompressedBuffer(compressed);
                  removeHotEntryAccounting(entry);
                  totalStoredBytes += stored.length - entry.storedBytes;
                  entry.compressedPayload = stored;
                  entry.storedBytes = stored.length;
                  entry.inputItems = null;
                  entry.outputItems = null;
                  compressedEntriesCount += 1;
                  summary.processed += 1;
                  summary.compressed += 1;
                }
              }
            }
            step(nextIndex);
          });
          raw = null;
        });
        return;
      }
      finish();
    };

    step(0);
  });

  inFlightBatchPromise = promise;
  return promise;
}

function touchTree(rootId, { touchedAt = null, schedule = true } = {}) {
  if (!rootId) return;
  treeLru.delete(rootId);
  treeLru.set(rootId, true);
  if (hotTrees.has(rootId)) {
    const ts = touchedAt ?? nowMs();
    hotTrees.delete(rootId);
    hotTrees.set(rootId, ts);
    if (schedule) scheduleCompressionSweep(ts);
  } else if (schedule) {
    scheduleCompressionSweep(touchedAt ?? nowMs());
  }
}

function pinTree(rootId) {
  if (!rootId) return;
  pinnedTrees.set(rootId, (pinnedTrees.get(rootId) || 0) + 1);
}

function unpinTree(rootId) {
  const count = pinnedTrees.get(rootId) || 0;
  if (count <= 1) {
    pinnedTrees.delete(rootId);
    if (rootId && hotTrees.has(rootId)) scheduleCompressionSweep();
  } else {
    pinnedTrees.set(rootId, count - 1);
  }
}

function treeIsPinned(rootId) {
  return (pinnedTrees.get(rootId) || 0) > 0;
}

function linkChild(parentId, id) {
  if (!parentId) return;
  let children = childrenById.get(parentId);
  if (!children) {
    children = new Set();
    childrenById.set(parentId, children);
  }
  children.add(id);
}

function unlinkChild(parentId, id) {
  if (!parentId) return;
  const children = childrenById.get(parentId);
  if (!children) return;
  children.delete(id);
  if (!children.size) childrenById.delete(parentId);
}

function removeSubtree(rootId) {
  const pending = [rootId];
  const removed = new Set();
  const affectedRoots = new Set();
  let removedEntries = 0;
  while (pending.length) {
    const id = pending.pop();
    if (removed.has(id)) continue;
    removed.add(id);
    const children = childrenById.get(id);
    if (children) pending.push(...children);
  }
  for (const id of removed) {
    const entry = histories.get(id);
    if (!entry) continue;
    affectedRoots.add(entry.rootId);
    removeHotEntryAccounting(entry);
    adjustTreeLogicalBytes(entry.rootId, -entry.bytes);
    unlinkChild(entry.parentId, id);
    childrenById.delete(id);
    totalBytes -= entry.bytes;
    totalStoredBytes -= entry.storedBytes;
    if (entry.compressedPayload) compressedEntriesCount -= 1;
    histories.delete(id);
    rememberEvictedId(id);
    removedEntries += 1;
  }
  evictedEntriesTotal += removedEntries;
  for (const affectedRoot of affectedRoots) {
    const entry = histories.get(affectedRoot);
    if (!entry || entry.rootId !== affectedRoot) {
      treeLru.delete(affectedRoot);
      hotTrees.delete(affectedRoot);
      treeLogicalBytes.delete(affectedRoot);
      treeHotBytes.delete(affectedRoot);
      treeHotEntries.delete(affectedRoot);
    }
  }
  if (!histories.has(rootId)) {
    treeLru.delete(rootId);
    hotTrees.delete(rootId);
    treeLogicalBytes.delete(rootId);
    treeHotBytes.delete(rootId);
    treeHotEntries.delete(rootId);
  }
  if (hotTrees.size === 0) cancelCompressionSweep();
}

function assignSubtreeRoot(id, rootId, touchedAt = nowMs()) {
  const pending = [id];
  const seen = new Set();
  while (pending.length) {
    const currentId = pending.pop();
    if (seen.has(currentId)) continue;
    seen.add(currentId);
    const entry = histories.get(currentId);
    if (entry && entry.rootId !== rootId) {
      removeHotEntryAccounting(entry);
      adjustTreeLogicalBytes(entry.rootId, -entry.bytes);
      entry.rootId = rootId;
      adjustTreeLogicalBytes(rootId, entry.bytes);
      addHotEntryAccounting(entry, touchedAt);
    }
    const children = childrenById.get(currentId);
    if (children) pending.push(...children);
  }
}

function subtreeUsage(rootId) {
  const pending = [rootId];
  const seen = new Set();
  let bytes = 0;
  let entries = 0;
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = histories.get(id);
    if (entry) {
      entries += 1;
      bytes += entry.bytes;
    }
    const children = childrenById.get(id);
    if (children) pending.push(...children);
  }
  return { bytes, entries };
}

function makeRoomFor({ additionalBytes, additionalEntries, protectedRoots }) {
  let projectedBytes = totalBytes + additionalBytes;
  let projectedEntries = histories.size + additionalEntries;
  if (projectedEntries <= maxEntries && projectedBytes <= maxBytes) return true;

  const candidates = [];
  for (const rootId of treeLru.keys()) {
    if (protectedRoots.has(rootId) || treeIsPinned(rootId)) continue;
    const usage = subtreeUsage(rootId);
    candidates.push(rootId);
    projectedBytes -= usage.bytes;
    projectedEntries -= usage.entries;
    if (projectedEntries <= maxEntries && projectedBytes <= maxBytes) break;
  }
  if (projectedEntries > maxEntries || projectedBytes > maxBytes) return false;
  for (const rootId of candidates) removeSubtree(rootId);
  return true;
}

export function clearResponseHistory() {
  if (pinnedTrees.size > 0) {
    const error = new Error("Response history is active; retry cleanup after current requests finish");
    error.code = "ccdx_cache_busy";
    throw error;
  }
  const removed = { entries: histories.size, bytes: totalBytes };
  cancelCompressionSweep();
  compressionGeneration += 1;
  histories.clear();
  childrenById.clear();
  treeLru.clear();
  hotTrees.clear();
  treeLogicalBytes.clear();
  treeHotBytes.clear();
  treeHotEntries.clear();
  pinnedTrees.clear();
  evictedIds.clear();
  totalBytes = 0;
  totalStoredBytes = 0;
  totalHotBytes = 0;
  compressedEntriesCount = 0;
  evictedEntriesTotal = 0;
  lookupMisses = 0;
  evictedLookupMisses = 0;
  return removed;
}

export function clearResponseHistoryForTests() {
  clearResponseHistory();
  maxBytes = DEFAULT_MAX_BYTES;
  maxEntries = DEFAULT_MAX_ENTRIES;
  hotMaxTrees = DEFAULT_HOT_MAX_TREES;
  hotMaxBytes = DEFAULT_HOT_MAX_BYTES;
  coldIdleMs = DEFAULT_COLD_IDLE_MS;
  overflowIdleMs = DEFAULT_OVERFLOW_IDLE_MS;
  batchMaxEntries = DEFAULT_BATCH_MAX_ENTRIES;
  batchMaxBytes = DEFAULT_BATCH_MAX_BYTES;
  batchIntervalMs = DEFAULT_BATCH_INTERVAL_MS;
  nowFn = () => Date.now();
}

export function setResponseHistoryMaxBytes(nextMaxBytes) {
  const parsed = Number(nextMaxBytes);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new TypeError("Response history cache limit must be a positive safe integer");
  }
  if (parsed < totalBytes) {
    const error = new Error(`Response history currently uses ${totalBytes} bytes, above the requested ${parsed}-byte limit`);
    error.code = "ccdx_cache_limit_below_usage";
    throw error;
  }
  const previousMaxBytes = maxBytes;
  maxBytes = parsed;
  scheduleCompressionSweep();
  return { previousMaxBytes, maxBytes };
}

export function configureResponseHistoryForTests({
  maxBytes: nextMaxBytes,
  maxEntries: nextMaxEntries,
  hotMaxTrees: nextHotMaxTrees,
  hotMaxBytes: nextHotMaxBytes,
  coldIdleMs: nextColdIdleMs,
  overflowIdleMs: nextOverflowIdleMs,
  batchMaxEntries: nextBatchMaxEntries,
  batchMaxBytes: nextBatchMaxBytes,
  batchIntervalMs: nextBatchIntervalMs,
  now: nextNow,
} = {}) {
  if (nextMaxBytes !== undefined) maxBytes = parsePositiveInteger(nextMaxBytes, DEFAULT_MAX_BYTES);
  if (nextMaxEntries !== undefined) maxEntries = parsePositiveInteger(nextMaxEntries, DEFAULT_MAX_ENTRIES);
  if (nextHotMaxTrees !== undefined) hotMaxTrees = parsePositiveInteger(nextHotMaxTrees, DEFAULT_HOT_MAX_TREES);
  if (nextHotMaxBytes !== undefined) hotMaxBytes = parsePositiveInteger(nextHotMaxBytes, DEFAULT_HOT_MAX_BYTES);
  if (nextColdIdleMs !== undefined) coldIdleMs = parseNonNegativeMs(nextColdIdleMs, DEFAULT_COLD_IDLE_MS);
  if (nextOverflowIdleMs !== undefined) overflowIdleMs = parseNonNegativeMs(nextOverflowIdleMs, DEFAULT_OVERFLOW_IDLE_MS);
  if (nextBatchMaxEntries !== undefined) batchMaxEntries = parsePositiveInteger(nextBatchMaxEntries, DEFAULT_BATCH_MAX_ENTRIES);
  if (nextBatchMaxBytes !== undefined) batchMaxBytes = parsePositiveInteger(nextBatchMaxBytes, DEFAULT_BATCH_MAX_BYTES);
  if (nextBatchIntervalMs !== undefined) batchIntervalMs = parseNonNegativeMs(nextBatchIntervalMs, DEFAULT_BATCH_INTERVAL_MS);
  if (typeof nextNow === "function") nowFn = nextNow;
  scheduleCompressionSweep();
}

export function runResponseHistoryCompressionBatchForTests({ scheduleNext = true } = {}) {
  return runCompressionBatch({ scheduleNext });
}

export async function flushResponseHistoryCompressionForTests() {
  let batches = 0;
  let processed = 0;
  let compressed = 0;
  let incompressible = 0;
  for (;;) {
    if (compressionInFlight && inFlightBatchPromise) await inFlightBatchPromise;
    const step = await runCompressionBatch({ scheduleNext: false });
    if (step.processed === 0 && !step.hasMore) break;
    batches += 1;
    processed += step.processed;
    compressed += step.compressed;
    incompressible += step.incompressible;
    if (!step.hasMore || step.processed === 0) break;
  }
  scheduleCompressionSweep();
  return { batches, processed, compressed, incompressible };
}

export function responseHistoryStats() {
  let largestTreeBytes = 0;
  for (const bytes of treeLogicalBytes.values()) largestTreeBytes = Math.max(largestTreeBytes, bytes);
  return { entries: histories.size, bytes: totalBytes, stored_bytes: totalStoredBytes,
    compressed_entries: compressedEntriesCount,
    hot_trees: hotTrees.size,
    hot_bytes: totalHotBytes,
    evicted: evictedIds.size,
    evicted_entries_total: evictedEntriesTotal,
    lookup_misses: lookupMisses,
    evicted_lookup_misses: evictedLookupMisses,
    tree_count: treeLogicalBytes.size,
    largest_tree_bytes: largestTreeBytes,
    pinnedTrees: pinnedTrees.size, maxBytes, maxEntries };
}

export function responseHistoryRootId(responseId) {
  return histories.get(readableHistoryKey(responseId))?.rootId || null;
}

function responseHistoryChain(responseId) {
  const chain = [];
  const seen = new Set();
  let currentId = readableHistoryKey(responseId);
  while (currentId) {
    if (seen.has(currentId)) throw httpError(`Cycle detected in local response history: ${currentId}`, 500);
    seen.add(currentId);
    const entry = histories.get(currentId);
    if (!entry) {
      lookupMisses += 1;
      const wasEvicted = evictedIds.has(currentId);
      if (wasEvicted) evictedLookupMisses += 1;
      const reason = wasEvicted ? " was evicted after reaching the local history limit" : " is not available";
      throw httpError(`previous_response_id${reason}: ${String(currentId).split("\0").at(-1)}`, 400);
    }
    chain.push(entry);
    currentId = entry.parentId;
  }
  return { chain, rootId: chain[0]?.rootId };
}

export function acquireResponseHistorySnapshot(responseId, { assertActive, signal } = {}) {
  assertActive?.();
  if (signal?.aborted) throw signal.reason || new DOMException("The operation was aborted", "AbortError");
  const { chain, rootId } = responseHistoryChain(responseId);
  const entries = chain.slice().reverse();
  const bytes = chain.reduce((total, entry) => total + entry.bytes, 0);
  pinTree(rootId);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", release);
    unpinTree(rootId);
  };
  signal?.addEventListener("abort", release, { once: true });

  return Object.freeze({
    responseId,
    rootId,
    bytes,
    materialize({ assertActive: assertSnapshotActive, routeMetadata } = {}) {
      assertSnapshotActive?.();
      if (released) throw new Error("Response history snapshot has been released");
      const items = [];
      const touchedAt = nowMs();
      let hydrated = false;
      try {
        for (let index = 0; index < entries.length; index += 1) {
          if ((index & 63) === 0) assertSnapshotActive?.();
          const entry = entries[index];
          if (entry.compressedPayload && hydrateEntry(entry, touchedAt)) hydrated = true;
          routeMetadata?.push({
            affinity: entry.routeAffinity || null,
            hasOpaque: entry.hasOpaque === true,
          });
          items.push(...entry.inputItems, ...entry.outputItems);
        }
        assertSnapshotActive?.();
        const materialized = cloneJson(items);
        assertSnapshotActive?.();
        touchTree(rootId, { touchedAt });
        return materialized;
      } catch (error) {
        if (hydrated) scheduleCompressionSweep(touchedAt);
        throw error;
      }
    },
    release,
  });
}

export function materializeResponseHistory(responseId, { assertActive, routeMetadata } = {}) {
  assertActive?.();
  const { chain, rootId } = responseHistoryChain(responseId);
  const items = [];
  const touchedAt = nowMs();
  let hydrated = false;
  try {
    for (let index = 0; index < chain.length; index += 1) {
      if ((index & 63) === 0) assertActive?.();
      const entry = chain[chain.length - index - 1];
      if (entry.compressedPayload && hydrateEntry(entry, touchedAt)) hydrated = true;
      routeMetadata?.push({
        affinity: entry.routeAffinity || null,
        hasOpaque: entry.hasOpaque === true,
      });
      items.push(...entry.inputItems, ...entry.outputItems);
    }
    assertActive?.();
    const materialized = cloneJson(items);
    assertActive?.();
    touchTree(rootId, { touchedAt });
    return materialized;
  } catch (error) {
    if (hydrated) scheduleCompressionSweep(touchedAt);
    throw error;
  }
}

export function rememberResponseHistoryNode({
  id,
  parentId,
  inputItems,
  outputItems,
  hasOpaque = false,
  routeAffinity = null,
  takeOwnership = false,
}) {
  if (!id || !Array.isArray(inputItems)) return false;
  id = historyKey(id);
  parentId = parentId ? historyKey(parentId) : null;
  const existing = histories.get(id);
  const parentEntry = parentId ? histories.get(parentId) : null;
  if (parentId && !parentEntry) {
    if (!existing) rememberEvictedId(id);
    return false;
  }
  if (parentId) {
    if (parentId === id) return false;
    if (existing) {
      let cursor = parentId;
      const seen = new Set([id]);
      while (cursor) {
        if (seen.has(cursor)) return false;
        seen.add(cursor);
        cursor = histories.get(cursor)?.parentId || null;
      }
    }
  }
  clearResponsesToolOutputPartsCache(inputItems);
  clearResponsesToolOutputPartsCache(outputItems);
  const { bytes, maxItemBytes } = measureHistoryEntryBytes(inputItems, outputItems, routeAffinity, hasOpaque);
  if (bytes > maxBytes) {
    if (!existing) rememberEvictedId(id);
    else if (!treeIsPinned(existing.rootId)) removeSubtree(id);
    return false;
  }
  const rootId = parentEntry?.rootId || id;
  const entry = {
    parentId: parentId || null,
    rootId,
    inputItems: takeOwnership ? inputItems : cloneJson(inputItems),
    outputItems: takeOwnership ? outputItems : cloneJson(outputItems),
    hasOpaque: hasOpaque === true,
    routeAffinity: routeAffinity ? cloneJson(routeAffinity) : null,
    bytes,
    storedBytes: bytes,
    maxItemBytes,
    compressedPayload: null,
    incompressible: false,
  };
  const oldRootId = existing?.rootId;
  const protectedRoots = new Set([rootId]);
  if (oldRootId) protectedRoots.add(oldRootId);
  if (!makeRoomFor({
    additionalBytes: bytes - (existing?.bytes || 0),
    additionalEntries: existing ? 0 : 1,
    protectedRoots,
  })) {
    if (!existing) {
      if (parentEntry && !treeIsPinned(rootId)) removeSubtree(rootId);
      rememberEvictedId(id);
    }
    return false;
  }
  const touchedAt = nowMs();
  if (existing) {
    removeHotEntryAccounting(existing);
    adjustTreeLogicalBytes(existing.rootId, -existing.bytes);
    totalBytes -= existing.bytes;
    totalStoredBytes -= existing.storedBytes;
    if (existing.compressedPayload) compressedEntriesCount -= 1;
    unlinkChild(existing.parentId, id);
  }
  histories.set(id, entry);
  linkChild(entry.parentId, id);
  adjustTreeLogicalBytes(entry.rootId, entry.bytes);
  addHotEntryAccounting(entry, touchedAt);
  if (oldRootId && oldRootId !== rootId) {
    assignSubtreeRoot(id, rootId, touchedAt);
    const oldRoot = histories.get(oldRootId);
    if (!oldRoot || oldRoot.rootId !== oldRootId) {
      treeLru.delete(oldRootId);
      hotTrees.delete(oldRootId);
      treeLogicalBytes.delete(oldRootId);
      treeHotBytes.delete(oldRootId);
      treeHotEntries.delete(oldRootId);
    }
  }
  totalBytes += entry.bytes;
  totalStoredBytes += entry.storedBytes;
  evictedIds.delete(id);
  touchTree(rootId, { touchedAt });
  return true;
}

function exportEntry(entry) {
  const { inputItems, outputItems } = decodeEntryPayloads(entry);
  return {
    parentId: entry.parentId,
    rootId: entry.rootId,
    inputItems,
    outputItems,
    hasOpaque: entry.hasOpaque,
    routeAffinity: entry.routeAffinity,
    bytes: entry.bytes,
  };
}

// Private process handoff only: no HTTP route or plaintext persistence.
export function exportResponseHistory() {
  if (pinnedTrees.size) throw new Error('Response history is busy');
  let bytes = totalBytes;
  const entries = [];
  for (const [id, entry] of histories) {
    bytes += Buffer.byteLength(id) + Buffer.byteLength(entry.parentId || '') + Buffer.byteLength(entry.rootId) + 512;
    if (bytes > 64 * 1024 * 1024) throw new Error('state_too_large');
    entries.push([id, exportEntry(entry)]);
  }
  return { version: 1, bytes, entries, roots: [...treeLru.keys()], evicted: [...evictedIds],
    counters: { evictedEntriesTotal, lookupMisses, evictedLookupMisses } };
}
export function importResponseHistory(state) {
  if (histories.size || pinnedTrees.size || state?.version !== 1 || !Array.isArray(state.entries) || state.entries.length > maxEntries
    || !Array.isArray(state.roots) || !Array.isArray(state.evicted) || state.evicted.length > 256) throw new Error('Invalid response-history handoff');
  const restored = new Map();let bytes = 0;
  const idOK = id => typeof id === 'string' && id.length > 0 && id.length <= 2048;
  for (const pair of state.entries) {
    if (!Array.isArray(pair) || pair.length !== 2 || !idOK(pair[0]) || restored.has(pair[0])) throw new Error('Invalid response-history handoff');
    const [id, entry] = pair;
    if (!entry || !Array.isArray(entry.inputItems) || !(entry.outputItems === undefined || Array.isArray(entry.outputItems))
      || !(entry.parentId === null || idOK(entry.parentId)) || !idOK(entry.rootId) || typeof entry.hasOpaque !== 'boolean'
      || !(entry.routeAffinity === null || typeof entry.routeAffinity === 'object')) throw new Error('Invalid response-history handoff');
    const owned = {
      parentId: entry.parentId,
      rootId: entry.rootId,
      inputItems: structuredClone(entry.inputItems),
      outputItems: entry.outputItems === undefined ? undefined : structuredClone(entry.outputItems),
      hasOpaque: entry.hasOpaque,
      routeAffinity: entry.routeAffinity === null ? null : structuredClone(entry.routeAffinity),
      bytes: 0,
      storedBytes: 0,
      compressedPayload: null,
      incompressible: false,
    };
    const measured = measureHistoryEntryBytes(owned.inputItems, owned.outputItems, owned.routeAffinity, owned.hasOpaque);
    owned.bytes = measured.bytes;
    owned.storedBytes = owned.bytes;
    owned.maxItemBytes = measured.maxItemBytes;
    bytes += owned.bytes;if (bytes > maxBytes) throw new Error('Response-history handoff exceeds this version\'s limit');
    restored.set(id, owned);
  }
  const roots = new Map();
  for (const [id, entry] of restored) {
    let at = id;const seen = new Set(), chain = [];
    while (!roots.has(at)) {
      if (seen.has(at)) throw new Error('Cyclic response-history handoff');
      seen.add(at);chain.push(at);const current = restored.get(at);
      if (!current) throw new Error('Incomplete response-history handoff');
      if (!current.parentId) { roots.set(at, at);break; }at = current.parentId;
    }
    for (const item of chain) roots.set(item, roots.get(at));
    if (entry.rootId !== roots.get(id)) throw new Error('Invalid response-history root');
  }
  if (state.roots.some(id => !idOK(id) || roots.get(id) !== id) || new Set(state.roots).size !== state.roots.length
    || state.evicted.some(id => !idOK(id) || restored.has(id))) throw new Error('Invalid response-history handoff');
  const importedAt = nowMs();
  for (const [id, entry] of restored) {
    histories.set(id, entry);
    linkChild(entry.parentId, id);
    adjustTreeLogicalBytes(entry.rootId, entry.bytes);
    addHotEntryAccounting(entry, importedAt);
  }
  totalBytes = bytes;
  totalStoredBytes = bytes;
  compressedEntriesCount = 0;
  for (const id of state.roots) touchTree(id, { touchedAt: importedAt, schedule: false });
  for (const [id, root] of roots) if (id === root && !treeLru.has(id)) touchTree(id, { touchedAt: importedAt, schedule: false });
  scheduleCompressionSweep(importedAt);
  for (const id of state.evicted) evictedIds.add(id);
  const count = name => Number.isSafeInteger(state.counters?.[name]) && state.counters[name] >= 0 ? state.counters[name] : 0;
  evictedEntriesTotal = count('evictedEntriesTotal');lookupMisses = count('lookupMisses');evictedLookupMisses = count('evictedLookupMisses');
}
