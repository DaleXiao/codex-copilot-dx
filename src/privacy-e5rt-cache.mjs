import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  hasForeignActivePrivacyLease,
  isProtectedLegacyTarget,
  isSafeCacheDirectory,
  listOrphanedCoremlPackageDirs,
  withExclusivePrivacyDirectories,
} from "./privacy-cache-maintenance.mjs";

export const DEFAULT_E5RT_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_E5RT_MAX_MODEL_DIRS = 20;
export const DEFAULT_COREML_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_COREML_MAX_DIRS = 10;
export const DEFAULT_TMP_FALLBACK_AGE_MS = 10 * 60 * 1000;
export const DEFAULT_DEBRIS_GRACE_MS = 60 * 1000;

const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ENTRIES = 16_384;
const MACOS_BUILD_VERSION_RE = /^\d{2}[A-Z]\d+[a-z]?$/;
const TMP_BUNDLE_PID_RE = /^\.tmp\.(\d+)_/;

let cachedMacOsBuildVersion;

export function formatCacheBytes(bytes) {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let scaled = value / 1024;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024;
    unitIndex++;
  }
  const decimals = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(decimals)} ${units[unitIndex]}`;
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function readMacOsProductBuildVersion({ platform = process.platform, execFileSyncFn } = {}) {
  if (platform !== "darwin") return null;
  if (!execFileSyncFn && cachedMacOsBuildVersion !== undefined) return cachedMacOsBuildVersion;
  let value = null;
  try {
    const exec = execFileSyncFn || execFileSync;
    const raw = exec("/usr/bin/sw_vers", ["-buildVersion"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed) value = trimmed;
  } catch {
    value = null;
  }
  if (!execFileSyncFn) cachedMacOsBuildVersion = value;
  return value;
}

function hardlinkKey(stat) {
  if (!stat || typeof stat.nlink !== "bigint" || stat.nlink <= 1n) return null;
  if (typeof stat.ino !== "bigint" || stat.ino <= 0n) return null;
  const dev = typeof stat.dev === "bigint" ? stat.dev : 0n;
  return `${dev}:${stat.ino}`;
}

function inspectTreeMetrics(dirPath, { maxDepth = DEFAULT_MAX_DEPTH, maxEntries = DEFAULT_MAX_ENTRIES, seenInodes } = {}) {
  const seen = seenInodes instanceof Set ? seenInodes : new Set();
  let rootStat;
  try {
    rootStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  } catch {
    return { bytes: 0, fileCount: 0, newestMtimeMs: 0, hasAnalyticsMil: false, hasMilHash: false };
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { bytes: 0, fileCount: 0, newestMtimeMs: 0, hasAnalyticsMil: false, hasMilHash: false };
  }
  const stack = [{ dir: dirPath, depth: 0 }];
  let bytes = 0;
  let fileCount = 0;
  let newestMtimeMs = rootStat.mtimeMs;
  let hasAnalyticsMil = false;
  let hasMilHash = false;
  let visited = 0;
  while (stack.length > 0 && visited < maxEntries) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      const childPath = path.join(dir, entry.name);
      if (entry.isFile()) {
        try {
          const stat = fs.lstatSync(childPath, { bigint: true });
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          fileCount++;
          const mtimeMs = Number(stat.mtimeMs);
          if (mtimeMs > newestMtimeMs) newestMtimeMs = mtimeMs;
          const size = Number(stat.size);
          if (entry.name === "analytics.mil" && size > 0) hasAnalyticsMil = true;
          if (entry.name === "model.milhash" && size > 0) hasMilHash = true;
          const key = hardlinkKey(stat);
          if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
          }
          bytes += size;
        } catch {}
      } else if (entry.isDirectory() && depth < maxDepth) {
        try {
          const stat = fs.lstatSync(childPath);
          if (!stat.isSymbolicLink() && stat.isDirectory()) {
            if (stat.mtimeMs > newestMtimeMs) newestMtimeMs = stat.mtimeMs;
            stack.push({ dir: childPath, depth: depth + 1 });
          }
        } catch {}
      }
    }
  }
  return { bytes, fileCount, newestMtimeMs, hasAnalyticsMil, hasMilHash };
}

function parseTmpBundlePid(name) {
  const match = TMP_BUNDLE_PID_RE.exec(name);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function analyzeE5rtHashDir(hashDirPath, { nowMs, processAlive, tmpFallbackAgeMs, debrisGraceMs, seenInodes }) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(hashDirPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  let entries;
  try {
    entries = fs.readdirSync(hashDirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  let bytes = 0;
  let newestMtimeMs = rootStat.mtimeMs;
  let finalBundleCount = 0;
  let hasAnalyticsMil = false;
  let hasMilHash = false;
  let otherFileCount = 0;
  let hasLiveTmp = false;
  const deadTmpBundles = [];
  const liveTmpBundles = [];

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childPath = path.join(hashDirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".tmp.")) {
        const metrics = inspectTreeMetrics(childPath, { seenInodes });
        bytes += metrics.bytes;
        if (metrics.newestMtimeMs > newestMtimeMs) newestMtimeMs = metrics.newestMtimeMs;
        const pid = parseTmpBundlePid(entry.name);
        const live = pid !== null
          ? processAlive(pid)
          : (nowMs - metrics.newestMtimeMs) < tmpFallbackAgeMs;
        if (live) {
          hasLiveTmp = true;
          liveTmpBundles.push({ path: childPath, parentDir: hashDirPath, pid, bytes: metrics.bytes });
        } else {
          deadTmpBundles.push({ path: childPath, parentDir: hashDirPath, pid, bytes: metrics.bytes });
        }
      } else if (entry.name.endsWith(".bundle")) {
        const metrics = inspectTreeMetrics(childPath, { seenInodes });
        bytes += metrics.bytes;
        if (metrics.newestMtimeMs > newestMtimeMs) newestMtimeMs = metrics.newestMtimeMs;
        if (metrics.fileCount > 0) {
          finalBundleCount++;
          if (metrics.hasAnalyticsMil) hasAnalyticsMil = true;
        }
      } else {
        const metrics = inspectTreeMetrics(childPath, { seenInodes });
        bytes += metrics.bytes;
        if (metrics.newestMtimeMs > newestMtimeMs) newestMtimeMs = metrics.newestMtimeMs;
        if (metrics.fileCount > 0) otherFileCount += metrics.fileCount;
        if (metrics.hasAnalyticsMil) hasAnalyticsMil = true;
        if (metrics.hasMilHash) hasMilHash = true;
      }
    } else if (entry.isFile()) {
      try {
        const stat = fs.lstatSync(childPath, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const size = Number(stat.size);
        const mtimeMs = Number(stat.mtimeMs);
        if (mtimeMs > newestMtimeMs) newestMtimeMs = mtimeMs;
        if (entry.name === "model.milhash" && size > 0) {
          hasMilHash = true;
        } else {
          otherFileCount++;
        }
        const key = hardlinkKey(stat);
        if (!key || !seenInodes.has(key)) {
          if (key) seenInodes.add(key);
          bytes += size;
        }
      } catch {}
    }
  }

  const hasValidContent = finalBundleCount > 0 || hasMilHash || otherFileCount > 0;
  const isEmptyDebris = !hasLiveTmp && !hasValidContent && (deadTmpBundles.length > 0 || (nowMs - newestMtimeMs) >= debrisGraceMs);

  return {
    path: hashDirPath,
    bytes,
    mtimeMs: newestMtimeMs,
    finalBundleCount,
    hasAnalyticsMil,
    hasMilHash,
    hasLiveTmp,
    hasValidContent,
    isEmptyDebris,
    deadTmpBundles,
    liveTmpBundles,
  };
}

function scanBuildForTmpAndBytes(buildDirPath, { nowMs, processAlive, tmpFallbackAgeMs, seenInodes }) {
  let bytes = 0;
  let hasLiveTmp = false;
  const deadTmpBundles = [];
  const liveTmpBundles = [];
  let entries;
  try {
    entries = fs.readdirSync(buildDirPath, { withFileTypes: true });
  } catch {
    return { bytes: 0, hasLiveTmp: false, deadTmpBundles, liveTmpBundles };
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childPath = path.join(buildDirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".tmp.")) {
        const metrics = inspectTreeMetrics(childPath, { seenInodes });
        bytes += metrics.bytes;
        const pid = parseTmpBundlePid(entry.name);
        const live = pid !== null ? processAlive(pid) : (nowMs - metrics.newestMtimeMs) < tmpFallbackAgeMs;
        if (live) {
          hasLiveTmp = true;
          liveTmpBundles.push({ path: childPath, parentDir: buildDirPath, pid, bytes: metrics.bytes });
        } else {
          deadTmpBundles.push({ path: childPath, parentDir: buildDirPath, pid, bytes: metrics.bytes });
        }
        continue;
      }
      const analyzed = analyzeE5rtHashDir(childPath, {
        nowMs,
        processAlive,
        tmpFallbackAgeMs,
        debrisGraceMs: 0,
        seenInodes,
      });
      if (!analyzed) continue;
      bytes += analyzed.bytes;
      if (analyzed.hasLiveTmp) hasLiveTmp = true;
      deadTmpBundles.push(...analyzed.deadTmpBundles);
      liveTmpBundles.push(...analyzed.liveTmpBundles);
    } else if (entry.isFile()) {
      try {
        const stat = fs.lstatSync(childPath, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const key = hardlinkKey(stat);
        if (!key || !seenInodes.has(key)) {
          if (key) seenInodes.add(key);
          bytes += Number(stat.size);
        }
      } catch {}
    }
  }
  return { bytes, hasLiveTmp, deadTmpBundles, liveTmpBundles };
}

export function inspectPrivacyCompiledCache(paths, options = {}) {
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const processAlive = typeof options.processAlive === "function" ? options.processAlive : isProcessAlive;
  const maxE5rtBytes = Number.isSafeInteger(options.maxE5rtBytes) && options.maxE5rtBytes > 0 ? options.maxE5rtBytes : DEFAULT_E5RT_MAX_BYTES;
  const maxE5rtModelDirs = Number.isSafeInteger(options.maxE5rtModelDirs) && options.maxE5rtModelDirs > 0 ? options.maxE5rtModelDirs : DEFAULT_E5RT_MAX_MODEL_DIRS;
  const maxCoremlBytes = Number.isSafeInteger(options.maxCoremlBytes) && options.maxCoremlBytes > 0 ? options.maxCoremlBytes : DEFAULT_COREML_MAX_BYTES;
  const maxCoremlDirs = Number.isSafeInteger(options.maxCoremlDirs) && options.maxCoremlDirs > 0 ? options.maxCoremlDirs : DEFAULT_COREML_MAX_DIRS;
  const tmpFallbackAgeMs = Number.isSafeInteger(options.tmpFallbackAgeMs) && options.tmpFallbackAgeMs >= 0 ? options.tmpFallbackAgeMs : DEFAULT_TMP_FALLBACK_AGE_MS;
  const debrisGraceMs = Number.isSafeInteger(options.debrisGraceMs) && options.debrisGraceMs >= 0 ? options.debrisGraceMs : DEFAULT_DEBRIS_GRACE_MS;
  const activeBuild = options.activeBuild !== undefined
    ? options.activeBuild
    : readMacOsProductBuildVersion({ platform: options.platform ?? process.platform, execFileSyncFn: options.execFileSyncFn });
  const purgeMissingAnalytics = options.purgeMissingAnalytics === true;
  const includeRecentOrphanCoremlPkg = options.includeRecentOrphanCoremlPkg === true;

  const empty = {
    exists: false,
    activeBuild,
    totalBytes: 0,
    e5rtBytes: 0,
    coremlBytes: 0,
    orphanedCoremlPkgBytes: 0,
    e5rtModelDirCount: 0,
    coremlDirCount: 0,
    staleBuildDirs: [],
    deadTmpBundles: [],
    liveTmpBundles: [],
    emptyModelDirs: [],
    missingAnalytics: false,
    missingAnalyticsDirs: [],
    overBudgetE5rtDirs: [],
    orphanedCoremlPkgDirs: [],
    excessCoremlDirs: [],
    hasTier1Work: false,
    hasTier2Work: false,
    needsPrune: false,
    reclaimableBytes: 0,
  };
  if (!paths || typeof paths !== "object") return empty;

  let exists = false;
  let e5rtBytes = 0;
  let coremlBytes = 0;
  let orphanedCoremlPkgBytes = 0;
  let e5rtModelDirCount = 0;
  let coremlDirCount = 0;

  const staleBuildDirs = [];
  const deadTmpBundles = [];
  const liveTmpBundles = [];
  const emptyModelDirs = [];
  const missingAnalyticsDirs = [];
  const overBudgetE5rtDirs = [];
  const orphanedCoremlPkgDirs = [];
  const excessCoremlDirs = [];
  let missingAnalytics = false;

  const managedSeen = new Set();

  // 1. Inspect managed privacy-v2 CoreML cache (<model>/coreml).
  if (
    typeof paths.coremlCache === "string"
    && paths.coremlCache
    && typeof paths.model === "string"
    && paths.model
    && !isProtectedLegacyTarget(paths.coremlCache, paths)
    && isSafeCacheDirectory(paths.coremlCache, paths.model)
  ) {
    exists = true;
    let entries = [];
    try {
      entries = fs.readdirSync(paths.coremlCache, { withFileTypes: true });
    } catch {}
    const coremlSubdirs = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childPath = path.join(paths.coremlCache, entry.name);
      if (entry.isDirectory()) {
        const metrics = inspectTreeMetrics(childPath, { seenInodes: new Set() });
        const dedupMetrics = inspectTreeMetrics(childPath, { seenInodes: managedSeen });
        coremlBytes += dedupMetrics.bytes;
        coremlSubdirs.push({
          name: entry.name,
          path: childPath,
          bytes: metrics.bytes,
          mtimeMs: metrics.newestMtimeMs,
        });
      } else if (entry.isFile()) {
        try {
          const stat = fs.lstatSync(childPath, { bigint: true });
          if (!stat.isSymbolicLink() && stat.isFile()) {
            const key = hardlinkKey(stat);
            if (!key || !managedSeen.has(key)) {
              if (key) managedSeen.add(key);
              coremlBytes += Number(stat.size);
            }
          }
        } catch {}
      }
    }
    coremlDirCount = coremlSubdirs.length;
    coremlSubdirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const budgetSeen = new Set();
    let keptCoremlCount = 0;
    let keptCoremlBytes = 0;
    for (const dir of coremlSubdirs) {
      const incremental = inspectTreeMetrics(dir.path, { seenInodes: budgetSeen }).bytes;
      if (keptCoremlCount < maxCoremlDirs && keptCoremlBytes + incremental <= maxCoremlBytes) {
        keptCoremlCount++;
        keptCoremlBytes += incremental;
      } else {
        excessCoremlDirs.push({ path: dir.path, bytes: incremental, mtimeMs: dir.mtimeMs });
      }
    }
  }

  // 2. Inspect orphaned ccdx-coreml-pkg-* temp compile dirs in paths.model.
  const hasActiveLease = includeRecentOrphanCoremlPkg
    ? false
    : hasForeignActivePrivacyLease(paths, { ignoreLeaseIds: options.ignoreLeaseIds, processAlive });
  for (const pkg of listOrphanedCoremlPackageDirs(paths)) {
    exists = true;
    const metrics = inspectTreeMetrics(pkg.path, { seenInodes: managedSeen });
    orphanedCoremlPkgBytes += metrics.bytes;
    const isOrphan = includeRecentOrphanCoremlPkg || !hasActiveLease || (nowMs - metrics.newestMtimeMs) >= tmpFallbackAgeMs;
    if (isOrphan) {
      orphanedCoremlPkgDirs.push({ path: pkg.path, bytes: metrics.bytes, mtimeMs: metrics.newestMtimeMs });
    }
  }

  // 3. Inspect managed privacy-v2 E5RT bundle cache.
  if (
    typeof paths.e5rtCache === "string"
    && paths.e5rtCache
    && !isProtectedLegacyTarget(paths.e5rtCache, paths)
    && isSafeCacheDirectory(paths.e5rtCache, path.dirname(paths.e5rtCache))
  ) {
    exists = true;
    let buildEntries = [];
    try {
      buildEntries = fs.readdirSync(paths.e5rtCache, { withFileTypes: true });
    } catch {}
    const activeHashDirs = [];

    for (const entry of buildEntries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(paths.e5rtCache, entry.name);
      if (!entry.isDirectory()) {
        if (entry.isFile()) {
          try {
            const stat = fs.lstatSync(entryPath, { bigint: true });
            if (!stat.isSymbolicLink() && stat.isFile()) {
              const key = hardlinkKey(stat);
              if (!key || !managedSeen.has(key)) {
                if (key) managedSeen.add(key);
                e5rtBytes += Number(stat.size);
              }
            }
          } catch {}
        }
        continue;
      }

      const isMacBuildName = MACOS_BUILD_VERSION_RE.test(entry.name);
      if (activeBuild && entry.name !== activeBuild && isMacBuildName) {
        const staleScan = scanBuildForTmpAndBytes(entryPath, { nowMs, processAlive, tmpFallbackAgeMs, seenInodes: managedSeen });
        e5rtBytes += staleScan.bytes;
        liveTmpBundles.push(...staleScan.liveTmpBundles);
        if (!staleScan.hasLiveTmp) {
          staleBuildDirs.push({ name: entry.name, path: entryPath, bytes: staleScan.bytes });
        } else {
          deadTmpBundles.push(...staleScan.deadTmpBundles);
        }
        continue;
      }

      if (activeBuild && entry.name !== activeBuild && !isMacBuildName) {
        // Non-OS-build directory (e.g. legacy or test fixture dir): account bytes and dead tmp only, never delete as stale OS build.
        const otherScan = scanBuildForTmpAndBytes(entryPath, { nowMs, processAlive, tmpFallbackAgeMs, seenInodes: managedSeen });
        e5rtBytes += otherScan.bytes;
        deadTmpBundles.push(...otherScan.deadTmpBundles);
        liveTmpBundles.push(...otherScan.liveTmpBundles);
        continue;
      }

      // Active OS build directory (or all build dirs when activeBuild is unknown).
      let hashEntries = [];
      try {
        hashEntries = fs.readdirSync(entryPath, { withFileTypes: true });
      } catch {}
      for (const hashEntry of hashEntries) {
        if (hashEntry.isSymbolicLink()) continue;
        const hashPath = path.join(entryPath, hashEntry.name);
        if (!hashEntry.isDirectory()) {
          if (hashEntry.isFile()) {
            try {
              const stat = fs.lstatSync(hashPath, { bigint: true });
              if (!stat.isSymbolicLink() && stat.isFile()) {
                const key = hardlinkKey(stat);
                if (!key || !managedSeen.has(key)) {
                  if (key) managedSeen.add(key);
                  e5rtBytes += Number(stat.size);
                }
              }
            } catch {}
          }
          continue;
        }
        const analyzed = analyzeE5rtHashDir(hashPath, {
          nowMs,
          processAlive,
          tmpFallbackAgeMs,
          debrisGraceMs,
          seenInodes: managedSeen,
        });
        if (!analyzed) continue;
        e5rtBytes += analyzed.bytes;
        deadTmpBundles.push(...analyzed.deadTmpBundles);
        liveTmpBundles.push(...analyzed.liveTmpBundles);
        if (analyzed.isEmptyDebris) {
          emptyModelDirs.push({ path: analyzed.path, bytes: analyzed.bytes, mtimeMs: analyzed.mtimeMs });
        } else {
          activeHashDirs.push(analyzed);
        }
      }
    }

    e5rtModelDirCount = activeHashDirs.length;
    const finalBundleDirs = activeHashDirs.filter(dir => dir.finalBundleCount > 0);
    const bundlesWithAnalytics = finalBundleDirs.filter(dir => dir.hasAnalyticsMil).length;
    // Healthy 1.7.0 installs produce 1 primary bucket WITH analytics.mil and 4 compact buckets WITHOUT analytics.mil.
    // Missing analytics is only unhealthy when compiled bundles exist yet ZERO of them contain analytics.mil.
    if (finalBundleDirs.length > 0 && bundlesWithAnalytics === 0) {
      missingAnalytics = true;
      for (const dir of finalBundleDirs) {
        if (!dir.hasLiveTmp) {
          missingAnalyticsDirs.push({ path: dir.path, bytes: dir.bytes, mtimeMs: dir.mtimeMs });
        }
      }
    }

    // Apply LRU size & directory budget (newest kept first) across active build hash dirs.
    activeHashDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let keptCount = 0;
    let keptBytes = 0;
    for (const dir of activeHashDirs) {
      const deadTmpBytes = dir.deadTmpBundles.reduce((sum, item) => sum + item.bytes, 0);
      const effectiveBytes = Math.max(0, dir.bytes - deadTmpBytes);
      if (dir.hasLiveTmp || (keptCount < maxE5rtModelDirs && keptBytes + effectiveBytes <= maxE5rtBytes)) {
        keptCount++;
        keptBytes += effectiveBytes;
      } else {
        overBudgetE5rtDirs.push({ path: dir.path, bytes: effectiveBytes, mtimeMs: dir.mtimeMs });
      }
    }
  }

  const hasTier1Work = deadTmpBundles.length > 0;
  const hasTier2Work = staleBuildDirs.length > 0
    || emptyModelDirs.length > 0
    || overBudgetE5rtDirs.length > 0
    || orphanedCoremlPkgDirs.length > 0
    || excessCoremlDirs.length > 0
    || (purgeMissingAnalytics && missingAnalyticsDirs.length > 0);
  const needsPrune = hasTier1Work || hasTier2Work || missingAnalytics;

  const reclaimedPaths = new Set();
  let reclaimableBytes = 0;
  const addReclaimable = items => {
    for (const item of items) {
      if (reclaimedPaths.has(item.path)) continue;
      reclaimedPaths.add(item.path);
      reclaimableBytes += item.bytes || 0;
    }
  };
  addReclaimable(staleBuildDirs);
  addReclaimable(deadTmpBundles);
  addReclaimable(emptyModelDirs);
  addReclaimable(overBudgetE5rtDirs);
  addReclaimable(orphanedCoremlPkgDirs);
  addReclaimable(excessCoremlDirs);
  if (purgeMissingAnalytics) addReclaimable(missingAnalyticsDirs);

  return {
    exists,
    activeBuild,
    totalBytes: e5rtBytes + coremlBytes + orphanedCoremlPkgBytes,
    e5rtBytes,
    coremlBytes,
    orphanedCoremlPkgBytes,
    e5rtModelDirCount,
    coremlDirCount,
    staleBuildDirs,
    deadTmpBundles,
    liveTmpBundles,
    emptyModelDirs,
    missingAnalytics,
    missingAnalyticsDirs,
    overBudgetE5rtDirs,
    orphanedCoremlPkgDirs,
    excessCoremlDirs,
    hasTier1Work,
    hasTier2Work,
    needsPrune,
    reclaimableBytes,
  };
}

async function safeRemoveDirectory(targetPath, expectedParent) {
  if (!isSafeCacheDirectory(targetPath, expectedParent)) return false;
  await fsPromises.rm(targetPath, { recursive: true, force: true });
  return true;
}

async function removeIfNowEmpty(dirPath, expectedParent) {
  if (!isSafeCacheDirectory(dirPath, expectedParent)) return false;
  try {
    const remaining = await fsPromises.readdir(dirPath);
    if (remaining.length === 0) {
      await fsPromises.rmdir(dirPath).catch(() => {});
      return true;
    }
  } catch {}
  return false;
}

export async function prunePrivacyCompiledCache(paths, options = {}) {
  const allowExclusive = options.allowExclusive === true;
  const purgeMissingAnalytics = options.purgeMissingAnalytics === true;
  const ignoreLeaseIds = options.ignoreLeaseIds ? new Set(options.ignoreLeaseIds) : undefined;
  const normalizedOptions = ignoreLeaseIds ? { ...options, ignoreLeaseIds } : options;
  const exclusiveTimeoutMs = Number.isSafeInteger(options.exclusiveTimeoutMs) && options.exclusiveTimeoutMs > 0
    ? options.exclusiveTimeoutMs
    : 100;

  const initial = inspectPrivacyCompiledCache(paths, {
    ...normalizedOptions,
    purgeMissingAnalytics,
  });

  const result = {
    inspected: initial,
    pruned: false,
    reclaimedBytes: 0,
    removedDeadTmp: 0,
    removedStaleBuilds: 0,
    removedEmptyDirs: 0,
    removedOverBudgetE5rt: 0,
    removedOrphanedCoremlPkg: 0,
    removedExcessCoreml: 0,
    removedMissingAnalytics: 0,
    tier2SkippedBusy: false,
  };
  if (!initial.exists || !initial.needsPrune) return result;

  // Tier 1 (always-safe): dead-PID .tmp.*.bundle dirs only.
  // Whole obsolete OS-build directories may still hold compiled bundles used by a
  // live shared-lease holder and are gated behind the Tier 2 exclusive lease.
  const touchedHashParents = new Set();
  for (const deadTmp of initial.deadTmpBundles) {
    if (await safeRemoveDirectory(deadTmp.path, deadTmp.parentDir)) {
      result.removedDeadTmp++;
      result.reclaimedBytes += deadTmp.bytes;
      result.pruned = true;
      touchedHashParents.add(deadTmp.parentDir);
    }
  }
  for (const parentDir of touchedHashParents) {
    const grandParent = path.dirname(parentDir);
    if (grandParent && path.resolve(path.dirname(grandParent)) === path.resolve(paths.e5rtCache)) {
      if (await removeIfNowEmpty(parentDir, grandParent)) {
        result.removedEmptyDirs++;
      }
    }
  }

  // Tier 2 (exclusive): obsolete OS build dirs, budget eviction, empty model dirs, orphaned ccdx-coreml-pkg-*, excess CoreML dirs, missing-analytics self-heal.
  if (!allowExclusive) return result;

  // Re-inspect cheaply if Tier 1 changed disk state, or check if Tier 2 work exists.
  const needsTier2Check = initial.hasTier2Work || listOrphanedCoremlPackageDirs(paths).length > 0;
  if (!needsTier2Check) return result;

  try {
    await withExclusivePrivacyDirectories(
      paths,
      async () => {
        const fresh = inspectPrivacyCompiledCache(paths, {
          ...normalizedOptions,
          purgeMissingAnalytics,
          includeRecentOrphanCoremlPkg: true,
        });
        const removedSet = new Set();
        for (const staleBuild of fresh.staleBuildDirs) {
          if (removedSet.has(staleBuild.path)) continue;
          if (await safeRemoveDirectory(staleBuild.path, paths.e5rtCache)) {
            removedSet.add(staleBuild.path);
            result.removedStaleBuilds++;
            result.reclaimedBytes += staleBuild.bytes;
            result.pruned = true;
          }
        }
        for (const dir of fresh.emptyModelDirs) {
          if (removedSet.has(dir.path)) continue;
          if (await safeRemoveDirectory(dir.path, path.dirname(dir.path))) {
            removedSet.add(dir.path);
            result.removedEmptyDirs++;
            result.reclaimedBytes += dir.bytes;
            result.pruned = true;
          }
        }
        if (purgeMissingAnalytics) {
          for (const dir of fresh.missingAnalyticsDirs) {
            if (removedSet.has(dir.path)) continue;
            if (await safeRemoveDirectory(dir.path, path.dirname(dir.path))) {
              removedSet.add(dir.path);
              result.removedMissingAnalytics++;
              result.reclaimedBytes += dir.bytes;
              result.pruned = true;
            }
          }
        }
        for (const dir of fresh.overBudgetE5rtDirs) {
          if (removedSet.has(dir.path)) continue;
          if (await safeRemoveDirectory(dir.path, path.dirname(dir.path))) {
            removedSet.add(dir.path);
            result.removedOverBudgetE5rt++;
            result.reclaimedBytes += dir.bytes;
            result.pruned = true;
          }
        }
        for (const pkg of fresh.orphanedCoremlPkgDirs) {
          if (removedSet.has(pkg.path)) continue;
          if (await safeRemoveDirectory(pkg.path, paths.model)) {
            removedSet.add(pkg.path);
            result.removedOrphanedCoremlPkg++;
            result.reclaimedBytes += pkg.bytes;
            result.pruned = true;
          }
        }
        for (const dir of fresh.excessCoremlDirs) {
          if (removedSet.has(dir.path)) continue;
          if (await safeRemoveDirectory(dir.path, paths.coremlCache)) {
            removedSet.add(dir.path);
            result.removedExcessCoreml++;
            result.reclaimedBytes += dir.bytes;
            result.pruned = true;
          }
        }
      },
      {
        ignoreLeaseIds,
        timeoutMs: exclusiveTimeoutMs,
        processAlive: options.processAlive,
      },
    );
  } catch (error) {
    if (error?.code === "ccdx_privacy_shared_cache_busy") {
      result.tier2SkippedBusy = true;
    } else {
      throw error;
    }
  }

  return result;
}
