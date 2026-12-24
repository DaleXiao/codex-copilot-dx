import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { acquireSharedPrivacyLease, clearLegacyCompiledPrivacyCaches, hasLegacyCompiledPrivacyCache, measureCacheDirectoryBytes, privacyLockDomains, probePrivacyDiskCacheBytes, withExclusivePrivacyDirectories } from "../src/privacy-cache-maintenance.mjs";
import { createPrivacyModel, privacyPaths, PRIVACY_COMPONENT_ABI, PRIVACY_COMPONENT_RELEASE, PRIVACY_MODEL_REVISION } from "../src/privacy-model.mjs";
import { createPrivacyDetectionCacheStore, privacyDetectionCachePath } from "../src/privacy-detection-cache-store.mjs";
import { readUserSettings, userSettingsPath } from "../src/user-settings.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");

function writeFileSized(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

async function waitPendingDone(privacy, maxTicks = 100) {
  for (let i = 0; i < maxTicks && privacy.snapshot().action_pending; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("privacyPaths exposes exclusive privacy-v2 CoreML/E5RT cache directories alongside read-only legacy paths", () => {
  const darwinDefault = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "darwin", arch: "arm64" });
  assert.equal(path.basename(darwinDefault.root), "privacy-v2");
  assert.equal(path.basename(darwinDefault.legacyRoot), "privacy");
  assert.equal(darwinDefault.coremlCache, path.join(darwinDefault.model, "coreml"));
  assert.equal(darwinDefault.e5rtHome, path.join(darwinDefault.root, "e5rt-home"));
  assert.equal(
    darwinDefault.e5rtCache,
    path.join(darwinDefault.e5rtHome, "Library", "Caches", darwinDefault.name, "com.apple.e5rt.e5bundlecache"),
  );
  assert.equal(darwinDefault.legacyCoremlCache, path.join(darwinDefault.legacyModel, "coreml"));
  assert.equal(
    darwinDefault.legacyE5rtCache,
    path.join("/tmp/u-home", "Library", "Caches", darwinDefault.name, "com.apple.e5rt.e5bundlecache"),
  );

  const darwinCffixed = privacyPaths({
    home: "/tmp/u-home",
    env: { CFFIXED_USER_HOME: "/tmp/cf-home" },
    platform: "darwin",
    arch: "arm64",
  });
  assert.equal(
    darwinCffixed.e5rtCache,
    path.join(darwinCffixed.e5rtHome, "Library", "Caches", darwinCffixed.name, "com.apple.e5rt.e5bundlecache"),
  );
  assert.equal(
    darwinCffixed.legacyE5rtCache,
    path.join("/tmp/cf-home", "Library", "Caches", darwinCffixed.name, "com.apple.e5rt.e5bundlecache"),
  );

  const win = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "win32", arch: "x64" });
  assert.equal(win.coremlCache, null);
  assert.equal(win.e5rtHome, null);
  assert.equal(win.e5rtCache, null);
  assert.equal(win.legacyCoremlCache, null);
  assert.equal(win.legacyE5rtCache, null);

  const linux = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "linux", arch: "x64" });
  assert.equal(linux.coremlCache, null);
  assert.equal(linux.e5rtHome, null);
  assert.equal(linux.e5rtCache, null);
  assert.equal(linux.legacyCoremlCache, null);
  assert.equal(linux.legacyE5rtCache, null);
});

test("snapshot().cache measures all Option A cache layers, excludes model/components/key, and clear_cache wipes only caches", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-cache-ui-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const onnxPath = path.join(paths.model, "model_int8.onnx");
  const onnxDataPath = path.join(paths.model, "model_int8.onnx_data");
  const tokenizerPath = path.join(paths.model, "tokenizer.json");
  const runnerPath = paths.runner;
  const receiptPath = paths.receipt;
  writeFileSized(onnxPath, Buffer.alloc(1200, 1));
  writeFileSized(onnxDataPath, Buffer.alloc(4096, 2));
  writeFileSized(tokenizerPath, Buffer.alloc(800, 3));
  writeFileSized(runnerPath, Buffer.alloc(2048, 4));
  writeFileSized(receiptPath, JSON.stringify({ release: paths.release }));

  const coremlBlob = path.join(paths.coremlCache, "nested", "weights.bin");
  const e5rtBlob = path.join(paths.e5rtCache, "bundle", "compiled.e5");
  writeFileSized(coremlBlob, Buffer.alloc(3500, 5));
  writeFileSized(e5rtBlob, Buffer.alloc(2500, 6));

  let stage = "ready";
  let windowCacheBytes = 1024;
  let stops = 0;
  let loads = 0;
  const model = {
    paths,
    snapshot: () => ({
      state: stage,
      component_release: paths.release,
      target_component_release: paths.release,
      pending_checks: 0,
      window_cache_bytes: stage === "ready" ? windowCacheBytes : null,
      window_cache_entries: stage === "ready" && windowCacheBytes > 0 ? 4 : null,
    }),
    installed: async () => true,
    download: async () => {},
    load: async () => { loads++;stage = "ready";windowCacheBytes = 0; },
    find: async texts => { windowCacheBytes = 1024;return texts.map(() => []); },
    stop: () => { stops++;stage = "installed";windowCacheBytes = 0; },
    stopAndWait: async () => { stops++;stage = "installed";windowCacheBytes = 0;return { drained: true }; },
    remove: async () => { stage = "not_downloaded"; },
    close() {},
    busy: () => false,
  };

  const privacy = createLocalPrivacy({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    model,
    diskCacheSaveDebounceMs: 0,
  });
  t.after(() => privacy.close());

  await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
  await waitPendingDone(privacy);
  await privacy.action({ action: "persist_cache", persist_cache: true, revision: privacy.snapshot().revision });

  // Populate memory detection cache, memory rule cache (>= 32 chars), and encrypted disk cache.
  const longText = "Synthetic privacy cache payload for rule and detection memoization check.";
  await privacy.prepare({ input: longText }, { protocol: "responses" });

  const keyPath = path.join(path.dirname(userSettingsPath({ home, env })), "privacy-key");
  const encryptedPath = privacyDetectionCachePath({ home, env, platform: "darwin", arch: "arm64" });
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.existsSync(encryptedPath), true);
  const encryptedSize = fs.statSync(encryptedPath).size;
  assert.ok(encryptedSize > 0);

  const before = privacy.snapshot().cache;
  assert.equal(before.encrypted_disk_bytes, encryptedSize);
  assert.equal(before.coreml_bytes, 3500);
  assert.equal(before.e5rt_bytes, 2500);
  assert.equal(before.disk_bytes, encryptedSize + 3500 + 2500);
  assert.ok(before.memory_detection_bytes > 0);
  assert.ok(before.memory_rule_bytes > 0);
  assert.equal(before.memory_window_bytes, 1024);
  assert.equal(before.memory_bytes, before.memory_detection_bytes + before.memory_rule_bytes + 1024);
  assert.equal(before.total_bytes, before.disk_bytes + before.memory_bytes);

  const loadsBeforeClear = loads;
  const cleared = await privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision });
  assert.equal(cleared.cache.total_bytes, 0);
  assert.equal(cleared.cache.disk_bytes, 0);
  assert.equal(cleared.cache.memory_bytes, 0);
  assert.equal(cleared.cache.encrypted_disk_bytes, 0);
  assert.equal(cleared.cache.coreml_bytes, 0);
  assert.equal(cleared.cache.e5rt_bytes, 0);
  assert.equal(cleared.cache.memory_detection_bytes, 0);
  assert.equal(cleared.cache.memory_rule_bytes, 0);
  assert.equal(cleared.cache.memory_window_bytes, 0);
  assert.equal(cleared.persist_cache, true, "clear_cache must preserve persist_cache preference");
  assert.equal(cleared.enabled, true, "clear_cache must preserve enabled preference");
  assert.equal(stops, 1);

  await waitPendingDone(privacy);
  assert.equal(loads, loadsBeforeClear + 1, "enabled model reloads after clearing compiled caches");
  assert.equal(privacy.snapshot().state, "ready");

  // Verify cache files are gone while ONNX model, native component, and key remain intact.
  assert.equal(fs.existsSync(encryptedPath), false);
  assert.equal(fs.existsSync(paths.coremlCache), false);
  assert.equal(fs.existsSync(paths.e5rtCache), false);
  assert.equal(fs.statSync(onnxPath).size, 1200);
  assert.equal(fs.statSync(onnxDataPath).size, 4096);
  assert.equal(fs.statSync(tokenizerPath).size, 800);
  assert.equal(fs.statSync(runnerPath).size, 2048);
  assert.equal(fs.existsSync(receiptPath), true);
  assert.equal(fs.statSync(keyPath).size, 32);
});

