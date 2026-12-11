import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_E5RT_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_E5RT_MAX_MODEL_DIRS = 12;
export const DEFAULT_E5RT_TMP_FALLBACK_AGE_MS = 10 * 60 * 1000;
export const DEFAULT_E5RT_DEBRIS_GRACE_MS = 60 * 1000;

const TMP_BUNDLE_PATTERN = /\.tmp\.(\d+)_[^/]+\.bundle$/;
const LEGACY_CACHE_FILE_PATTERN = /^cache-[a-f0-9]{12}\.json$/;
const SYSTEM_VERSION_PLIST = "/System/Library/CoreServices/SystemVersion.plist";

let cachedBuildVersion;

export function readMacOsProductBuildVersion(plistPath = SYSTEM_VERSION_PLIST) {
  if (plistPath === SYSTEM_VERSION_PLIST && cachedBuildVersion !== undefined) return cachedBuildVersion;
  try {
    const text = fsSync.readFileSync(plistPath, "utf8");
    const match = text.match(/<key>\s*ProductBuildVersion\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/);
    const build = match?.[1] || null;
    if (plistPath === SYSTEM_VERSION_PLIST) cachedBuildVersion = build;
    return build;
  } catch {
    if (plistPath === SYSTEM_VERSION_PLIST) cachedBuildVersion = null;
    return null;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function privacyE5rtCachePaths({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  abi = 1,
  componentName,
} = {}) {
  if (platform !== "darwin") return null;
  const effectiveHome = (typeof env?.CFFIXED_USER_HOME === "string" && env.CFFIXED_USER_HOME) || home || os.homedir();
  const name = componentName || `ccdx-privacy-guard-${abi}-${platform}-${arch}`;
  const cacheRoot = path.join(effectiveHome, "Library", "Caches", name);
  const e5Root = path.join(cacheRoot, "com.apple.e5rt.e5bundlecache");
  return { name, cacheRoot, e5Root };
}

export function formatCacheBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

async function scanDirectoryTree(dirPath) {
  let bytes = 0;
  let files = 0;
  let hasAnalyticsMil = false;
  let latestMtimeMs = 0;
  try {
    const stat = await fs.lstat(dirPath);
    latestMtimeMs = stat.mtimeMs;
    if (!stat.isDirectory()) return { bytes: stat.size, files: 1, hasAnalyticsMil: path.basename(dirPath) === "analytics.mil", latestMtimeMs };
  } catch {
    return { bytes: 0, files: 0, hasAnalyticsMil: false, latestMtimeMs: 0 };
  }
  const stack = [dirPath];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        try {
          const stat = await fs.lstat(target);
          if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
          stack.push(target);
        } catch { /* Entry disappeared concurrently. */ }
      } else if (entry.isFile()) {
        try {
          const stat = await fs.lstat(target);
          bytes += stat.size;
          files++;
          if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
          if (entry.name === "analytics.mil" && stat.size > 0) hasAnalyticsMil = true;
        } catch { /* Entry disappeared concurrently. */ }
      }
    }
  }
  return { bytes, files, hasAnalyticsMil, latestMtimeMs };
}

async function hasLiveTmpBundle(dirPath, { now, tmpFallbackAgeMs, isPidAliveFn }) {
  const stack = [dirPath];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const target = path.join(current, entry.name);
      if (entry.name.includes(".tmp.") && entry.name.endsWith(".bundle")) {
        const match = entry.name.match(TMP_BUNDLE_PATTERN);
        const pid = match ? Number.parseInt(match[1], 10) : NaN;
        if (Number.isSafeInteger(pid) && pid > 0) {
          if (isPidAliveFn(pid)) return true;
        } else {
          try {
            const stat = await fs.lstat(target);
            if (now - stat.mtimeMs < tmpFallbackAgeMs) return true;
          } catch { /* Ignored. */ }
        }
        continue;
      }
      stack.push(target);
    }
  }
  return false;
}

