import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
  createPrivacyModel,
  privacyPaths,
  PRIVACY_COMPONENT_ABI,
  PRIVACY_MODEL_REVISION,
} from "../src/privacy-model.mjs";
import {
  acquireSharedPrivacyLease,
  clearCompiledPrivacyCaches,
  hasCompiledPrivacyCache,
  probePrivacyDiskCacheBytes,
} from "../src/privacy-cache-maintenance.mjs";
import {
  formatCacheBytes,
  inspectPrivacyCompiledCache,
  prunePrivacyCompiledCache,
} from "../src/privacy-e5rt-cache.mjs";
import { collectDoctorChecks } from "../src/doctor.mjs";
import { repairDoctor } from "../src/doctor-repair.mjs";
import { initialCodexConfig } from "../src/config.mjs";
import { writeToken } from "../src/auth.mjs";

function writeSized(filePath, data, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, data);
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
    fs.utimesSync(path.dirname(filePath), dt, dt);
  }
}

function setDirMtimeRecursive(dirPath, mtimeMs) {
  const dt = new Date(mtimeMs);
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const child = path.join(dirPath, entry.name);
    if (entry.isDirectory()) setDirMtimeRecursive(child, mtimeMs);
    else fs.utimesSync(child, dt, dt);
  }
  fs.utimesSync(dirPath, dt, dt);
}

function makeFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-e5rt-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  return { home, env, paths };
}

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

test("healthy 1.7.0 macOS layout (model.milhash + primary analytics.mil + 4 compact bundles + 5 hardlinked mlmodelc) reports zero warnings", t => {
  const { paths } = makeFixture(t);
  const buildDir = path.join(paths.e5rtCache, "26C62");
  const nowMs = Date.now();

  // 5 model.milhash-only metadata lookup dirs (valid steady-state Apple e5rt layout).
  for (let i = 0; i < 5; i++) {
    writeSized(path.join(buildDir, `milhash-${i}`, "model.milhash"), Buffer.alloc(64, 0x31), nowMs - 120_000);
  }
  // 1 primary 512 bucket with analytics.mil + weights.bin.
  writeSized(path.join(buildDir, "bundle-512", "H16G.bundle", "analytics.mil"), Buffer.from("program(1.3) {}"), nowMs - 120_000);
  writeSized(path.join(buildDir, "bundle-512", "H16G.bundle", "weights", "weights.bin"), Buffer.alloc(4096, 0x41), nowMs - 120_000);
  // 4 compact buckets intentionally WITHOUT analytics.mil (checkPlan: false).
  for (const bucket of [64, 128, 256, 384]) {
    writeSized(path.join(buildDir, `bundle-${bucket}`, "H16G.bundle", "H16G.e5"), Buffer.alloc(2048, 0x42), nowMs - 120_000);
  }
  // 5 hardlinked CoreML .mlmodelc buckets.
  const firstWeight = path.join(paths.coremlCache, "bucket-0.mlmodelc", "weights", "weight.bin");
  writeSized(firstWeight, Buffer.alloc(10_000, 0x43), nowMs - 120_000);
  for (let i = 1; i < 5; i++) {
    const dest = path.join(paths.coremlCache, `bucket-${i}.mlmodelc`, "weights", "weight.bin");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.linkSync(firstWeight, dest);
  }

  const report = inspectPrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    now: () => nowMs,
  });
  assert.equal(report.exists, true);
  assert.equal(report.e5rtModelDirCount, 10);
  assert.equal(report.coremlDirCount, 5);
  assert.equal(report.emptyModelDirs.length, 0, "model.milhash-only dirs must never be classified as empty debris");
  assert.equal(report.missingAnalytics, false, "4 compact buckets without analytics.mil must not trigger false missing-analytics");
  assert.equal(report.overBudgetE5rtDirs.length, 0);
  assert.equal(report.excessCoremlDirs.length, 0);
  assert.equal(report.needsPrune, false);
  assert.equal(report.coremlBytes, 10_000, "hardlinked CoreML weights must be counted once");
});