test("clear_cache refuses symlinked cache targets and never touches external files", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-cache-symlink-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const outsideDir = path.join(home, "outside-precious");
  const outsideFile = path.join(outsideDir, "keep.txt");
  writeFileSized(outsideFile, "do-not-delete");

  fs.mkdirSync(paths.model, { recursive: true });
  fs.mkdirSync(path.dirname(paths.e5rtCache), { recursive: true });
  fs.symlinkSync(outsideDir, paths.coremlCache);
  fs.symlinkSync(outsideDir, paths.e5rtCache);

  const model = {
    paths,
    snapshot: () => ({ state: "installed", component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => {},
    find: async texts => texts.map(() => []),
    stop: () => {},
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const privacy = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model });
  t.after(() => privacy.close());

  assert.equal(privacy.snapshot().cache.coreml_bytes, 0);
  assert.equal(privacy.snapshot().cache.e5rt_bytes, 0);
  await privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision });

  assert.equal(fs.readFileSync(outsideFile, "utf8"), "do-not-delete");
  assert.equal(fs.lstatSync(paths.coremlCache).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(paths.e5rtCache).isSymbolicLink(), true);
});

test("clear_cache drains live worker before deleting compiled caches, blocks prepare mid-clear, and stays stopped when disabled", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-cache-drain-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const weights = Buffer.from("synthetic-onnx");
  const runner = Buffer.from("synthetic-runner");
  const children = [];
  let holdFirstExit = true;
  let releaseFirstExit;
  const firstKillSeen = Promise.withResolvers();

  const model = createPrivacyModel({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    modelFiles: [{ name: "model_int8.onnx", bytes: weights.length, sha256: sha(weights) }],
    spawnImpl() {
      const child = new EventEmitter();
      const index = children.length;
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_chunk, _enc, cb) { cb(); } });
      child.kill = () => {
        child.killed = true;
        if (index === 0 && holdFirstExit) {
          firstKillSeen.resolve();
          releaseFirstExit = () => { child.exitCode = 0;child.emit("exit", 0, null); };
        } else {
          setImmediate(() => { child.exitCode = 0;child.emit("exit", 0, null); });
        }
      };
      children.push(child);
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine" }) + "\n"));
      return child;
    },
  });
  t.after(() => model.close());

  await fsPromises.mkdir(model.paths.model, { recursive: true });
  await fsPromises.writeFile(path.join(model.paths.model, "model_int8.onnx"), weights);
  await fsPromises.mkdir(path.dirname(model.paths.runner), { recursive: true });
  await fsPromises.writeFile(model.paths.runner, runner);
  await fsPromises.writeFile(model.paths.receipt, JSON.stringify({
    release: model.paths.release,
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
    sha256: sha(runner),
  }));

  const coremlFile = path.join(model.paths.coremlCache, "compiled.mlmodelc", "weights.bin");
  writeFileSized(coremlFile, Buffer.alloc(2048, 9));

  const privacy = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model });
  t.after(() => privacy.close());

  await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
  await waitPendingDone(privacy);
  assert.equal(children.length, 1);
  assert.equal(privacy.snapshot().state, "ready");
  assert.equal(privacy.snapshot().cache.coreml_bytes, 2048);

  const clearPromise = privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision });
  await firstKillSeen.promise;
  await new Promise(resolve => setTimeout(resolve, 20));

  // Worker has not exited yet: compiled cache MUST still exist on disk, and prepare/clear_cache must fail busy.
  assert.equal(fs.existsSync(coremlFile), true, "must not delete coreml cache before worker exits");
  await assert.rejects(
    privacy.prepare({ input: "incoming request while clearing cache" }, { protocol: "responses" }),
    { code: "ccdx_privacy_busy" },
  );
  await assert.rejects(
    privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision }),
    { code: "ccdx_privacy_busy" },
  );
  assert.equal(children.length, 1, "must not spawn a new worker while draining/deleting compiled caches");

  // Release worker exit: deletion completes and enabled model reloads in background.
  releaseFirstExit();
  const clearResult = await clearPromise;
  assert.equal(fs.existsSync(model.paths.coremlCache), false);
  assert.equal(clearResult.cache.coreml_bytes, 0);
  await waitPendingDone(privacy);
  assert.equal(children.length, 2, "enabled model spawns fresh worker after clear_cache");
  assert.equal(privacy.snapshot().state, "ready");

  // Now disable and recreate a CoreML cache file: clear_cache must NOT spawn a worker when disabled.
  await privacy.action({ action: "disable", revision: privacy.snapshot().revision });
  await new Promise(resolve => setTimeout(resolve, 20));
  writeFileSized(coremlFile, Buffer.alloc(1024, 7));
  const disabledClear = await privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision });
  assert.equal(disabledClear.cache.coreml_bytes, 0);
  assert.equal(fs.existsSync(model.paths.coremlCache), false);
  assert.equal(children.length, 2, "disabled clear_cache must not reload worker");
});

test("clear_cache rejects busy while detection is in-flight and when stopAndWait fails to drain", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-cache-busy-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const coremlFile = path.join(paths.coremlCache, "blob.bin");
  writeFileSized(coremlFile, Buffer.alloc(512, 3));

  let releaseFind;
  let drainResult = true;
  const findEntered = Promise.withResolvers();
  const model = {
    paths,
    snapshot: () => ({ state: "ready", component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => {},
    find: async texts => {
      findEntered.resolve();
      await new Promise(resolve => { releaseFind = resolve; });
      return texts.map(() => []);
    },
    stop: () => {},
    stopAndWait: async () => ({ drained: drainResult }),
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const privacy = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model });
  t.after(() => privacy.close());

  await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
  await waitPendingDone(privacy);

  const inFlight = privacy.prepare({ input: "in-flight text" }, { protocol: "responses" });
  await findEntered.promise;

  await assert.rejects(
    privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision }),
    { code: "ccdx_privacy_busy" },
  );
  await assert.rejects(
    privacy.action({ action: "clear_cache", revision: "stale-revision" }),
    { code: "ccdx_privacy_settings_changed" },
  );

  releaseFind();
  await inFlight;

  // Simulate worker failing to drain within timeout: compiled cache must NOT be deleted underneath live worker.
  drainResult = false;
  await assert.rejects(
    privacy.action({ action: "clear_cache", revision: privacy.snapshot().revision }),
    { code: "ccdx_privacy_busy" },
  );
  assert.equal(fs.existsSync(coremlFile), true, "must preserve compiled cache if worker failed to drain");
});

test("dashboard /_ccdx/ui/privacy exposes cache bytes and clears cache over HTTP POST", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-cache-http-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  writeFileSized(path.join(paths.coremlCache, "a.bin"), Buffer.alloc(4096, 1));

  let stage = "ready";
  const model = {
    paths,
    snapshot: () => ({ state: stage, component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => { stage = "ready"; },
    find: async texts => texts.map(() => []),
    stop: () => { stage = "installed"; },
    stopAndWait: async () => { stage = "installed";return { drained: true }; },
    remove: async () => { stage = "not_downloaded"; },
    close() {},
    busy: () => false,
  };
  const privacy = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model });
  const handler = createAdapterHandler({ privacy, env, dashboardOptions: { home, env, authStatusFn: () => ({ profiles: {} }) } });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    handler.cleanup();
    privacy.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const getRes = await fetch(`${base}/_ccdx/ui/privacy`, { headers: { "X-CCDX-Dashboard": "1" } });
  assert.equal(getRes.status, 200);
  const initial = await getRes.json();
  assert.equal(initial.cache.coreml_bytes, 4096);
  assert.equal(initial.cache.total_bytes, 4096);

  const postRes = await fetch(`${base}/_ccdx/ui/privacy`, {
    method: "POST",
    headers: { "X-CCDX-Dashboard": "1", "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ action: "clear_cache", revision: initial.revision }),
  });
  assert.equal(postRes.status, 200);
  const cleared = await postRes.json();
  assert.equal(cleared.cache.total_bytes, 0);
  assert.equal(cleared.cache.coreml_bytes, 0);
});