async function analyzeE5rtCache({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  abi = 1,
  componentName,
  currentBuild,
  maxBytes = DEFAULT_E5RT_MAX_BYTES,
  maxModelDirs = DEFAULT_E5RT_MAX_MODEL_DIRS,
  tmpFallbackAgeMs = DEFAULT_E5RT_TMP_FALLBACK_AGE_MS,
  debrisGraceMs = DEFAULT_E5RT_DEBRIS_GRACE_MS,
  now = Date.now(),
  isPidAliveFn = isProcessAlive,
} = {}) {
  const paths = privacyE5rtCachePaths({ home, env, platform, arch, abi, componentName });
  if (!paths) {
    return { applicable: false, exists: false, paths: null, targets: null, summary: { applicable: false, exists: false, totalBytes: 0, reclaimableBytes: 0 } };
  }
  const activeBuild = currentBuild !== undefined ? currentBuild : readMacOsProductBuildVersion();
  let osEntries;
  try { osEntries = await fs.readdir(paths.e5Root, { withFileTypes: true }); }
  catch {
    return {
      applicable: true,
      exists: false,
      paths,
      targets: { staleOsBuilds: [], deadTmp: [], emptyBundles: [], emptyModelDirs: [], overBudgetDirs: [], missingAnalyticsDirs: [] },
      summary: {
        applicable: true, exists: false, e5Root: paths.e5Root, cacheRoot: paths.cacheRoot, currentBuild: activeBuild,
        totalBytes: 0, modelDirs: 0, deadTmpCount: 0, deadTmpBytes: 0, liveTmpCount: 0,
        emptyBundleCount: 0, emptyModelDirs: 0, staleOsBuilds: 0, staleOsBuildBytes: 0,
        missingAnalyticsDirs: 0, missingAnalyticsBytes: 0, overBudgetDirs: 0, overBudgetBytes: 0, reclaimableBytes: 0,
      },
    };
  }

  let totalBytes = 0;
  let modelDirs = 0;
  let liveTmpCount = 0;
  const staleOsBuilds = [];
  const deadTmp = [];
  const emptyBundles = [];
  const emptyModelDirs = [];
  const missingAnalyticsDirs = [];
  const retainedModelDirs = [];

  for (const osEntry of osEntries) {
    if (osEntry.isSymbolicLink() || !osEntry.isDirectory()) continue;
    const osDir = path.join(paths.e5Root, osEntry.name);
    if (activeBuild && osEntry.name !== activeBuild) {
      const scan = await scanDirectoryTree(osDir);
      totalBytes += scan.bytes;
      const busy = await hasLiveTmpBundle(osDir, { now, tmpFallbackAgeMs, isPidAliveFn });
      if (!busy) staleOsBuilds.push({ path: osDir, bytes: scan.bytes, name: osEntry.name });
      continue;
    }

    let hashEntries;
    try { hashEntries = await fs.readdir(osDir, { withFileTypes: true }); }
    catch { continue; }

    for (const hashEntry of hashEntries) {
      if (hashEntry.isSymbolicLink() || !hashEntry.isDirectory()) continue;
      modelDirs++;
      const hashDir = path.join(osDir, hashEntry.name);
      let hashStat;
      try { hashStat = await fs.lstat(hashDir); }
      catch { continue; }

      let children;
      try { children = await fs.readdir(hashDir, { withFileTypes: true }); }
      catch { continue; }

      let hashLatestMtime = hashStat.mtimeMs;
      let hashRemainingBytes = 0;
      let hashTotalBytes = 0;
      let hasLiveTmp = false;
      let nonEmptyFinalBundles = 0;
      let hasAnalyticsMil = false;
      const hashDeadTmp = [];
      const hashEmptyBundles = [];

      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        const childPath = path.join(hashDir, child.name);
        if (child.isFile()) {
          try {
            const st = await fs.lstat(childPath);
            hashTotalBytes += st.size;
            hashRemainingBytes += st.size;
            if (st.mtimeMs > hashLatestMtime) hashLatestMtime = st.mtimeMs;
          } catch { /* Ignored. */ }
          continue;
        }
        if (!child.isDirectory()) continue;
        const scan = await scanDirectoryTree(childPath);
        hashTotalBytes += scan.bytes;
        if (scan.latestMtimeMs > hashLatestMtime) hashLatestMtime = scan.latestMtimeMs;

        if (child.name.includes(".tmp.") && child.name.endsWith(".bundle")) {
          const match = child.name.match(TMP_BUNDLE_PATTERN);
          const pid = match ? Number.parseInt(match[1], 10) : NaN;
          const isDead = Number.isSafeInteger(pid) && pid > 0
            ? !isPidAliveFn(pid)
            : (now - scan.latestMtimeMs >= tmpFallbackAgeMs);
          if (isDead) {
            hashDeadTmp.push({ path: childPath, bytes: scan.bytes });
          } else {
            hasLiveTmp = true;
            liveTmpCount++;
            hashRemainingBytes += scan.bytes;
          }
        } else if (child.name.endsWith(".bundle")) {
          if (scan.files === 0 && now - scan.latestMtimeMs >= debrisGraceMs) {
            hashEmptyBundles.push({ path: childPath, bytes: scan.bytes });
          } else {
            nonEmptyFinalBundles++;
            if (scan.hasAnalyticsMil) hasAnalyticsMil = true;
            hashRemainingBytes += scan.bytes;
          }
        } else {
          hashRemainingBytes += scan.bytes;
        }
      }

      totalBytes += hashTotalBytes;
      const hashAgeMs = now - hashLatestMtime;
      if (!hasLiveTmp && nonEmptyFinalBundles === 0 && hashAgeMs >= debrisGraceMs) {
        // Entire model-hash directory has only dead tmp bundles, empty bundles, or orphaned milhash.
        deadTmp.push(...hashDeadTmp);
        emptyModelDirs.push({ path: hashDir, bytes: hashRemainingBytes });
        continue;
      }

      deadTmp.push(...hashDeadTmp);
      emptyBundles.push(...hashEmptyBundles);

      if (!hasLiveTmp && nonEmptyFinalBundles > 0 && !hasAnalyticsMil) {
        missingAnalyticsDirs.push({ path: hashDir, bytes: hashRemainingBytes, mtimeMs: hashLatestMtime });
      }
      retainedModelDirs.push({
        path: hashDir,
        bytes: hashRemainingBytes,
        mtimeMs: hashLatestMtime,
        protected: hasLiveTmp || hashAgeMs < debrisGraceMs,
      });
    }
  }

  // Enforce hard LRU budget on remaining model-hash directories (newest kept first).
  retainedModelDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let keptBytes = 0;
  let keptCount = 0;
  const overBudgetDirs = [];
  for (const item of retainedModelDirs) {
    if (item.protected) {
      keptBytes += item.bytes;
      keptCount++;
      continue;
    }
    if (keptCount < maxModelDirs && keptBytes + item.bytes <= maxBytes) {
      keptBytes += item.bytes;
      keptCount++;
    } else {
      overBudgetDirs.push({ path: item.path, bytes: item.bytes });
    }
  }

  const deadTmpBytes = deadTmp.reduce((sum, item) => sum + item.bytes, 0);
  const staleOsBuildBytes = staleOsBuilds.reduce((sum, item) => sum + item.bytes, 0);
  const emptyModelDirBytes = emptyModelDirs.reduce((sum, item) => sum + item.bytes, 0);
  const overBudgetBytes = overBudgetDirs.reduce((sum, item) => sum + item.bytes, 0);
  const missingAnalyticsBytes = missingAnalyticsDirs.reduce((sum, item) => sum + item.bytes, 0);
  const reclaimableBytes = deadTmpBytes + staleOsBuildBytes + emptyModelDirBytes + overBudgetBytes;

  return {
    applicable: true,
    exists: true,
    paths,
    targets: { staleOsBuilds, deadTmp, emptyBundles, emptyModelDirs, overBudgetDirs, missingAnalyticsDirs },
    summary: {
      applicable: true,
      exists: true,
      e5Root: paths.e5Root,
      cacheRoot: paths.cacheRoot,
      currentBuild: activeBuild,
      totalBytes,
      modelDirs,
      deadTmpCount: deadTmp.length,
      deadTmpBytes,
      liveTmpCount,
      emptyBundleCount: emptyBundles.length,
      emptyModelDirs: emptyModelDirs.length,
      staleOsBuilds: staleOsBuilds.length,
      staleOsBuildBytes,
      missingAnalyticsDirs: missingAnalyticsDirs.length,
      missingAnalyticsBytes,
      overBudgetDirs: overBudgetDirs.length,
      overBudgetBytes,
      reclaimableBytes,
    },
  };
}