test("reclaims dead-PID .tmp bundles, obsolete macOS builds, and empty parents while preserving live-PID .tmp and non-build dirs", async t => {
  const { paths } = makeFixture(t);
  const nowMs = Date.now();
  const deadPid = 999991;
  const livePid = process.pid;

  // Dead-PID tmp bundle inside an otherwise empty hash dir -> both tmp and empty hash dir removed.
  const deadTmpDir = path.join(paths.e5rtCache, "26C62", "dead-only-hash", `.tmp.${deadPid}_1234.bundle`);
  writeSized(path.join(deadTmpDir, "partial.bin"), Buffer.alloc(8192, 1), nowMs - 10_000);

  // Dead-PID tmp bundle beside a valid final bundle -> only dead tmp removed, hash dir kept.
  const mixedHash = path.join(paths.e5rtCache, "26C62", "mixed-hash");
  writeSized(path.join(mixedHash, `.tmp.${deadPid}_5678.bundle`, "partial.bin"), Buffer.alloc(4096, 2), nowMs - 10_000);
  writeSized(path.join(mixedHash, "H16G.bundle", "analytics.mil"), Buffer.from("ok"), nowMs - 10_000);

  // Live-PID tmp bundle -> preserved.
  const liveTmpDir = path.join(paths.e5rtCache, "26C62", "live-hash", `.tmp.${livePid}_9999.bundle`);
  writeSized(path.join(liveTmpDir, "compiling.bin"), Buffer.alloc(4096, 3), nowMs - 10_000);

  // Obsolete macOS build dir (25B78 vs active 26C62) -> removed.
  const staleBuildDir = path.join(paths.e5rtCache, "25B78");
  writeSized(path.join(staleBuildDir, "old-hash", "H16G.bundle", "old.e5"), Buffer.alloc(16384, 4), nowMs - 3_600_000);

  // Non-macOS-build fixture directory (e.g. "bundle") -> NOT deleted as obsolete OS build.
  const nonBuildDir = path.join(paths.e5rtCache, "bundle");
  writeSized(path.join(nonBuildDir, "graph.e5"), Buffer.alloc(1024, 5), nowMs - 3_600_000);

  // Legacy <= 1.6.16 cache -> NEVER touched.
  const legacyFile = path.join(paths.legacyE5rtCache, "25B78", "legacy-hash", `.tmp.${deadPid}_1.bundle`, "x.bin");
  writeSized(legacyFile, Buffer.alloc(2048, 6), nowMs - 3_600_000);

  // Non-exclusive sweep (Tier 1) reclaims dead-PID tmp and empty parents, while leaving whole OS build dirs gated behind exclusive lease.
  const tier1 = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: false,
    now: () => nowMs,
    processAlive: pid => pid === livePid,
  });

  assert.equal(tier1.pruned, true);
  assert.equal(tier1.removedStaleBuilds, 0, "obsolete macOS build dir must not be removed without exclusive lease");
  assert.equal(tier1.removedDeadTmp, 2);
  assert.equal(tier1.removedEmptyDirs, 1);
  assert.equal(fs.existsSync(path.dirname(deadTmpDir)), false, "empty parent hash dir left by dead tmp must be removed");
  assert.equal(fs.existsSync(path.join(mixedHash, "H16G.bundle", "analytics.mil")), true, "valid sibling bundle must stay intact");
  assert.equal(fs.existsSync(liveTmpDir), true, "live-PID tmp bundle must be preserved");
  assert.equal(fs.existsSync(staleBuildDir), true, "obsolete macOS build dir must wait for exclusive lease");
  assert.equal(fs.existsSync(path.join(nonBuildDir, "graph.e5")), true, "non-build directory must not be deleted as stale OS build");
  assert.equal(fs.existsSync(legacyFile), true, "legacy unmanaged e5rt cache must never be touched");

  // Exclusive sweep (Tier 2) reclaims the obsolete OS build dir while preserving non-build and legacy dirs.
  const tier2 = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: true,
    now: () => nowMs,
    processAlive: pid => pid === livePid,
  });

  assert.equal(tier2.pruned, true);
  assert.equal(tier2.removedStaleBuilds, 1);
  assert.equal(fs.existsSync(staleBuildDir), false, "obsolete macOS build dir must be removed under exclusive lease");
  assert.equal(fs.existsSync(path.join(nonBuildDir, "graph.e5")), true, "non-build directory must not be deleted as stale OS build");
  assert.equal(fs.existsSync(legacyFile), true, "legacy unmanaged e5rt cache must never be touched");
});