async function waitForLine(stream, predicate, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${label}; received: ${buf}`));
    }, timeoutMs);
    const onData = chunk => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
          return;
        }
      }
    };
    const onExit = (code, sig) => {
      cleanup();
      reject(new Error(`Child exited early (${code}/${sig}) before ${label}; received: ${buf}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
    };
    stream.on("data", onData);
    stream.once("end", () => onExit("end", null));
  });
}

function setupVerifiedRealModelFixtures(home, env) {
  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const weights = Buffer.from("synthetic-onnx-weights-for-cross-proc");
  const runner = Buffer.from("synthetic-native-runner-for-cross-proc");
  const modelFiles = [{ name: "model_int8.onnx", bytes: weights.length, sha256: sha(weights) }];
  writeFileSized(path.join(paths.model, "model_int8.onnx"), weights);
  writeFileSized(paths.runner, runner);
  writeFileSized(paths.receipt, JSON.stringify({
    release: paths.release,
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
    sha256: sha(runner),
  }));
  return { paths, modelFiles, weights, runner };
}

test("cross-process exclusivity protects shared CoreML/E5RT caches and settings during clear_cache and remove, and blocks new loads during deletion", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-xproc-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const { paths, modelFiles, weights, runner } = setupVerifiedRealModelFixtures(home, env);
  const settingsFile = userSettingsPath({ home, env });
  writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }) + "\n");
  const keyFile = path.join(path.dirname(settingsFile), "privacy-key");
  const keyBytes = Buffer.alloc(32, 0x42);
  writeFileSized(keyFile, keyBytes);

  const coremlFile = path.join(paths.coremlCache, "compiled.mlmodelc", "weights.bin");
  const e5rtFile = path.join(paths.e5rtCache, "bundle", "graph.e5");
  const encryptedFile = privacyDetectionCachePath({ home, env, platform: "darwin", arch: "arm64" });
  writeFileSized(coremlFile, Buffer.alloc(4096, 1));
  writeFileSized(e5rtFile, Buffer.alloc(3072, 2));
  const seedStore = createPrivacyDetectionCacheStore({ home, env, platform: "darwin", arch: "arm64", diskCacheSaveDebounceMs: 0 });
  seedStore.activate({ keyBytes, modelRevision: PRIVACY_MODEL_REVISION, componentRelease: paths.release });
  seedStore.record("seed-entry-key", [{ start: 0, end: 6, label: "common_secret", score: 0.95 }], { componentRelease: paths.release });
  seedStore.close();
  assert.equal(fs.existsSync(encryptedFile), true);

  const localPrivacyUrl = pathToFileURL(path.resolve("src/local-privacy.mjs")).href;
  const privacyModelUrl = pathToFileURL(path.resolve("src/privacy-model.mjs")).href;

  // 1) Process A runs an active detection inside a real child worker sharing the exact same directories.
  const workerScript = `
    process.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine" }) + "\\n");
    let buf = "";
    let heldJob = null;
    process.stdin.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.texts) {
          heldJob = msg;
        }
      }
    });
    process.on("SIGUSR1", () => {
      if (heldJob) {
        process.stdout.write(JSON.stringify({ id: heldJob.id, found: heldJob.texts.map(() => []) }) + "\\n");
        heldJob = null;
      }
    });
  `;
  const procAScript = `
    import { spawn } from "node:child_process";
    import { createLocalPrivacy } from ${JSON.stringify(localPrivacyUrl)};
    import { createPrivacyModel } from ${JSON.stringify(privacyModelUrl)};
    const home = ${JSON.stringify(home)};
    const env = ${JSON.stringify(env)};
    const modelFiles = ${JSON.stringify(modelFiles)};
    let workerProc = null;
    const model = createPrivacyModel({
      home, env, platform: "darwin", arch: "arm64", modelFiles,
      spawnImpl() {
        workerProc = spawn(process.execPath, ["-e", ${JSON.stringify(workerScript)}], { stdio: ["pipe", "pipe", "ignore"] });
        return workerProc;
      },
    });
    const privacy = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model });
    await model.load();
    const pending = privacy.prepare({ input: "cross-process active detection payload" }, { protocol: "responses" });
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ event: "detecting", pid: process.pid, worker_pid: workerProc?.pid }) + "\\n");
    }, 30);
    process.stdin.once("data", async () => {
      try {
        if (workerProc && process.platform !== "win32") workerProc.kill("SIGUSR1");
        else if (workerProc) workerProc.kill();
      } catch {}
      await pending.catch(() => {});
      await model.stopAndWait().catch(() => {});
      privacy.close();
      process.stdout.write(JSON.stringify({ event: "exiting" }) + "\\n");
      process.exit(0);
    });
  `;

  const procA = spawn(process.execPath, ["--input-type=module", "-e", procAScript], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { procA.kill("SIGKILL"); } catch {} });
  const procAStarted = await waitForLine(procA.stdout, msg => msg.event === "detecting", "Process A detecting");
  assert.ok(procAStarted.pid > 0 && procAStarted.worker_pid > 0);

  // Process B shares the same directories and tries clear_cache and remove while Process A is detecting.
  const modelB = createPrivacyModel({
    home, env, platform: "darwin", arch: "arm64", modelFiles,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
      child.kill = () => setImmediate(() => { child.exitCode = 0;child.emit("exit", 0, null); });
      setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine" }) + "\n"));
      return child;
    },
  });
  const privacyB = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model: modelB, lockTimeoutMs: 1500 });
  t.after(() => privacyB.close());

  await assert.rejects(
    privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision }),
    error => error.code === "ccdx_privacy_shared_cache_busy" && error.statusCode === 503 && /another ccdx instance/i.test(error.message),
  );
  await assert.rejects(
    privacyB.action({ action: "remove", revision: privacyB.snapshot().revision }),
    error => error.code === "ccdx_privacy_shared_cache_busy" && error.statusCode === 503,
  );

  // All shared caches, ONNX model, native component, key, and user settings MUST remain intact.
  assert.equal(fs.existsSync(coremlFile), true, "CoreML cache must stay intact while Process A is active");
  assert.equal(fs.existsSync(e5rtFile), true, "E5RT cache must stay intact while Process A is active");
  assert.equal(fs.existsSync(encryptedFile), true, "Encrypted cache must stay intact while Process A is active");
  assert.equal(fs.statSync(path.join(paths.model, "model_int8.onnx")).size, weights.length);
  assert.equal(fs.statSync(paths.runner).size, runner.length);
  assert.equal(readUserSettings({ home, env, strict: true }).privacy_enabled, true);
  assert.equal(readUserSettings({ home, env, strict: true }).privacy_persist_cache, true);

  // Let Process A finish and exit cleanly.
  const procAExited = new Promise(resolve => procA.once("exit", resolve));
  procA.stdin.write("done\n");
  await procAExited;

  // Wait for Process B's warm() worker if any, then trigger clear_cache: must succeed and drop disk cache to 0.
  await waitPendingDone(privacyB);
  const cleared = await privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision });
  assert.equal(cleared.cache.disk_bytes, 0);
  assert.equal(cleared.cache.coreml_bytes, 0);
  assert.equal(cleared.cache.e5rt_bytes, 0);
  assert.equal(cleared.cache.encrypted_disk_bytes, 0);
  assert.equal(fs.existsSync(paths.coremlCache), false);
  assert.equal(fs.existsSync(paths.e5rtCache), false);
  assert.equal(fs.existsSync(encryptedFile), false);
  // ONNX model weights, native component, key, and user settings MUST remain intact.
  assert.equal(fs.statSync(path.join(paths.model, "model_int8.onnx")).size, weights.length);
  assert.equal(fs.statSync(paths.runner).size, runner.length);
  assert.equal(fs.existsSync(paths.receipt), true);
  assert.equal(fs.statSync(keyFile).size, 32);
  assert.equal(readUserSettings({ home, env, strict: true }).privacy_enabled, true);
  assert.equal(readUserSettings({ home, env, strict: true }).privacy_persist_cache, true);

  // Wait for Process B's post-clear background reload to finish, then stop Process B before testing Process C.
  await waitPendingDone(privacyB);
  await modelB.stopAndWait();

  // 2) While an exclusive deletion lock is held, a new Process C attempting model.load() MUST wait until deletion finishes.
  writeFileSized(coremlFile, Buffer.alloc(2048, 4));
  const lockAcquired = Promise.withResolvers();
  const releaseExclusive = Promise.withResolvers();
  const exclusiveWork = withExclusivePrivacyDirectories(paths, async () => {
    lockAcquired.resolve();
    await releaseExclusive.promise;
    await fsPromises.rm(paths.coremlCache, { recursive: true, force: true });
  });
  await lockAcquired.promise;

  const procCScript = `
    import fs from "node:fs";
    import { EventEmitter } from "node:events";
    import { PassThrough, Writable } from "node:stream";
    import { createPrivacyModel } from ${JSON.stringify(privacyModelUrl)};
    const home = ${JSON.stringify(home)};
    const env = ${JSON.stringify(env)};
    const modelFiles = ${JSON.stringify(modelFiles)};
    const coremlFile = ${JSON.stringify(coremlFile)};
    const model = createPrivacyModel({
      home, env, platform: "darwin", arch: "arm64", modelFiles,
      spawnImpl() {
        process.stdout.write(JSON.stringify({ event: "spawned", coreml_exists: fs.existsSync(coremlFile) }) + "\\n");
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
        child.kill = () => {};
        setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CPU" }) + "\\n"));
        return child;
      },
    });
    process.stdout.write(JSON.stringify({ event: "loading" }) + "\\n");
    await model.load();
    process.stdout.write(JSON.stringify({ event: "ready" }) + "\\n");
    model.close();
    process.exit(0);
  `;
  const procC = spawn(process.execPath, ["--input-type=module", "-e", procCScript], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { procC.kill("SIGKILL"); } catch {} });
  await waitForLine(procC.stdout, msg => msg.event === "loading", "Process C loading");

  let spawnedEarly = false;
  const onEarlyData = chunk => {
    if (chunk.toString("utf8").includes('"spawned"')) spawnedEarly = true;
  };
  procC.stdout.on("data", onEarlyData);
  await new Promise(resolve => setTimeout(resolve, 120));
  procC.stdout.off("data", onEarlyData);
  assert.equal(spawnedEarly, false, "Process C must NOT spawn/open directories while exclusive deletion lock is held");

  // Release exclusive deletion: Process C must unblock and observe post-deletion clean state.
  const spawnedPromise = waitForLine(procC.stdout, msg => msg.event === "spawned", "Process C spawned after unlock");
  releaseExclusive.resolve();
  await exclusiveWork;
  const spawnedMsg = await spawnedPromise;
  assert.equal(spawnedMsg.coreml_exists, false, "Process C must open directories only after exclusive deletion completes");
  await new Promise(resolve => procC.once("exit", resolve));
});

