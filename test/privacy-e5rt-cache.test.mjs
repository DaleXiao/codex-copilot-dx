import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatCacheBytes,
  inspectPrivacyE5rtCache,
  privacyE5rtCachePaths,
  prunePrivacyE5rtCache,
  readMacOsProductBuildVersion,
} from "../src/privacy-e5rt-cache.mjs";

async function writeSizedFile(filePath, size, mtimeMs) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.alloc(size, 0x41));
  if (mtimeMs !== undefined) {
    const time = new Date(mtimeMs);
    await fs.utimes(filePath, time, time);
  }
}

async function setDirMtime(dirPath, mtimeMs) {
  const time = new Date(mtimeMs);
  await fs.utimes(dirPath, time, time);
}

test("privacyE5rtCachePaths returns null off macOS and honors CFFIXED_USER_HOME on macOS", () => {
  assert.equal(privacyE5rtCachePaths({ home: "/tmp/h", env: {}, platform: "win32", arch: "x64" }), null);
  const isolated = privacyE5rtCachePaths({ home: "/tmp/h", env: { CFFIXED_USER_HOME: "/tmp/iso" }, platform: "darwin", arch: "arm64" });
  assert.equal(isolated.cacheRoot, path.join("/tmp/iso", "Library", "Caches", "ccdx-privacy-guard-1-darwin-arm64"));
  assert.equal(isolated.e5Root, path.join("/tmp/iso", "Library", "Caches", "ccdx-privacy-guard-1-darwin-arm64", "com.apple.e5rt.e5bundlecache"));
});

test("readMacOsProductBuildVersion parses plist build string and handles missing files", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-plist-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const plist = path.join(dir, "SystemVersion.plist");
  await fs.writeFile(plist, "<dict><key>ProductBuildVersion</key>\n<string>26B131</string></dict>");
  assert.equal(readMacOsProductBuildVersion(plist), "26B131");
  assert.equal(readMacOsProductBuildVersion(path.join(dir, "missing.plist")), null);
  assert.equal(formatCacheBytes(0), "0 B");
  assert.equal(formatCacheBytes(2 * 1024 ** 3), "2.0 GiB");
});