test("obsolete OS-build directory removal waits for shared privacy lease release", async t => {
  const { paths } = makeFixture(t);
  const nowMs = Date.now();
  const staleBuildDir = path.join(paths.e5rtCache, "26C61");
  const existingBundle = path.join(staleBuildDir, "compiled-hash", "H16G.bundle", "H16G.e5");
  writeSized(existingBundle, Buffer.alloc(16384, 7), nowMs - 3_600_000);

  const lease = await acquireSharedPrivacyLease(paths);
  let released = false;
  t.after(async () => {
    if (!released) await lease.release();
  });

  // Periodic non-exclusive sweep must never remove an obsolete build directory while a shared lease is held.
  const nonExclusive = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: false,
    now: () => nowMs,
  });
  assert.equal(nonExclusive.removedStaleBuilds, 0);
  assert.equal(nonExclusive.pruned, false);
  assert.equal(fs.existsSync(existingBundle), true);

  // Exclusive sweep must also skip busy and preserve the bundle while the shared lease is held.
  const busyExclusive = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: true,
    exclusiveTimeoutMs: 50,
    now: () => nowMs,
  });
  assert.equal(busyExclusive.removedStaleBuilds, 0);
  assert.equal(busyExclusive.tier2SkippedBusy, true);
  assert.equal(fs.existsSync(existingBundle), true);

  // Once the shared lease is released, exclusive pruning removes the obsolete build directory cleanly.
  await lease.release();
  released = true;

  const afterRelease = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: true,
    now: () => nowMs,
  });
  assert.equal(afterRelease.pruned, true);
  assert.equal(afterRelease.removedStaleBuilds, 1);
  assert.equal(afterRelease.tier2SkippedBusy, false);
  assert.equal(fs.existsSync(staleBuildDir), false);
});

test("enforces LRU size and directory count budgets on e5rt and coreml caches and reclaims orphaned ccdx-coreml-pkg-*", async t => {
  const { paths } = makeFixture(t);
  const nowMs = Date.now();
  const buildDir = path.join(paths.e5rtCache, "26C62");

  // Create 5 e5rt hash dirs of 4000 bytes each with distinct timestamps (oldest -> newest).
  for (let i = 0; i < 5; i++) {
    const hashDir = path.join(buildDir, `hash-${i}`);
    writeSized(path.join(hashDir, "H16G.bundle", "weights.bin"), Buffer.alloc(4000, i + 1));
    if (i === 4) writeSized(path.join(hashDir, "H16G.bundle", "analytics.mil"), Buffer.from("ok"));
    setDirMtimeRecursive(hashDir, nowMs - (5 - i) * 100_000);
  }
  // Create 4 CoreML .mlmodelc dirs of 3000 bytes each (oldest -> newest).
  for (let i = 0; i < 4; i++) {
    const dir = path.join(paths.coremlCache, `model-${i}.mlmodelc`);
    writeSized(path.join(dir, "weights.bin"), Buffer.alloc(3000, i + 10));
    setDirMtimeRecursive(dir, nowMs - (4 - i) * 100_000);
  }
  // Create orphaned ccdx-coreml-pkg-* temp compile dir inside paths.model.
  const orphanPkg = path.join(paths.model, "ccdx-coreml-pkg-deadbeef");
  writeSized(path.join(orphanPkg, "model.mlpackage", "weights.bin"), Buffer.alloc(5000, 99), nowMs - 5_000);

  // Orphaned ccdx-coreml-pkg-* is counted in probePrivacyDiskCacheBytes and cleared by clearCompiledPrivacyCaches.
  const beforeProbe = probePrivacyDiskCacheBytes({ paths });
  assert.equal(beforeProbe.coreml_bytes, 4 * 3000 + 5000);
  assert.equal(hasCompiledPrivacyCache(paths), true);

  // Prune with tight budgets: e5rt max 2 dirs / 9000 bytes, coreml max 2 dirs / 7000 bytes.
  const pruned = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: true,
    maxE5rtModelDirs: 2,
    maxE5rtBytes: 9000,
    maxCoremlDirs: 2,
    maxCoremlBytes: 7000,
    now: () => nowMs,
  });

  assert.equal(pruned.pruned, true);
  assert.equal(pruned.removedOverBudgetE5rt, 3);
  assert.equal(pruned.removedExcessCoreml, 2);
  assert.equal(pruned.removedOrphanedCoremlPkg, 1);
  assert.equal(fs.existsSync(orphanPkg), false);
  // Newest 2 e5rt dirs kept, oldest 3 evicted.
  assert.equal(fs.existsSync(path.join(buildDir, "hash-4")), true);
  assert.equal(fs.existsSync(path.join(buildDir, "hash-3")), true);
  assert.equal(fs.existsSync(path.join(buildDir, "hash-0")), false);
  assert.equal(fs.existsSync(path.join(buildDir, "hash-1")), false);
  assert.equal(fs.existsSync(path.join(buildDir, "hash-2")), false);
  // Newest 2 coreml dirs kept, oldest 2 evicted.
  assert.equal(fs.existsSync(path.join(paths.coremlCache, "model-3.mlmodelc")), true);
  assert.equal(fs.existsSync(path.join(paths.coremlCache, "model-2.mlmodelc")), true);
  assert.equal(fs.existsSync(path.join(paths.coremlCache, "model-0.mlmodelc")), false);
  assert.equal(fs.existsSync(path.join(paths.coremlCache, "model-1.mlmodelc")), false);

  // Recreate orphan pkg and verify clearCompiledPrivacyCaches removes it too.
  writeSized(path.join(orphanPkg, "model.mlpackage", "weights.bin"), Buffer.alloc(1024, 88));
  assert.equal(await clearCompiledPrivacyCaches(paths), true);
  assert.equal(fs.existsSync(orphanPkg), false);
  assert.equal(probePrivacyDiskCacheBytes({ paths }).coreml_bytes, 0);
});