test("cross-process lease reclaims crashed-process leases and keeps lock domains outside privacy-v2 root", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-xproc-crash-"));
  const sharedCache = path.join(home, "cache-shared");
  const envA = { XDG_CONFIG_HOME: path.join(home, "cfg-a"), XDG_CACHE_HOME: sharedCache, CFFIXED_USER_HOME: home };
  const envB = { XDG_CONFIG_HOME: path.join(home, "cfg-b"), XDG_CACHE_HOME: sharedCache, CFFIXED_USER_HOME: home };
  const envOther = { XDG_CONFIG_HOME: path.join(home, "cfg-c"), XDG_CACHE_HOME: path.join(home, "cache-other"), CFFIXED_USER_HOME: home };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const setupA = setupVerifiedRealModelFixtures(home, envA);
  const pathsB = privacyPaths({ home, env: envB, platform: "darwin", arch: "arm64" });
  const pathsOther = privacyPaths({ home, env: envOther, platform: "darwin", arch: "arm64" });
  assert.equal(setupA.paths.e5rtCache, pathsB.e5rtCache, "same XDG_CACHE_HOME shares exclusive privacy-v2 E5RT cache");
  assert.notEqual(setupA.paths.e5rtCache, pathsOther.e5rtCache, "different XDG_CACHE_HOME isolates privacy-v2 E5RT cache");
  const domains = privacyLockDomains(pathsB);
  assert.deepEqual(domains, [`${path.resolve(pathsB.root)}.locks`], "privacy-v2 lock domain stays strictly outside paths.root");
  const externalDomains = privacyLockDomains({
    root: pathsB.root,
    e5rtCache: path.join(home, "external-e5rt", "com.apple.e5rt.e5bundlecache"),
  });
  assert.equal(externalDomains.length, 2, "external custom e5rtCache adds a second canonical lock domain");

  const e5rtFile = path.join(pathsB.e5rtCache, "bundle", "shared.e5");
  writeFileSized(e5rtFile, Buffer.alloc(2048, 8));

  const privacyModelUrl = pathToFileURL(path.resolve("src/privacy-model.mjs")).href;
  const holdScript = `
    import { EventEmitter } from "node:events";
    import { PassThrough, Writable } from "node:stream";
    import { createPrivacyModel } from ${JSON.stringify(privacyModelUrl)};
    const model = createPrivacyModel({
      home: ${JSON.stringify(home)},
      env: ${JSON.stringify(envA)},
      platform: "darwin",
      arch: "arm64",
      modelFiles: ${JSON.stringify(setupA.modelFiles)},
      spawnImpl() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stdin = new Writable({ write(_c, _e, cb) { cb(); } });
        child.kill = () => {};
        setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine" }) + "\\n"));
        return child;
      },
    });
    await model.load();
    process.stdout.write(JSON.stringify({ event: "ready" }) + "\\n");
    setInterval(() => {}, 10_000);
  `;
  const procA = spawn(process.execPath, ["--input-type=module", "-e", holdScript], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { procA.kill("SIGKILL"); } catch {} });
  await waitForLine(procA.stdout, msg => msg.event === "ready", "Process A ready");

  const mockModelB = {
    paths: pathsB,
    snapshot: () => ({ state: "installed", component_release: null, target_component_release: pathsB.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => {},
    find: async texts => texts.map(() => []),
    stop: () => {},
    stopAndWait: async () => ({ drained: true }),
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const privacyB = createLocalPrivacy({ home, env: envB, platform: "darwin", arch: "arm64", model: mockModelB });
  t.after(() => privacyB.close());

  // While Process A is alive, Process B must refuse to delete shared privacy-v2 E5RT cache.
  await assert.rejects(
    privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision }),
    { code: "ccdx_privacy_shared_cache_busy" },
  );
  assert.equal(fs.existsSync(e5rtFile), true);

  // Crash Process A via SIGKILL (leaving lease file behind on disk).
  const exited = new Promise(resolve => procA.once("exit", resolve));
  procA.kill("SIGKILL");
  await exited;

  // Process B reclaims the dead-PID lease automatically and clears shared privacy-v2 E5RT cache cleanly.
  const cleared = await privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision });
  assert.equal(cleared.cache.e5rt_bytes, 0);
  assert.equal(fs.existsSync(pathsB.e5rtCache), false);
});