test("prunePrivacyE5rtCache reclaims dead tmp bundles, stale OS builds, empty dirs, LRU overflow, and legacy disk caches while preserving live compilations", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-e5-prune-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const now = 1_800_000_000_000;
  const old = now - 300_000;
  const older = now - 600_000;
  const newest = now - 120_000;
  const paths = privacyE5rtCachePaths({ home, env: {}, platform: "darwin", arch: "arm64" });
  const buildDir = path.join(paths.e5Root, "26B131");
  const staleBuild = path.join(paths.e5Root, "25A100");
  const privacyRoot = path.join(home, ".cache", "codex-copilot-dx", "privacy");

  // 1. Stale macOS build directory.
  await writeSizedFile(path.join(staleBuild, "OLDHASH", "AAA.bundle", "weights.bin"), 4096, older);

  // 2. Model dir containing ONLY dead tmp bundles (PID 999001 dead) -> entire model dir reclaimed.
  const deadOnlyDir = path.join(buildDir, "DEADONLY");
  await writeSizedFile(path.join(deadOnlyDir, "BBB.tmp.999001_12345.bundle", "weights1.bin"), 8192, old);
  await setDirMtime(deadOnlyDir, old);

  // 3. Model dir with an active live tmp bundle (PID 4242 alive) -> protected!
  const liveDir = path.join(buildDir, "LIVEDIR");
  await writeSizedFile(path.join(liveDir, "CCC.tmp.4242_999.bundle", "weights1.bin"), 2048, now - 5_000);
  await setDirMtime(liveDir, now - 5_000);

  // 4. Older healthy dual-bundle model dir (exceeds maxBytes budget so evicted by LRU).
  const oldHealthy = path.join(buildDir, "OLDHEALTHY");
  await writeSizedFile(path.join(oldHealthy, "DDD1.bundle", "H16G.bundle", "analytics.mil"), 128, older);
  await writeSizedFile(path.join(oldHealthy, "DDD1.bundle", "H16G.bundle", "weights.bin"), 6000, older);
  await writeSizedFile(path.join(oldHealthy, "DDD2.bundle", "H16G.bundle", "H16G.e5"), 64, older);
  await setDirMtime(oldHealthy, older);

  // 5. Newest healthy dual-bundle model dir + one dead tmp sibling + one empty bundle sibling.
  const newHealthy = path.join(buildDir, "NEWHEALTHY");
  await writeSizedFile(path.join(newHealthy, "EEE1.bundle", "H16G.bundle", "analytics.mil"), 128, newest);
  await writeSizedFile(path.join(newHealthy, "EEE1.bundle", "H16G.bundle", "weights.bin"), 5000, newest);
  await writeSizedFile(path.join(newHealthy, "EEE2.bundle", "H16G.bundle", "H16G.e5"), 64, newest);
  await writeSizedFile(path.join(newHealthy, "EEE3.tmp.999002_555.bundle", "weights1.bin"), 4000, old);
  const emptyBundle = path.join(newHealthy, "EEE4.bundle");
  await fs.mkdir(emptyBundle, { recursive: true });
  await setDirMtime(emptyBundle, old);
  await setDirMtime(newHealthy, newest);

  // 6. Corrupted final-only model dir missing analytics.mil (like 8D849965B35E).
  const brokenDir = path.join(buildDir, "BROKENNOANALYTICS");
  await writeSizedFile(path.join(brokenDir, "FFF1.bundle", "H16G.bundle", "H16G.e5"), 64, newest - 10_000);
  await setDirMtime(brokenDir, newest - 10_000);

  // 7. Legacy orphaned privacy disk cache file.
  await writeSizedFile(path.join(privacyRoot, "cache-7216b6a3b897.json"), 512, old);

  const opts = {
    home,
    env: {},
    platform: "darwin",
    arch: "arm64",
    currentBuild: "26B131",
    maxBytes: 9000, // fits liveDir (2048) + newHealthy (5192) + brokenDir (64), evicts oldHealthy (6192)
    maxModelDirs: 12,
    now,
    isPidAliveFn: pid => pid === 4242,
  };

  const before = await inspectPrivacyE5rtCache(opts);
  assert.equal(before.exists, true);
  assert.equal(before.staleOsBuilds, 1);
  assert.equal(before.deadTmpCount, 2);
  assert.equal(before.liveTmpCount, 1);
  assert.equal(before.emptyBundleCount, 1);
  assert.equal(before.emptyModelDirs, 1);
  assert.equal(before.overBudgetDirs, 1);
  assert.equal(before.missingAnalyticsDirs, 1);
  assert.ok(before.reclaimableBytes >= 4096 + 8192 + 4000 + 6192);

  // Normal prune keeps brokenDir (only targeted self-heal/doctor purges missingAnalyticsDirs) and keeps liveDir & newHealthy.
  const pruned = await prunePrivacyE5rtCache({ ...opts, privacyRoot });
  assert.equal(pruned.removedStaleBuilds, 1);
  assert.equal(pruned.removedDeadTmp, 2);
  assert.equal(pruned.removedOverBudget, 1);
  assert.equal(pruned.removedMissingAnalytics, 0);
  assert.equal(pruned.removedLegacyCacheFiles, 1);
  await assert.rejects(fs.access(staleBuild));
  await assert.rejects(fs.access(deadOnlyDir));
  await assert.rejects(fs.access(oldHealthy));
  await assert.rejects(fs.access(emptyBundle));
  await assert.rejects(fs.access(path.join(privacyRoot, "cache-7216b6a3b897.json")));
  await fs.access(liveDir);
  await fs.access(path.join(newHealthy, "EEE1.bundle"));
  await fs.access(path.join(newHealthy, "EEE2.bundle"));
  await fs.access(brokenDir);

  // Targeted ANE self-heal removes ONLY missingAnalyticsDirs and preserves healthy dual-bundle dir.
  const healed = await prunePrivacyE5rtCache({ ...opts, purgeMissingAnalytics: true });
  assert.equal(healed.removedMissingAnalytics, 1);
  await assert.rejects(fs.access(brokenDir));
  await fs.access(path.join(newHealthy, "EEE1.bundle"));
  await fs.access(path.join(newHealthy, "EEE2.bundle"));

  // purgeAll removes the entire cacheRoot (for model.remove()).
  await prunePrivacyE5rtCache({ ...opts, purgeAll: true });
  await assert.rejects(fs.access(paths.cacheRoot));
});