test("hardlinked CoreML dirs count shared inodes against budget until retained and never claim bytes while a managed link remains", async t => {
  // Case 1: Two hardlinked 12-byte dirs under a 10-byte budget -> neither fits, both removed, 12 bytes reclaimed.
  {
    const { paths } = makeFixture(t);
    const nowMs = Date.now();
    const olderDir = path.join(paths.coremlCache, "older.mlmodelc");
    const newerDir = path.join(paths.coremlCache, "newer.mlmodelc");
    const olderWeight = path.join(olderDir, "weights", "weight.bin");
    const newerWeight = path.join(newerDir, "weights", "weight.bin");
    writeSized(olderWeight, Buffer.alloc(12, 0x11));
    fs.mkdirSync(path.dirname(newerWeight), { recursive: true });
    fs.linkSync(olderWeight, newerWeight);
    setDirMtimeRecursive(olderDir, nowMs - 20_000);
    setDirMtimeRecursive(newerDir, nowMs - 10_000);

    const inspected = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 10,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(inspected.coremlBytes, 12);
    assert.equal(inspected.excessCoremlDirs.length, 2, "rejected newer dir must not let older hardlink pass budget at zero cost");
    assert.equal(inspected.reclaimableBytes, 12);

    const pruned = await prunePrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      allowExclusive: true,
      maxCoremlBytes: 10,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(pruned.pruned, true);
    assert.equal(pruned.removedExcessCoreml, 2);
    assert.equal(pruned.reclaimedBytes, 12);
    assert.equal(fs.existsSync(newerDir), false);
    assert.equal(fs.existsSync(olderDir), false);

    const after = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 10,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(after.coremlBytes, 0);
    assert.equal(after.coremlDirCount, 0);
    assert.equal(after.excessCoremlDirs.length, 0);
    assert.equal(after.needsPrune, false);
  }

  // Case 2: Rejected newer dir (12B shared + 4B unique = 16B) and retained older dir (12B shared) under a 12-byte budget ->
  // only the 4 unique bytes are reclaimable/reclaimed because the shared inode survives in older.mlmodelc.
  {
    const { paths } = makeFixture(t);
    const nowMs = Date.now();
    const olderDir = path.join(paths.coremlCache, "older.mlmodelc");
    const newerDir = path.join(paths.coremlCache, "newer.mlmodelc");
    const olderWeight = path.join(olderDir, "weights", "weight.bin");
    const newerWeight = path.join(newerDir, "weights", "weight.bin");
    writeSized(olderWeight, Buffer.alloc(12, 0x22));
    fs.mkdirSync(path.dirname(newerWeight), { recursive: true });
    fs.linkSync(olderWeight, newerWeight);
    writeSized(path.join(newerDir, "extra.bin"), Buffer.alloc(4, 0x33));
    setDirMtimeRecursive(olderDir, nowMs - 20_000);
    setDirMtimeRecursive(newerDir, nowMs - 10_000);

    const inspected = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 12,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(inspected.coremlBytes, 16);
    assert.equal(inspected.excessCoremlDirs.length, 1);
    assert.equal(inspected.excessCoremlDirs[0].path, newerDir);
    assert.equal(inspected.excessCoremlDirs[0].bytes, 4);
    assert.equal(inspected.reclaimableBytes, 4);

    const pruned = await prunePrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      allowExclusive: true,
      maxCoremlBytes: 12,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(pruned.pruned, true);
    assert.equal(pruned.removedExcessCoreml, 1);
    assert.equal(pruned.reclaimedBytes, 4);
    assert.equal(fs.existsSync(newerDir), false);
    assert.equal(fs.existsSync(olderDir), true);

    const after = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 12,
      maxCoremlDirs: 10,
      now: () => nowMs,
    });
    assert.equal(after.coremlBytes, 12);
    assert.equal(after.coremlDirCount, 1);
    assert.equal(after.excessCoremlDirs.length, 0);
    assert.equal(after.needsPrune, false);
  }

  // Case 3: Retained newer dir and count-evicted older dir sharing only the same 12-byte inode ->
  // removing older.mlmodelc reports 0 bytes reclaimed while the managed link survives in newer.mlmodelc.
  {
    const { paths } = makeFixture(t);
    const nowMs = Date.now();
    const olderDir = path.join(paths.coremlCache, "older.mlmodelc");
    const newerDir = path.join(paths.coremlCache, "newer.mlmodelc");
    const olderWeight = path.join(olderDir, "weights", "weight.bin");
    const newerWeight = path.join(newerDir, "weights", "weight.bin");
    writeSized(olderWeight, Buffer.alloc(12, 0x44));
    fs.mkdirSync(path.dirname(newerWeight), { recursive: true });
    fs.linkSync(olderWeight, newerWeight);
    setDirMtimeRecursive(olderDir, nowMs - 20_000);
    setDirMtimeRecursive(newerDir, nowMs - 10_000);

    const inspected = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 12,
      maxCoremlDirs: 1,
      now: () => nowMs,
    });
    assert.equal(inspected.coremlBytes, 12);
    assert.equal(inspected.excessCoremlDirs.length, 1);
    assert.equal(inspected.excessCoremlDirs[0].path, olderDir);
    assert.equal(inspected.excessCoremlDirs[0].bytes, 0);
    assert.equal(inspected.reclaimableBytes, 0);

    const pruned = await prunePrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      allowExclusive: true,
      maxCoremlBytes: 12,
      maxCoremlDirs: 1,
      now: () => nowMs,
    });
    assert.equal(pruned.pruned, true);
    assert.equal(pruned.removedExcessCoreml, 1);
    assert.equal(pruned.reclaimedBytes, 0);
    assert.equal(fs.existsSync(olderDir), false);
    assert.equal(fs.existsSync(newerDir), true);

    const after = inspectPrivacyCompiledCache(paths, {
      platform: "darwin",
      activeBuild: "26C62",
      maxCoremlBytes: 12,
      maxCoremlDirs: 1,
      now: () => nowMs,
    });
    assert.equal(after.coremlBytes, 12);
    assert.equal(after.coremlDirCount, 1);
    assert.equal(after.needsPrune, false);
  }
});