test("mixed-version v1.6.16 active detection: new version isolates caches, preserves legacy shared files with reason on clear_cache and remove, and frees exclusive disk caches", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-mixed-v1616-"));
  const env = {
    XDG_CONFIG_HOME: path.join(home, "cfg"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    CFFIXED_USER_HOME: home,
  };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const weights = Buffer.from("synthetic-legacy-v1616-weights");
  const modelFiles = [{ name: "model_int8.onnx", bytes: weights.length, sha256: sha(weights) }];

  // Seed ONLY the legacy v1.6.16 install layout (<cache>/codex-copilot-dx/privacy + ~/Library/Caches/.../e5bundlecache).
  const legacyWeightsPath = path.join(paths.legacyModel, "model_int8.onnx");
  const legacyRunnerPath = path.join(paths.legacyComponents, paths.release, paths.name);
  const legacyReceiptPath = legacyRunnerPath + ".json";
  const legacyCoremlFile = path.join(paths.legacyCoremlCache, "compiled.mlmodelc", "weights.bin");
  const legacyE5rtFile = path.join(paths.legacyE5rtCache, "bundle", "graph.e5");
  const workerScript = `#!/usr/bin/env node
const readline = require("node:readline");
const gateFile = process.env.CCDX_TEST_GATE_FILE || "";
const fs = require("node:fs");
process.stdout.write(JSON.stringify({ ready: true, backend: "CoreML", device: "Neural Engine", window_cache: true, window_plan: true, cancel_between_windows: true, cpu_short_batch: true, window_cache_entries: 0, window_cache_bytes: 0 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.cancel_id) return;
  const finish = () => {
    process.stdout.write(JSON.stringify({ id: msg.id, found: msg.texts.map(() => []), complete: true }) + "\\n");
  };
  if (!gateFile || fs.existsSync(gateFile)) { finish(); return; }
  const timer = setInterval(() => {
    if (fs.existsSync(gateFile)) { clearInterval(timer); finish(); }
  }, 15);
  timer.unref?.();
});
`;
  writeFileSized(legacyWeightsPath, weights);
  writeFileSized(legacyRunnerPath, workerScript);
  fs.chmodSync(legacyRunnerPath, 0o700);
  writeFileSized(legacyReceiptPath, JSON.stringify({
    release: paths.release,
    abi: PRIVACY_COMPONENT_ABI,
    model_revision: PRIVACY_MODEL_REVISION,
    sha256: sha(Buffer.from(workerScript)),
  }) + "\n");
  writeFileSized(legacyCoremlFile, Buffer.alloc(4096, 1));
  writeFileSized(legacyE5rtFile, Buffer.alloc(3072, 2));

  const settingsFile = userSettingsPath({ home, env });
  writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }) + "\n");
  const privacyKeyPath = path.join(path.dirname(settingsFile), "privacy-key");
  const privacyKeyBytes = Buffer.alloc(32, 0x33);
  writeFileSized(privacyKeyPath, privacyKeyBytes);
  fs.chmodSync(privacyKeyPath, 0o600);

  // Process A simulates v1.6.16: runs directly against paths.legacyRoot with NO lease protocol and holds an active detection job.
  const gateFile = path.join(home, "release-legacy-a.gate");
  const legacyProcessAScript = `
    import { spawn } from "node:child_process";
    import { createInterface } from "node:readline";
    import fs from "node:fs";
    const child = spawn(process.execPath, [${JSON.stringify(legacyRunnerPath)}, ${JSON.stringify(paths.legacyModel)}], {
      env: { ...process.env, HOME: ${JSON.stringify(home)}, CFFIXED_USER_HOME: ${JSON.stringify(home)}, CCDX_TEST_GATE_FILE: ${JSON.stringify(gateFile)} },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const ready = JSON.parse((await lines.next()).value);
    if (!ready.ready) process.exit(2);
    child.stdin.write(JSON.stringify({ id: 1, texts: ["legacy v1.6.16 in-flight check"] }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "legacy_in_flight", worker_pid: child.pid }) + "\\n");
    const reply = JSON.parse((await lines.next()).value);
    const coremlIntact = fs.existsSync(${JSON.stringify(legacyCoremlFile)});
    const e5rtIntact = fs.existsSync(${JSON.stringify(legacyE5rtFile)});
    const weightsIntact = fs.existsSync(${JSON.stringify(legacyWeightsPath)});
    const runnerIntact = fs.existsSync(${JSON.stringify(legacyRunnerPath)});
    process.stdout.write(JSON.stringify({ event: "legacy_done", complete: reply.complete === true, coremlIntact, e5rtIntact, weightsIntact, runnerIntact }) + "\\n");
    child.kill();
    await new Promise(resolve => child.once("exit", resolve));
  `;
  const procA = spawn(process.execPath, ["--input-type=module", "-e", legacyProcessAScript], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { procA.kill("SIGKILL"); } catch {} });
  await waitForLine(procA.stdout, msg => msg.event === "legacy_in_flight", "Legacy v1.6.16 Process A in-flight");

  // Process B runs this PR: starts with ONLY legacy files present, adopts immutable weights/runner read-only into privacy-v2,
  // and isolates worker argv[1] + HOME/CFFIXED_USER_HOME to privacy-v2.
  const spawnedCalls = [];
  const modelB = createPrivacyModel({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    modelFiles,
    spawnImpl(runnerFile, args, spawnOpts) {
      spawnedCalls.push({ runnerFile, args, env: spawnOpts?.env });
      return spawn(process.execPath, [runnerFile, ...args], { env: { ...process.env, ...spawnOpts?.env }, stdio: ["pipe", "pipe", "ignore"] });
    },
  });
  let clock = 10_000;
  const privacyB = createLocalPrivacy({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    model: modelB,
    now: () => clock,
    cacheSaveDebounceMs: 10,
  });
  t.after(() => { privacyB.close();modelB.close(); });

  await modelB.load();
  await waitPendingDone(privacyB);
  assert.equal(modelB.snapshot().state, "ready");
  assert.equal(spawnedCalls.length >= 1, true);
  assert.equal(spawnedCalls[0].args[0], paths.model, "new version must pass exclusive privacy-v2 model dir to worker");
  assert.equal(spawnedCalls[0].env.HOME, paths.e5rtHome, "new version must isolate darwin worker HOME to privacy-v2/e5rt-home");
  assert.equal(spawnedCalls[0].env.CFFIXED_USER_HOME, paths.e5rtHome, "new version must isolate darwin worker CFFIXED_USER_HOME to privacy-v2/e5rt-home");

  // Sub-case 1: Only legacy shared caches exist on disk while v1.6.16 is detecting -> clear_cache preserves legacy files & reports reason.
  const onlyLegacyCleared = await privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision });
  assert.equal(fs.existsSync(legacyCoremlFile), true, "legacy CoreML cache must be preserved while v1.6.16 runs");
  assert.equal(fs.existsSync(legacyE5rtFile), true, "legacy E5RT cache must be preserved while v1.6.16 runs");
  assert.equal(onlyLegacyCleared.cache.legacy_shared_bytes, 4096 + 3072);
  assert.equal(onlyLegacyCleared.cache.legacy_coreml_bytes, 4096);
  assert.equal(onlyLegacyCleared.cache.legacy_e5rt_bytes, 3072);
  assert.equal(onlyLegacyCleared.cache.legacy_shared_preserved_reason, "legacy_unmanaged");
  assert.equal(onlyLegacyCleared.last_cache_action.action, "clear_cache");
  assert.equal(onlyLegacyCleared.last_cache_action.preserved_legacy_bytes, 4096 + 3072);
  assert.equal(onlyLegacyCleared.last_cache_action.reason, "legacy_unmanaged");

  // Sub-case 2: New-version-exclusive caches exist inside privacy-v2 while v1.6.16 is STILL detecting ->
  // clear_cache genuinely frees exclusive disk space, keeps privacy-v2 weights/component/key/settings AND legacy files intact.
  const exclusiveCoremlFile = path.join(paths.coremlCache, "compiled.mlmodelc", "weights.bin");
  const exclusiveE5rtFile = path.join(paths.e5rtCache, "bundle", "graph.e5");
  writeFileSized(exclusiveCoremlFile, Buffer.alloc(5120, 4));
  writeFileSized(exclusiveE5rtFile, Buffer.alloc(2560, 5));
  const encryptedCachePath = privacyDetectionCachePath({ home, env, platform: "darwin", arch: "arm64" });
  const seedStore = createPrivacyDetectionCacheStore({ home, env, platform: "darwin", arch: "arm64", saveDebounceMs: 10 });
  seedStore.activate({ keyBytes: privacyKeyBytes, modelRevision: PRIVACY_MODEL_REVISION, componentRelease: paths.release });
  seedStore.record("exclusive-cache-entry", [{ start: 0, end: 5, label: "common_secret", score: 0.99 }]);
  seedStore.close();
  assert.equal(fs.existsSync(encryptedCachePath), true);

  clock += 3_000;
  const beforeExclusiveClear = privacyB.snapshot();
  assert.ok(beforeExclusiveClear.cache.disk_bytes >= 5120 + 2560);
  const afterExclusiveClear = await privacyB.action({ action: "clear_cache", revision: beforeExclusiveClear.revision });
  assert.equal(afterExclusiveClear.cache.disk_bytes, 0);
  assert.equal(afterExclusiveClear.cache.coreml_bytes, 0);
  assert.equal(afterExclusiveClear.cache.e5rt_bytes, 0);
  assert.equal(afterExclusiveClear.cache.encrypted_disk_bytes, 0);
  assert.equal(fs.existsSync(paths.coremlCache), false, "exclusive privacy-v2 CoreML cache must be deleted");
  assert.equal(fs.existsSync(paths.e5rtCache), false, "exclusive privacy-v2 E5RT cache must be deleted");
  assert.equal(fs.existsSync(encryptedCachePath), false, "exclusive encrypted detection cache must be deleted");
  assert.ok(afterExclusiveClear.last_cache_action.cleared_bytes >= 5120 + 2560);
  assert.equal(afterExclusiveClear.cache.legacy_shared_bytes, 4096 + 3072);
  assert.equal(afterExclusiveClear.cache.legacy_shared_preserved_reason, "legacy_unmanaged");
  assert.equal(fs.existsSync(path.join(paths.model, "model_int8.onnx")), true, "privacy-v2 ONNX weights must stay intact");
  assert.equal(fs.existsSync(paths.runner), true, "privacy-v2 native component must stay intact");
  assert.equal(fs.existsSync(privacyKeyPath), true, "privacy-key must stay intact");
  assert.equal(readUserSettings({ home, env }).privacy_enabled, true);
  assert.equal(fs.existsSync(legacyCoremlFile), true, "legacy CoreML cache must remain untouched");
  assert.equal(fs.existsSync(legacyE5rtFile), true, "legacy E5RT cache must remain untouched");
  await waitPendingDone(privacyB);

  // Sub-case 3: While v1.6.16 is STILL detecting, Process B calls remove -> deletes ONLY privacy-v2,
  // never touches legacyRoot/legacyE5rtCache, stays not_downloaded, and reports legacy preservation reason.
  const removed = await privacyB.action({ action: "remove", revision: privacyB.snapshot().revision });
  assert.equal(removed.enabled, false);
  assert.equal(removed.state, "not_downloaded");
  assert.equal(fs.existsSync(paths.root), false, "remove must delete exclusive privacy-v2 root");
  assert.equal(fs.existsSync(legacyWeightsPath), true, "remove must NEVER delete legacy v1.6.16 weights");
  assert.equal(fs.existsSync(legacyRunnerPath), true, "remove must NEVER delete legacy v1.6.16 component");
  assert.equal(fs.existsSync(legacyCoremlFile), true, "remove must NEVER delete legacy v1.6.16 CoreML cache");
  assert.equal(fs.existsSync(legacyE5rtFile), true, "remove must NEVER delete legacy v1.6.16 E5RT cache");
  assert.equal(removed.cache.legacy_shared_bytes, 4096 + 3072);
  assert.equal(removed.cache.legacy_install_present, true);
  assert.equal(removed.cache.legacy_shared_preserved_reason, "legacy_unmanaged");
  assert.equal(removed.last_cache_action.action, "remove");
  assert.equal(removed.last_cache_action.reason, "legacy_unmanaged");
  assert.equal(await modelB.installed(), false, "remove must not silently revive legacy install on installed()");

  // Release legacy v1.6.16 Process A's in-flight check and confirm it completes cleanly with all shared files intact.
  const legacyDonePromise = waitForLine(procA.stdout, msg => msg.event === "legacy_done", "Legacy v1.6.16 Process A done");
  writeFileSized(gateFile, "release\n");
  const legacyDone = await legacyDonePromise;
  assert.equal(legacyDone.complete, true);
  assert.equal(legacyDone.coremlIntact, true);
  assert.equal(legacyDone.e5rtIntact, true);
  assert.equal(legacyDone.weightsIntact, true);
  assert.equal(legacyDone.runnerIntact, true);
  await new Promise(resolve => procA.once("exit", resolve));
});

