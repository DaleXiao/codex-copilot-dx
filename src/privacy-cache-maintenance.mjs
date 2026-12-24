import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLock } from "./lock.mjs";

const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ENTRIES = 8192;
const CORRUPT_LEASE_GRACE_MS = 60_000;

function defaultSharedCacheBusyError() {
  const message = "Another CCDX instance is using the local privacy cache. Close other instances and try again.";
  return Object.assign(new Error(message), {
    code: "ccdx_privacy_shared_cache_busy",
    statusCode: 503,
    retryAfter: 5,
    origin: "privacy",
    jsonBody: { error: { type: "api_error", code: "ccdx_privacy_shared_cache_busy", message } },
  });
}

function defaultProcessIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function ensureSafeDirectory(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Unsafe privacy lock directory: ${dirPath}`);
  }
}

function unlinkQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

function atomicWriteLeaseFile(filePath, payload, { exclusive = false } = {}) {
  const dir = path.dirname(filePath);
  ensureSafeDirectory(dir);
  if (exclusive) {
    const fd = fs.openSync(filePath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf8");
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    unlinkQuietly(tmp);
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    unlinkQuietly(tmp);
    throw error;
  }
}

function isSubpath(parentDir, childPath) {
  if (typeof parentDir !== "string" || !parentDir || typeof childPath !== "string" || !childPath) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function privacyLockDomains(paths) {
  if (!paths || typeof paths !== "object") return [];
  const raw = [];
  const resolvedRoot = typeof paths.root === "string" && paths.root ? path.resolve(paths.root) : null;
  if (resolvedRoot) {
    raw.push(`${resolvedRoot}.locks`);
  }
  if (typeof paths.e5rtCache === "string" && paths.e5rtCache) {
    const e5rtParent = path.resolve(path.dirname(paths.e5rtCache));
    if (!resolvedRoot || !isSubpath(resolvedRoot, e5rtParent)) {
      raw.push(`${e5rtParent}.locks`);
    }
  }
  return [...new Set(raw)].sort();
}

async function withOrderedFileLocks(lockFiles, fn, options, index = 0) {
  if (index >= lockFiles.length) return fn();
  ensureSafeDirectory(path.dirname(lockFiles[index]));
  return withFileLock(
    lockFiles[index],
    () => withOrderedFileLocks(lockFiles, fn, options, index + 1),
    options,
  );
}

function hasActiveLeaseInDomains(domains, { ignoreLeaseIds, processAlive = defaultProcessIsAlive, reclaimStale = false } = {}) {
  const ignore = ignoreLeaseIds instanceof Set ? ignoreLeaseIds : new Set(ignoreLeaseIds || []);
  const nowMs = Date.now();
  for (const domain of domains) {
    const leasesDir = path.join(domain, "leases");
    let dirStat;
    try {
      dirStat = fs.lstatSync(leasesDir, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    let entries;
    try {
      entries = fs.readdirSync(leasesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const nameId = entry.name.slice(0, -5);
      if (ignore.has(nameId)) continue;
      const filePath = path.join(leasesDir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(filePath);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        return true;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      let raw;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        return true;
      }
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        if (nowMs - stat.mtimeMs < CORRUPT_LEASE_GRACE_MS) return true;
        if (reclaimStale) unlinkQuietly(filePath);
        continue;
      }
      const leaseId = typeof record?.lease_id === "string" && record.lease_id ? record.lease_id : nameId;
      if (ignore.has(leaseId)) continue;
      const ownerAlive = processAlive(Number(record?.pid));
      const workerAlive = processAlive(Number(record?.worker_pid));
      if (ownerAlive || workerAlive) return true;
      if (reclaimStale) unlinkQuietly(filePath);
    }
  }
  return false;
}

export function hasForeignActivePrivacyLease(paths, { ignoreLeaseIds, processAlive = defaultProcessIsAlive } = {}) {
  const domains = privacyLockDomains(paths);
  if (!domains.length) return false;
  return hasActiveLeaseInDomains(domains, { ignoreLeaseIds, processAlive, reclaimStale: true });
}

function tryWriteAllLeasesUnderSyncLocks(lockFiles, leaseFiles, initialPayload) {
  const acquired = [];
  const owner = randomUUID();
  const lockPayload = JSON.stringify({
    pid: process.pid,
    owner,
    created_at: new Date().toISOString(),
  }) + "\n";
  const releaseLocks = () => {
    for (let i = acquired.length - 1; i >= 0; i--) {
      const { lockPath, fd } = acquired[i];
      try { fs.closeSync(fd); } catch {}
      unlinkQuietly(lockPath);
    }
    acquired.length = 0;
  };
  try {
    for (const lockPath of lockFiles) {
      ensureSafeDirectory(path.dirname(lockPath));
      if (fs.lstatSync(`${lockPath}.reclaim-guard`, { throwIfNoEntry: false })) {
        releaseLocks();
        return false;
      }
      let fd;
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
        fs.writeFileSync(fd, lockPayload, "utf8");
      } catch (error) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch {}
          unlinkQuietly(lockPath);
        }
        if (error?.code === "EEXIST" || (process.platform === "win32" && error?.code === "EPERM")) {
          releaseLocks();
          return false;
        }
        throw error;
      }
      acquired.push({ lockPath, fd });
      if (fs.lstatSync(`${lockPath}.reclaim-guard`, { throwIfNoEntry: false })) {
        releaseLocks();
        return false;
      }
    }
    const written = [];
    try {
      for (const filePath of leaseFiles) {
        atomicWriteLeaseFile(filePath, initialPayload, { exclusive: true });
        written.push(filePath);
      }
    } catch (error) {
      for (const filePath of written) unlinkQuietly(filePath);
      throw error;
    }
    return true;
  } finally {
    releaseLocks();
  }
}

export async function acquireSharedPrivacyLease(paths, {
  timeoutMs = 15_000,
  pollMs = 10,
  signal,
  createBusyError = defaultSharedCacheBusyError,
  processAlive = defaultProcessIsAlive,
} = {}) {
  const domains = privacyLockDomains(paths);
  if (!domains.length) {
    return { id: "", updateWorkerPid() {}, release() {} };
  }
  signal?.throwIfAborted();
  const leaseId = randomUUID();
  const createdAt = new Date().toISOString();
  const lockFiles = domains.map(dir => path.join(dir, "exclusive.lock"));
  const leaseFiles = domains.map(dir => path.join(dir, "leases", `${leaseId}.json`));
  const initialPayload = JSON.stringify({
    lease_id: leaseId,
    pid: process.pid,
    worker_pid: null,
    created_at: createdAt,
  }) + "\n";

  let workerPid = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", onProcessExit);
    for (const filePath of leaseFiles) unlinkQuietly(filePath);
  };
  const onProcessExit = () => {
    if (released) return;
    if (workerPid && processAlive(workerPid)) return;
    release();
  };

  if (!tryWriteAllLeasesUnderSyncLocks(lockFiles, leaseFiles, initialPayload)) {
    try {
      await withOrderedFileLocks(lockFiles, () => {
        const written = [];
        try {
          for (const filePath of leaseFiles) {
            atomicWriteLeaseFile(filePath, initialPayload, { exclusive: true });
            written.push(filePath);
          }
        } catch (error) {
          for (const filePath of written) unlinkQuietly(filePath);
          throw error;
        }
      }, { timeoutMs, pollMs, signal, processAlive });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (typeof error?.message === "string" && error.message.startsWith("Timed out waiting for lock:")) {
        throw createBusyError();
      }
      throw error;
    }
  }

  process.once("exit", onProcessExit);

  return {
    id: leaseId,
    updateWorkerPid(pid) {
      if (released || !Number.isSafeInteger(pid) || pid <= 0) return;
      workerPid = pid;
      const updatedPayload = JSON.stringify({
        lease_id: leaseId,
        pid: process.pid,
        worker_pid: pid,
        created_at: createdAt,
      }) + "\n";
      for (const filePath of leaseFiles) {
        try {
          atomicWriteLeaseFile(filePath, updatedPayload);
        } catch {}
      }
    },
    release,
  };
}

export async function withExclusivePrivacyDirectories(paths, fn, {
  ignoreLeaseIds,
  timeoutMs = 5_000,
  pollMs = 25,
  signal,
  createBusyError = defaultSharedCacheBusyError,
  processAlive = defaultProcessIsAlive,
} = {}) {
  const domains = privacyLockDomains(paths);
  if (!domains.length) return fn();
  const lockFiles = domains.map(dir => path.join(dir, "exclusive.lock"));
  try {
    return await withOrderedFileLocks(lockFiles, async () => {
      if (hasActiveLeaseInDomains(domains, { ignoreLeaseIds, processAlive, reclaimStale: true })) {
        throw createBusyError();
      }
      return fn();
    }, { timeoutMs, pollMs, signal, processAlive });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (typeof error?.message === "string" && error.message.startsWith("Timed out waiting for lock:")) {
      throw createBusyError();
    }
    throw error;
  }
}

export function measureRegularFileBytes(filePath) {
  if (typeof filePath !== "string" || !filePath) return 0;
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return 0;
    return stat.size;
  } catch {
    return 0;
  }
}

export function isSafeCacheDirectory(dirPath, parentDir) {
  if (typeof dirPath !== "string" || !dirPath || typeof parentDir !== "string" || !parentDir) return false;
  if (path.resolve(path.dirname(dirPath)) !== path.resolve(parentDir)) return false;
  try {
    const parentStat = fs.lstatSync(parentDir, { throwIfNoEntry: false });
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return false;
    const targetStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) return false;
    return true;
  } catch {
    return false;
  }
}

function hardlinkKey(stat) {
  if (!stat || typeof stat.nlink !== "bigint" || stat.nlink <= 1n) return null;
  if (typeof stat.ino !== "bigint" || stat.ino <= 0n) return null;
  const dev = typeof stat.dev === "bigint" ? stat.dev : 0n;
  return `${dev}:${stat.ino}`;
}

export function measureCacheDirectoryBytes(dirPath, parentDir, { maxDepth = DEFAULT_MAX_DEPTH, maxEntries = DEFAULT_MAX_ENTRIES, seenInodes } = {}) {
  if (!isSafeCacheDirectory(dirPath, parentDir)) return 0;
  const seen = seenInodes instanceof Set ? seenInodes : new Set();
  const stack = [{ dir: dirPath, depth: 0 }];
  let total = 0;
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
          if (!stat.isSymbolicLink() && stat.isFile()) {
            const key = hardlinkKey(stat);
            if (key) {
              if (seen.has(key)) continue;
              seen.add(key);
            }
            total += Number(stat.size);
          }
        } catch {}
      } else if (entry.isDirectory() && depth < maxDepth) {
        try {
          const stat = fs.lstatSync(childPath);
          if (!stat.isSymbolicLink() && stat.isDirectory()) stack.push({ dir: childPath, depth: depth + 1 });
        } catch {}
      }
    }
  }
  return total;
}

export function isProtectedLegacyTarget(target, paths) {
  if (typeof target !== "string" || !target || !paths || typeof paths !== "object") return false;
  const resolved = path.resolve(target);
  if (typeof paths.legacyCoremlCache === "string" && paths.legacyCoremlCache && resolved === path.resolve(paths.legacyCoremlCache)) {
    return true;
  }
  if (typeof paths.legacyE5rtCache === "string" && paths.legacyE5rtCache && resolved === path.resolve(paths.legacyE5rtCache)) {
    return true;
  }
  if (
    typeof paths.legacyRoot === "string"
    && paths.legacyRoot
    && (!paths.root || path.resolve(paths.legacyRoot) !== path.resolve(paths.root))
    && isSubpath(paths.legacyRoot, resolved)
  ) {
    return true;
  }
  return false;
}

const COREML_PKG_TEMP_PREFIX = "ccdx-coreml-pkg-";

export function listOrphanedCoremlPackageDirs(paths) {
  if (!paths || typeof paths !== "object" || typeof paths.model !== "string" || !paths.model) return [];
  if (!paths.coremlCache || isProtectedLegacyTarget(paths.model, paths)) return [];
  let parentStat;
  try {
    parentStat = fs.lstatSync(paths.model, { throwIfNoEntry: false });
  } catch {
    return [];
  }
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return [];
  let entries;
  try {
    entries = fs.readdirSync(paths.model, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(COREML_PKG_TEMP_PREFIX)) continue;
    if (entry.isSymbolicLink()) continue;
    const dirPath = path.join(paths.model, entry.name);
    try {
      const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      results.push({ name: entry.name, path: dirPath, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  return results;
}

function compiledCacheTargets(paths) {
  if (!paths || typeof paths !== "object") return [];
  const targets = [];
  if (paths.coremlCache && paths.model && !isProtectedLegacyTarget(paths.coremlCache, paths)) {
    targets.push([paths.coremlCache, paths.model]);
  }
  for (const pkg of listOrphanedCoremlPackageDirs(paths)) {
    if (!isProtectedLegacyTarget(pkg.path, paths)) {
      targets.push([pkg.path, paths.model]);
    }
  }
  if (paths.e5rtCache && !isProtectedLegacyTarget(paths.e5rtCache, paths)) {
    targets.push([paths.e5rtCache, path.dirname(paths.e5rtCache)]);
  }
  return targets;
}

export function hasCompiledPrivacyCache(paths) {
  return compiledCacheTargets(paths).some(([target, parent]) => isSafeCacheDirectory(target, parent));
}

export async function clearCompiledPrivacyCaches(paths) {
  let cleared = false;
  for (const [target, parent] of compiledCacheTargets(paths)) {
    if (!isSafeCacheDirectory(target, parent)) continue;
    await fsPromises.rm(target, { recursive: true, force: true });
    cleared = true;
  }
  return cleared;
}

function isRealDirectory(dirPath) {
  if (typeof dirPath !== "string" || !dirPath) return false;
  try {
    const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory());
  } catch {
    return false;
  }
}

function canonicalizePath(target) {
  if (typeof target !== "string" || !target) return null;
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    let current = resolved;
    const tail = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...tail.reverse());
      } catch {}
    }
  }
}

function pathsOverlap(first, second) {
  if (typeof first !== "string" || !first || typeof second !== "string" || !second) return false;
  const a = path.resolve(first);
  const b = path.resolve(second);
  if (isSubpath(a, b) || isSubpath(b, a)) return true;
  const realA = canonicalizePath(a);
  const realB = canonicalizePath(b);
  return Boolean(realA && realB && (isSubpath(realA, realB) || isSubpath(realB, realA)));
}

function isManagedPrivacyPath(target, paths) {
  if (typeof target !== "string" || !target || !paths || typeof paths !== "object") return false;
  if (pathsOverlap(paths.root, target)) return true;
  if (pathsOverlap(paths.coremlCache, target)) return true;
  if (pathsOverlap(paths.e5rtCache, target)) return true;
  return false;
}

function legacyCompiledCacheTargets(paths) {
  if (!paths || typeof paths !== "object") return [];
  const targets = [];
  if (
    typeof paths.legacyCoremlCache === "string" && paths.legacyCoremlCache
    && typeof paths.legacyModel === "string" && paths.legacyModel
    && typeof paths.legacyRoot === "string" && paths.legacyRoot
    && path.basename(paths.legacyCoremlCache) === "coreml"
    && isSubpath(paths.legacyRoot, paths.legacyModel)
    && !isManagedPrivacyPath(paths.legacyCoremlCache, paths)
    && isRealDirectory(paths.legacyRoot)
  ) {
    targets.push([paths.legacyCoremlCache, paths.legacyModel]);
  }
  if (
    typeof paths.legacyE5rtCache === "string" && paths.legacyE5rtCache
    && path.basename(paths.legacyE5rtCache) === "com.apple.e5rt.e5bundlecache"
    && !isManagedPrivacyPath(paths.legacyE5rtCache, paths)
  ) {
    const parent = path.dirname(paths.legacyE5rtCache);
    const grandParent = path.dirname(parent);
    if (isRealDirectory(grandParent)) {
      targets.push([paths.legacyE5rtCache, parent]);
    }
  }
  return targets;
}

export function hasLegacyCompiledPrivacyCache(paths) {
  return legacyCompiledCacheTargets(paths).some(([target, parent]) => isSafeCacheDirectory(target, parent));
}

export async function clearLegacyCompiledPrivacyCaches(paths) {
  let cleared = false;
  for (const [target, parent] of legacyCompiledCacheTargets(paths)) {
    if (!isSafeCacheDirectory(target, parent)) continue;
    await fsPromises.rm(target, { recursive: true, force: true });
    cleared = true;
  }
  return cleared;
}

export function hasLegacyPrivacyInstall(paths) {
  if (!paths || typeof paths !== "object" || typeof paths.legacyRoot !== "string" || !paths.legacyRoot) return false;
  if (paths.root && pathsOverlap(paths.legacyRoot, paths.root)) return false;
  let rootStat;
  try {
    rootStat = fs.lstatSync(paths.legacyRoot, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const legacyDirCandidates = [paths.legacyModel, paths.legacyComponents].filter(
    dir => typeof dir === "string" && dir && isSubpath(paths.legacyRoot, dir),
  );
  for (const dir of legacyDirCandidates) {
    try {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isDirectory()) return true;
    } catch {}
  }
  if (typeof paths.name === "string" && paths.name) {
    const legacyRunner = path.join(paths.legacyRoot, paths.name);
    if (measureRegularFileBytes(legacyRunner) > 0) return true;
  }
  return false;
}

export function probePrivacyDiskCacheBytes({ encryptedCachePath, paths } = {}) {
  const encrypted_disk_bytes = measureRegularFileBytes(encryptedCachePath);
  const managedSeen = new Set();
  let coreml_bytes = paths?.coremlCache && paths?.model && !isProtectedLegacyTarget(paths.coremlCache, paths)
    ? measureCacheDirectoryBytes(paths.coremlCache, paths.model, { seenInodes: managedSeen })
    : 0;
  for (const pkg of listOrphanedCoremlPackageDirs(paths)) {
    coreml_bytes += measureCacheDirectoryBytes(pkg.path, paths.model, { seenInodes: managedSeen });
  }
  const e5rt_bytes = paths?.e5rtCache && !isProtectedLegacyTarget(paths.e5rtCache, paths)
    ? measureCacheDirectoryBytes(paths.e5rtCache, path.dirname(paths.e5rtCache), { seenInodes: managedSeen })
    : 0;
  const legacySeen = new Set();
  const legacy_coreml_bytes = paths?.legacyCoremlCache && paths?.legacyModel
    ? measureCacheDirectoryBytes(paths.legacyCoremlCache, paths.legacyModel, { seenInodes: legacySeen })
    : 0;
  const legacy_e5rt_bytes = paths?.legacyE5rtCache
    ? measureCacheDirectoryBytes(paths.legacyE5rtCache, path.dirname(paths.legacyE5rtCache), { seenInodes: legacySeen })
    : 0;
  const legacy_shared_bytes = legacy_coreml_bytes + legacy_e5rt_bytes;
  const legacy_install_present = hasLegacyPrivacyInstall(paths);
  return {
    encrypted_disk_bytes,
    coreml_bytes,
    e5rt_bytes,
    disk_bytes: encrypted_disk_bytes + coreml_bytes + e5rt_bytes,
    legacy_coreml_bytes,
    legacy_e5rt_bytes,
    legacy_shared_bytes,
    legacy_install_present,
  };
}