test("foreign active lease skips Tier 2 eviction cleanly while still reclaiming Tier 1 dead-PID .tmp debris", async t => {
  const { paths } = makeFixture(t);
  const nowMs = Date.now();
  const buildDir = path.join(paths.e5rtCache, "26C62");

  const deadTmp = path.join(buildDir, "active-hash", ".tmp.999992_1.bundle");
  writeSized(path.join(deadTmp, "tmp.bin"), Buffer.alloc(4096, 1), nowMs - 10_000);
  writeSized(path.join(buildDir, "active-hash", "H16G.bundle", "analytics.mil"), Buffer.from("ok"), nowMs - 10_000);
  const orphanPkg = path.join(paths.model, "ccdx-coreml-pkg-inprogress");
  writeSized(path.join(orphanPkg, "weights.bin"), Buffer.alloc(2048, 2), nowMs - 900_000);

  // Acquire an active foreign lease (NOT in ignoreLeaseIds).
  const lease = await acquireSharedPrivacyLease(paths);
  t.after(() => lease.release());

  const result = await prunePrivacyCompiledCache(paths, {
    platform: "darwin",
    activeBuild: "26C62",
    allowExclusive: true,
    exclusiveTimeoutMs: 50,
    now: () => nowMs,
    processAlive: pid => pid === process.pid,
  });

  assert.equal(result.removedDeadTmp, 1, "Tier 1 dead-PID tmp must still be cleaned safely");
  assert.equal(fs.existsSync(deadTmp), false);
  assert.equal(result.tier2SkippedBusy, true, "Tier 2 must skip quietly when another instance holds an active lease");
  assert.equal(fs.existsSync(orphanPkg), true, "Tier 2 orphan pkg must be preserved while foreign lease is active");
});