test("two instances using custom mock models enforce shared lease exclusivity during active detection", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-dual-mock-"));
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache") };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const coremlFile = path.join(paths.coremlCache, "mock.bin");
  writeFileSized(coremlFile, Buffer.alloc(1024, 5));
  writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true }) + "\n");

  const entered = Promise.withResolvers();
  let releaseFind;
  const modelA = {
    paths,
    snapshot: () => ({ state: "ready", component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => {},
    find: async texts => {
      entered.resolve();
      await new Promise(resolve => { releaseFind = resolve; });
      return texts.map(() => []);
    },
    stop: () => {},
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const modelB = {
    paths,
    snapshot: () => ({ state: "installed", component_release: null, target_component_release: paths.release, pending_checks: 0 }),
    installed: async () => true,
    download: async () => {},
    load: async () => {},
    find: async texts => texts.map(() => []),
    stop: () => {},
    stopAndWait: async () => ({ drained: true }),
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const privacyA = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model: modelA });
  const privacyB = createLocalPrivacy({ home, env, platform: "darwin", arch: "arm64", model: modelB });
  t.after(() => { privacyA.close();privacyB.close(); });

  const inFlight = privacyA.prepare({ input: "mock instance A active check" }, { protocol: "responses" });
  await entered.promise;

  await assert.rejects(
    privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision }),
    { code: "ccdx_privacy_shared_cache_busy" },
  );
  await assert.rejects(
    privacyB.action({ action: "remove", revision: privacyB.snapshot().revision }),
    { code: "ccdx_privacy_shared_cache_busy" },
  );
  assert.equal(fs.existsSync(coremlFile), true);

  releaseFind();
  await inFlight;

  const cleared = await privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision });
  assert.equal(cleared.cache.coreml_bytes, 0);
  assert.equal(fs.existsSync(paths.coremlCache), false);
});

test("privacy disk cache measurement deduplicates hardlinked CoreML weight files without undercounting separate files or domains", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-hardlink-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: path.join(home, "cache"), XDG_CONFIG_HOME: path.join(home, "config") };
  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });

  // Simulate CoreML compiling 5 length-bucket .mlmodelc bundles that hardlink one shared weight.bin.
  const firstWeight = path.join(paths.coremlCache, "bucket-0.mlmodelc", "weights", "weight.bin");
  writeFileSized(firstWeight, Buffer.alloc(10_000, 0x41));
  writeFileSized(path.join(paths.coremlCache, "bucket-0.mlmodelc", "model.mil"), Buffer.alloc(200, 0x42));
  for (let i = 1; i < 5; i += 1) {
    const targetWeight = path.join(paths.coremlCache, `bucket-${i}.mlmodelc`, "weights", "weight.bin");
    fs.mkdirSync(path.dirname(targetWeight), { recursive: true });
    fs.linkSync(firstWeight, targetWeight);
    writeFileSized(path.join(paths.coremlCache, `bucket-${i}.mlmodelc`, "model.mil"), Buffer.alloc(200, 0x42));
  }

  // Simulate E5RT storing separate non-hardlinked bundles plus one cross-directory hardlink to coreml.
  writeFileSized(path.join(paths.e5rtCache, "bundle-a", "weights.bin"), Buffer.alloc(4_000, 0x43));
  writeFileSized(path.join(paths.e5rtCache, "bundle-b", "weights.bin"), Buffer.alloc(4_000, 0x44));
  const sharedInE5rt = path.join(paths.e5rtCache, "bundle-shared", "weights.bin");
  fs.mkdirSync(path.dirname(sharedInE5rt), { recursive: true });
  fs.linkSync(firstWeight, sharedInE5rt);

  // Legacy CoreML cache also hardlinks multiple buckets, and even if hardlinked to managed,
  // legacy accounting stays independent because clearing managed cache does not free legacy links.
  const legacyFirst = path.join(paths.legacyCoremlCache, "legacy-0.mlmodelc", "weights", "weight.bin");
  fs.mkdirSync(path.dirname(legacyFirst), { recursive: true });
  fs.linkSync(firstWeight, legacyFirst);
  const legacySecond = path.join(paths.legacyCoremlCache, "legacy-1.mlmodelc", "weights", "weight.bin");
  fs.mkdirSync(path.dirname(legacySecond), { recursive: true });
  fs.linkSync(legacyFirst, legacySecond);

  // Single directory helper counts the 5 hardlinked 10_000-byte weights once + 5 * 200 = 11_000.
  assert.equal(measureCacheDirectoryBytes(paths.coremlCache, paths.model), 11_000);

  // Probe deduplicates within managed (coreml + e5rt) and independently within legacy.
  const probed = probePrivacyDiskCacheBytes({ paths });
  assert.equal(probed.coreml_bytes, 11_000);
  assert.equal(probed.e5rt_bytes, 8_000);
  assert.equal(probed.disk_bytes, 19_000);
  assert.equal(probed.legacy_coreml_bytes, 10_000);
  assert.equal(probed.legacy_shared_bytes, 10_000);

  // Verify end-to-end snapshot reports deduplicated numbers.
  const privacy = createLocalPrivacy({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    model: {
      snapshot: () => ({ state: "installed", component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
      installed: async () => true,
      download: async () => {},
      load: async () => {},
      find: async texts => texts.map(() => []),
      stop: () => {},
      stopAndWait: async () => ({ drained: true }),
      remove: async () => {},
      close() {},
      busy: () => false,
    },
  });
  t.after(() => privacy.close());
  const snap = privacy.snapshot().cache;
  assert.equal(snap.coreml_bytes, 11_000);
  assert.equal(snap.e5rt_bytes, 8_000);
  assert.equal(snap.disk_bytes, 19_000);
  assert.equal(snap.legacy_shared_bytes, 10_000);
});