export async function inspectPrivacyE5rtCache(options = {}) {
  const analysis = await analyzeE5rtCache(options);
  return analysis.summary;
}

export async function pruneLegacyPrivacyDiskCache(privacyRoot) {
  if (!privacyRoot) return 0;
  let removed = 0;
  let entries;
  try { entries = await fs.readdir(privacyRoot, { withFileTypes: true }); }
  catch { return 0; }
  for (const entry of entries) {
    if (!entry.isFile() || !LEGACY_CACHE_FILE_PATTERN.test(entry.name)) continue;
    try {
      await fs.rm(path.join(privacyRoot, entry.name), { force: true });
      removed++;
    } catch { /* Best-effort cleanup. */ }
  }
  return removed;
}

export async function prunePrivacyE5rtCache({
  privacyRoot,
  purgeMissingAnalytics = false,
  purgeAll = false,
  ...options
} = {}) {
  const removedLegacyCacheFiles = await pruneLegacyPrivacyDiskCache(privacyRoot);
  const paths = privacyE5rtCachePaths(options);
  if (!paths) {
    return {
      applicable: false,
      removedEntries: 0,
      removedBytes: 0,
      removedDeadTmp: 0,
      removedStaleBuilds: 0,
      removedEmpty: 0,
      removedOverBudget: 0,
      removedMissingAnalytics: 0,
      removedLegacyCacheFiles,
      remainingBytes: 0,
    };
  }
  if (purgeAll) {
    const scan = await scanDirectoryTree(paths.cacheRoot);
    await fs.rm(paths.cacheRoot, { recursive: true, force: true }).catch(() => {});
    return {
      applicable: true,
      removedEntries: scan.files > 0 ? 1 : 0,
      removedBytes: scan.bytes,
      removedDeadTmp: 0,
      removedStaleBuilds: 0,
      removedEmpty: 0,
      removedOverBudget: 0,
      removedMissingAnalytics: 0,
      removedLegacyCacheFiles,
      remainingBytes: 0,
    };
  }

  const analysis = await analyzeE5rtCache(options);
  if (!analysis.exists) {
    return {
      applicable: true,
      removedEntries: 0,
      removedBytes: 0,
      removedDeadTmp: 0,
      removedStaleBuilds: 0,
      removedEmpty: 0,
      removedOverBudget: 0,
      removedMissingAnalytics: 0,
      removedLegacyCacheFiles,
      remainingBytes: 0,
    };
  }

  const { staleOsBuilds, deadTmp, emptyBundles, emptyModelDirs, overBudgetDirs, missingAnalyticsDirs } = analysis.targets;
  const removedPaths = new Set();
  let removedEntries = 0;
  let removedBytes = 0;
  let removedDeadTmp = 0;
  let removedStaleBuilds = 0;
  let removedEmpty = 0;
  let removedOverBudget = 0;
  let removedMissingAnalytics = 0;

  const removeOne = async (targetPath, bytes) => {
    if (removedPaths.has(targetPath)) return false;
    for (const parent of removedPaths) {
      if (targetPath.startsWith(parent + path.sep)) return false;
    }
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      removedPaths.add(targetPath);
      removedEntries++;
      removedBytes += bytes;
      return true;
    } catch {
      return false;
    }
  };

  for (const item of staleOsBuilds) if (await removeOne(item.path, item.bytes)) removedStaleBuilds++;
  for (const item of deadTmp) if (await removeOne(item.path, item.bytes)) removedDeadTmp++;
  for (const item of emptyModelDirs) if (await removeOne(item.path, item.bytes)) removedEmpty++;
  for (const item of emptyBundles) if (await removeOne(item.path, item.bytes)) removedEmpty++;
  for (const item of overBudgetDirs) if (await removeOne(item.path, item.bytes)) removedOverBudget++;
  if (purgeMissingAnalytics) {
    for (const item of missingAnalyticsDirs) if (await removeOne(item.path, item.bytes)) removedMissingAnalytics++;
  }

  return {
    applicable: true,
    removedEntries,
    removedBytes,
    removedDeadTmp,
    removedStaleBuilds,
    removedEmpty,
    removedOverBudget,
    removedMissingAnalytics,
    removedLegacyCacheFiles,
    remainingBytes: Math.max(0, analysis.summary.totalBytes - removedBytes),
  };
}