test("createPrivacyModel automatically prunes on load() and performs one-shot ANE self-heal when analytics.mil is missing", async t => {
  const { home, env, paths } = makeFixture(t);
  const weights = Buffer.from("synthetic-model-weights");
  const runner = Buffer.from("synthetic-native-runner");
  const modelFiles = [{ name: "model_int8.onnx", bytes: weights.length, sha256: sha(weights) }];
  writeSized(path.join(paths.model, "model_int8.onnx"), weights);
  writeSized(paths.runner, runner);
  writeSized(paths.receipt, JSON.stringify({
    release: paths.release,
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
    sha256: sha(runner),
  }));

  // Seed broken e5rt cache (missing analytics.mil) + dead tmp + orphaned ccdx-coreml-pkg-*.
  const buildDir = path.join(paths.e5rtCache, "26C62");
  const brokenHash = path.join(buildDir, "broken-hash");
  writeSized(path.join(brokenHash, "H16G.bundle", "H16G.e5"), Buffer.alloc(4096, 1));
  const deadTmp = path.join(brokenHash, ".tmp.999993_42.bundle");
  writeSized(path.join(deadTmp, "partial.bin"), Buffer.alloc(4096, 2));
  const orphanPkg = path.join(paths.model, "ccdx-coreml-pkg-crashed");
  writeSized(path.join(orphanPkg, "weights.bin"), Buffer.alloc(2048, 3));

  let spawns = 0;
  let maintenanceCallbacks = 0;
  const secondReady = Promise.withResolvers();
  const model = createPrivacyModel({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    modelFiles,
    cacheMaintenanceIntervalMs: 0,
    compiledCacheOptions: { activeBuild: "26C62", processAlive: pid => pid === process.pid },
    onCacheMaintenance: () => { maintenanceCallbacks++; },
    spawnImpl() {
      spawns++;
      const idx = spawns;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
      child.kill = () => setImmediate(() => { child.exitCode = 0; child.emit("exit", 0, null); });
      setImmediate(() => {
        if (idx === 1) {
          // First start reports degraded CoreML (device: null) while broken missing-analytics bundle exists.
          child.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: null }) + "\n");
        } else {
          // After one-shot self-heal purged broken-hash, second start succeeds on Neural Engine.
          child.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine" }) + "\n");
          secondReady.resolve();
        }
      });
      return child;
    },
  });
  t.after(() => model.close());

  await model.load();
  // Pre-spawn maintenance must have cleaned dead tmp and orphan pkg immediately.
  assert.equal(fs.existsSync(deadTmp), false);
  assert.equal(fs.existsSync(orphanPkg), false);
  assert.ok(maintenanceCallbacks >= 1);

  // Wait for one-shot ANE self-heal to stop degraded worker, purge broken-hash, and reload.
  await secondReady.promise;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(spawns, 2, "ANE self-heal must reload once and never loop");
  assert.equal(fs.existsSync(brokenHash), false, "missing-analytics bundle must be purged during ANE self-heal");
  assert.equal(model.snapshot().device, "Neural Engine");
});