test("explicit clear_legacy_cache requires confirmation, guards exclusivity and symlinks, and deletes only legacy compiled caches", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-clear-legacy-"));
  const env = {
    XDG_CONFIG_HOME: path.join(home, "cfg"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    CFFIXED_USER_HOME: home,
  };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  const legacyWeights = path.join(paths.legacyModel, "model_int8.onnx");
  const legacyRunner = path.join(paths.legacyComponents, paths.release, paths.name);
  const legacyCoremlFile = path.join(paths.legacyCoremlCache, "compiled.mlmodelc", "weights.bin");
  const legacyE5rtFile = path.join(paths.legacyE5rtCache, "bundle", "graph.e5");
  const siblingE5rtParentFile = path.join(path.dirname(paths.legacyE5rtCache), "keep-sibling.txt");
  const v2Weights = path.join(paths.model, "model_int8.onnx");
  const v2CoremlFile = path.join(paths.coremlCache, "compiled.mlmodelc", "weights.bin");
  const v2E5rtFile = path.join(paths.e5rtCache, "bundle", "graph.e5");

  writeFileSized(legacyWeights, Buffer.alloc(1024, 1));
  writeFileSized(legacyRunner, Buffer.alloc(512, 2));
  writeFileSized(legacyCoremlFile, Buffer.alloc(4096, 3));
  writeFileSized(legacyE5rtFile, Buffer.alloc(8192, 4));
  writeFileSized(siblingE5rtParentFile, Buffer.from("keep"));
  writeFileSized(v2Weights, Buffer.alloc(2048, 5));
  writeFileSized(v2CoremlFile, Buffer.alloc(3072, 6));
  writeFileSized(v2E5rtFile, Buffer.alloc(1536, 7));

  let busy = false;
  let stopCalls = 0;
  let loadCalls = 0;
  const privacy = createLocalPrivacy({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    lockTimeoutMs: 120,
    model: {
      snapshot: () => ({ state: "ready", component_release: paths.release, target_component_release: paths.release, pending_checks: 0 }),
      installed: async () => true,
      download: async () => {},
      load: async () => { loadCalls++; },
      find: async texts => texts.map(() => []),
      stop: () => { stopCalls++; },
      stopAndWait: async () => { stopCalls++; return { drained: true }; },
      remove: async () => {},
      close() {},
      busy: () => busy,
    },
  });
  t.after(() => privacy.close());

  const rev = privacy.snapshot().revision;
  assert.equal(privacy.snapshot().cache.legacy_shared_bytes, 4096 + 8192);

  // 1. Missing or false confirm_legacy is rejected without deleting anything.
  await assert.rejects(() => privacy.action({ action: "clear_legacy_cache", revision: rev }), { code: "ccdx_privacy_action_invalid" });
  await assert.rejects(() => privacy.action({ action: "clear_legacy_cache", revision: rev, confirm_legacy: false }), { code: "ccdx_privacy_action_invalid" });
  await assert.rejects(() => privacy.action({ action: "clear_legacy_cache", revision: "stale-rev", confirm_legacy: true }), { code: "ccdx_privacy_settings_changed" });
  assert.equal(fs.existsSync(legacyCoremlFile), true);
  assert.equal(fs.existsSync(legacyE5rtFile), true);

  // 2. Local busy state blocks clear_legacy_cache.
  busy = true;
  await assert.rejects(() => privacy.action({ action: "clear_legacy_cache", revision: rev, confirm_legacy: true }), { code: "ccdx_privacy_busy" });
  busy = false;

  // 3. Foreign active lease blocks clear_legacy_cache.
  const foreignLease = await acquireSharedPrivacyLease(paths, { pid: process.pid, workerPid: process.pid });
  try {
    await assert.rejects(() => privacy.action({ action: "clear_legacy_cache", revision: rev, confirm_legacy: true }), { code: "ccdx_privacy_shared_cache_busy" });
    assert.equal(fs.existsSync(legacyCoremlFile), true);
    assert.equal(fs.existsSync(legacyE5rtFile), true);
  } finally {
    foreignLease.release();
  }

  // 4. Confirmed clear_legacy_cache removes ONLY legacy compiled caches without stopping/reloading privacy-v2.
  const after = await privacy.action({ action: "clear_legacy_cache", revision: rev, confirm_legacy: true });
  assert.equal(stopCalls, 0, "clear_legacy_cache must not stop active privacy-v2 worker");
  assert.equal(loadCalls, 0, "clear_legacy_cache must not reload active privacy-v2 worker");
  assert.equal(fs.existsSync(paths.legacyCoremlCache), false);
  assert.equal(fs.existsSync(paths.legacyE5rtCache), false);
  assert.equal(fs.existsSync(legacyWeights), true, "legacy ONNX weights must stay untouched");
  assert.equal(fs.existsSync(legacyRunner), true, "legacy runner must stay untouched");
  assert.equal(fs.existsSync(siblingE5rtParentFile), true, "sibling files in Library/Caches/<name> must stay untouched");
  assert.equal(fs.existsSync(v2Weights), true, "privacy-v2 weights must stay untouched");
  assert.equal(fs.existsSync(v2CoremlFile), true, "privacy-v2 CoreML cache must stay untouched");
  assert.equal(fs.existsSync(v2E5rtFile), true, "privacy-v2 E5RT cache must stay untouched");
  assert.equal(after.cache.legacy_shared_bytes, 0);
  assert.equal(after.cache.legacy_install_present, true);
  assert.equal(after.cache.legacy_shared_preserved_reason, "legacy_unmanaged");
  assert.equal(after.last_cache_action.action, "clear_legacy_cache");
  assert.equal(after.last_cache_action.cleared_bytes, 4096 + 8192);
  assert.equal(after.last_cache_action.preserved_legacy_bytes, 0);
  assert.equal(after.last_cache_action.preserved_legacy_install, true);
  assert.equal(after.last_cache_action.reason, "legacy_unmanaged");

  // 5. Idempotent when legacy compiled caches are already gone.
  const second = await privacy.action({ action: "clear_legacy_cache", revision: after.revision, confirm_legacy: true });
  assert.equal(second.last_cache_action.cleared_bytes, 0);

  // 6. Orphan E5RT-only cleanup when privacy-v2 is not downloaded clears reason to null.
  const orphanHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-orphan-e5rt-"));
  const orphanEnv = {
    XDG_CONFIG_HOME: path.join(orphanHome, "cfg"),
    XDG_CACHE_HOME: path.join(orphanHome, "cache"),
    CFFIXED_USER_HOME: orphanHome,
  };
  t.after(() => fs.rmSync(orphanHome, { recursive: true, force: true }));
  const orphanPaths = privacyPaths({ home: orphanHome, env: orphanEnv, platform: "darwin", arch: "arm64" });
  writeFileSized(path.join(orphanPaths.legacyE5rtCache, "bundle.e5"), Buffer.alloc(6144, 9));
  const orphanPrivacy = createLocalPrivacy({
    home: orphanHome,
    env: orphanEnv,
    platform: "darwin",
    arch: "arm64",
    model: {
      snapshot: () => ({ state: "not_downloaded", pending_checks: 0 }),
      installed: async () => false,
      download: async () => {},
      load: async () => {},
      find: async texts => texts.map(() => []),
      stop: () => {},
      stopAndWait: async () => ({ drained: true }),
      remove: async () => {},
      close() {},
      busy: () => false,
    },
  });
  t.after(() => orphanPrivacy.close());
  assert.equal(orphanPrivacy.snapshot().cache.legacy_shared_bytes, 6144);
  const orphanCleared = await orphanPrivacy.action({ action: "clear_legacy_cache", revision: orphanPrivacy.snapshot().revision, confirm_legacy: true });
  assert.equal(orphanCleared.cache.legacy_shared_bytes, 0);
  assert.equal(orphanCleared.cache.legacy_install_present, false);
  assert.equal(orphanCleared.cache.legacy_shared_preserved_reason, null);
  assert.equal(orphanCleared.last_cache_action.cleared_bytes, 6144);
  assert.equal(orphanCleared.last_cache_action.reason, null);

  // 7. Symlinked legacy target or ancestor is never deleted or traversed.
  if (process.platform !== "win32") {
    const symHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-legacy-symlink-"));
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-external-"));
    const externalSentinel = path.join(externalDir, "sentinel.txt");
    writeFileSized(externalSentinel, Buffer.from("do-not-delete"));
    t.after(() => {
      fs.rmSync(symHome, { recursive: true, force: true });
      fs.rmSync(externalDir, { recursive: true, force: true });
    });
    const symEnv = { XDG_CONFIG_HOME: path.join(symHome, "cfg"), XDG_CACHE_HOME: path.join(symHome, "cache"), CFFIXED_USER_HOME: symHome };
    const symPaths = privacyPaths({ home: symHome, env: symEnv, platform: "darwin", arch: "arm64" });
    fs.mkdirSync(symPaths.legacyModel, { recursive: true });
    fs.symlinkSync(externalDir, symPaths.legacyCoremlCache);
    fs.mkdirSync(path.dirname(symPaths.legacyE5rtCache), { recursive: true });
    fs.symlinkSync(externalDir, symPaths.legacyE5rtCache);
    const symPrivacy = createLocalPrivacy({
      home: symHome,
      env: symEnv,
      platform: "darwin",
      arch: "arm64",
      model: {
        snapshot: () => ({ state: "not_downloaded", pending_checks: 0 }),
        installed: async () => false,
        download: async () => {},
        load: async () => {},
        find: async texts => texts.map(() => []),
        stop: () => {},
        stopAndWait: async () => ({ drained: true }),
        remove: async () => {},
        close() {},
        busy: () => false,
      },
    });
    t.after(() => symPrivacy.close());
    await symPrivacy.action({ action: "clear_legacy_cache", revision: symPrivacy.snapshot().revision, confirm_legacy: true });
    assert.equal(fs.existsSync(externalSentinel), true, "external symlink target must never be deleted");
    assert.equal(fs.lstatSync(symPaths.legacyCoremlCache).isSymbolicLink(), true, "symlinked legacyCoremlCache must not be removed");
    assert.equal(fs.lstatSync(symPaths.legacyE5rtCache).isSymbolicLink(), true, "symlinked legacyE5rtCache must not be removed");
  }
});

test("legacy cache protection rejects active privacy-v2 root nested inside or symlink-aliased to legacy cache", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-nested-xdg-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const basePaths = privacyPaths({
    home,
    env: { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: path.join(home, "cache"), CFFIXED_USER_HOME: home },
    platform: "darwin",
    arch: "arm64",
  });

  // Case 1: XDG_CACHE_HOME points directly inside legacyE5rtCache, nesting paths.root under legacyE5rtCache.
  const nestedPaths = privacyPaths({
    home,
    env: { XDG_CONFIG_HOME: path.join(home, "cfg"), XDG_CACHE_HOME: basePaths.legacyE5rtCache, CFFIXED_USER_HOME: home },
    platform: "darwin",
    arch: "arm64",
  });
  const activeWeight = path.join(nestedPaths.model, "model.onnx");
  writeFileSized(activeWeight, Buffer.alloc(2048, 5));
  assert.equal(hasLegacyCompiledPrivacyCache(nestedPaths), false);
  assert.equal(await clearLegacyCompiledPrivacyCaches(nestedPaths), false);
  assert.equal(fs.existsSync(activeWeight), true, "active privacy-v2 root nested inside legacyE5rtCache must never be deleted");

  // Case 2: Symlink ancestor aliases XDG_CACHE_HOME to legacyE5rtCache (lexically distinct, realpath overlapping).
  if (process.platform !== "win32") {
    const aliasHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-alias-xdg-"));
    t.after(() => fs.rmSync(aliasHome, { recursive: true, force: true }));
    const realLegacyE5rt = privacyPaths({
      home: aliasHome,
      env: { XDG_CONFIG_HOME: path.join(aliasHome, "cfg"), XDG_CACHE_HOME: path.join(aliasHome, "cache"), CFFIXED_USER_HOME: aliasHome },
      platform: "darwin",
      arch: "arm64",
    }).legacyE5rtCache;
    fs.mkdirSync(realLegacyE5rt, { recursive: true });
    const symlinkedXdg = path.join(aliasHome, "xdg-link");
    fs.symlinkSync(realLegacyE5rt, symlinkedXdg, "dir");
    const aliasedPaths = privacyPaths({
      home: aliasHome,
      env: { XDG_CONFIG_HOME: path.join(aliasHome, "cfg"), XDG_CACHE_HOME: symlinkedXdg, CFFIXED_USER_HOME: aliasHome },
      platform: "darwin",
      arch: "arm64",
    });
    const aliasedWeight = path.join(aliasedPaths.model, "model.onnx");
    writeFileSized(aliasedWeight, Buffer.alloc(2048, 6));
    assert.equal(hasLegacyCompiledPrivacyCache(aliasedPaths), false);
    assert.equal(await clearLegacyCompiledPrivacyCaches(aliasedPaths), false);
    assert.equal(fs.existsSync(aliasedWeight), true, "symlink-aliased active privacy-v2 root must never be deleted");
  }
});

test("clear_legacy_cache preserves unrelated privacy actionError on both failure and success", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-preserve-err-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    XDG_CONFIG_HOME: path.join(home, "cfg"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    CFFIXED_USER_HOME: home,
  };
  const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
  writeFileSized(path.join(paths.legacyE5rtCache, "bundle.e5"), Buffer.alloc(4096, 3));
  // Write a corrupted privacy-key so enable fails with ccdx_privacy_key_invalid and sets actionError.
  const keyFile = path.join(env.XDG_CONFIG_HOME, "codex-copilot-dx", "privacy-key");
  writeFileSized(keyFile, Buffer.from("short"));

  const privacy = createLocalPrivacy({
    home,
    env,
    platform: "darwin",
    arch: "arm64",
    model: {
      snapshot: () => ({ state: "ready", pending_checks: 0 }),
      installed: async () => true,
      download: async () => {},
      load: async () => {},
      find: async texts => texts.map(() => []),
      stop: () => {},
      stopAndWait: async () => ({ drained: true }),
      remove: async () => {},
      close() {},
      busy: () => false,
    },
  });
  t.after(() => privacy.close());

  await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
  await waitPendingDone(privacy);
  const initialError = privacy.snapshot().error;
  assert.equal(initialError, "ccdx_privacy_key_invalid", "enable failure must populate snapshot.error");

  // 1. Failed clear_legacy_cache (foreign active lease) must keep the unrelated enable error intact.
  const foreignLease = await acquireSharedPrivacyLease(paths, { pid: process.pid, workerPid: process.pid });
  try {
    await assert.rejects(
      () => privacy.action({ action: "clear_legacy_cache", revision: privacy.snapshot().revision, confirm_legacy: true }),
      { code: "ccdx_privacy_shared_cache_busy" },
    );
    assert.deepEqual(privacy.snapshot().error, initialError);
  } finally {
    foreignLease.release();
  }

  // 2. Successful clear_legacy_cache must also preserve the unrelated enable error.
  const cleared = await privacy.action({ action: "clear_legacy_cache", revision: privacy.snapshot().revision, confirm_legacy: true });
  assert.equal(cleared.cache.legacy_shared_bytes, 0);
  assert.deepEqual(cleared.error, initialError);
});