test("doctor detects reclaimable compiled privacy cache and doctor --fix cleans safely with service-stop guard", async t => {
  const { home, env, paths } = makeFixture(t);
  writeToken("ghu_fixture", home);
  writeSized(path.join(home, ".codex", "config.toml"), initialCodexConfig(2026, "127.0.0.1"));
  const nowMs = Date.now();
  const buildDir = path.join(paths.e5rtCache, "26C62");

  const deadTmp = path.join(buildDir, "hash-a", ".tmp.999994_1.bundle");
  writeSized(path.join(deadTmp, "partial.bin"), Buffer.alloc(8192, 1), nowMs - 10_000);
  writeSized(path.join(buildDir, "hash-a", "H16G.bundle", "analytics.mil"), Buffer.from("ok"), nowMs - 10_000);
  const orphanPkg = path.join(paths.model, "ccdx-coreml-pkg-orphan");
  writeSized(path.join(orphanPkg, "weights.bin"), Buffer.alloc(16384, 2), nowMs - 900_000);

  const checks = await collectDoctorChecks({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    checkAdapter: false,
    inspectUpdateEnvironmentFn: () => ({ state: "checkout" }),
    inspectCredentialPermissionsFn: () => "private",
    inspectPrivacyCompiledCacheFn: (p, opts) => inspectPrivacyCompiledCache(p, {
      ...opts,
      activeBuild: "26C62",
      now: () => nowMs,
      processAlive: pid => pid === process.pid,
    }),
  });
  const cacheWarn = checks.find(check => check.id === "privacy-compiled-cache");
  assert.equal(cacheWarn?.kind, "warn");
  assert.equal(cacheWarn?.fix, "ccdx doctor --fix");
  assert.match(cacheWarn?.message, /dead temporary bundle/);
  assert.match(cacheWarn?.message, /orphaned CoreML temp package/);

  const baseRepair = {
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    command: () => ({ status: "not_applicable" }),
    config: () => ({ status: "unchanged" }),
    inspectConfig: () => [],
    savedToken: () => "fixture",
    predictionSettings: () => ({ enabled: false }),
    inspectCompiledCache: (p, opts) => inspectPrivacyCompiledCache(p, {
      ...opts,
      activeBuild: "26C62",
      now: () => nowMs,
      processAlive: pid => pid === process.pid,
    }),
    pruneCompiledCache: (p, opts) => prunePrivacyCompiledCache(p, {
      ...opts,
      activeBuild: "26C62",
      now: () => nowMs,
      processAlive: pid => pid === process.pid,
    }),
  };

  // While adapter is running: Tier 1 dead tmp is safely reclaimed, Tier 2 orphan pkg requests service stop.
  const runningChecks = await repairDoctor({ ...baseRepair, adapterRunning: true });
  const runningCache = runningChecks.find(check => check.id === "privacy-compiled-cache");
  assert.equal(runningCache?.kind, "warn");
  assert.equal(runningCache?.result, "needs_service_stop");
  assert.equal(fs.existsSync(deadTmp), false, "Tier 1 dead tmp cleaned even while adapter is running");
  assert.equal(fs.existsSync(orphanPkg), true, "Tier 2 orphan pkg waits for service stop");
  assert.equal(runningChecks.at(-1).id, "prediction", "prediction check must remain last");

  // Once adapter is stopped: Tier 2 orphan pkg is reclaimed and verified.
  const stoppedChecks = await repairDoctor({ ...baseRepair, adapterRunning: false });
  const stoppedCache = stoppedChecks.find(check => check.id === "privacy-compiled-cache");
  assert.equal(stoppedCache?.kind, "ok");
  assert.equal(stoppedCache?.result, "fixed_verified");
  assert.equal(fs.existsSync(orphanPkg), false);
  assert.match(stoppedCache?.message, new RegExp(formatCacheBytes(16384).replace(".", "\\.")));
});
