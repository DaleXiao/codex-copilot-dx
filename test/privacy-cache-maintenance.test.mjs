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
import { withExclusivePrivacyDirectories } from "../src/privacy-cache-maintenance.mjs";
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

test("privacyPaths exposes darwin CoreML/E5RT cache directories with CFFIXED_USER_HOME isolation and null elsewhere", () => {
  const darwinDefault = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "darwin", arch: "arm64" });
  assert.equal(darwinDefault.coremlCache, path.join(darwinDefault.model, "coreml"));
  assert.equal(
    darwinDefault.e5rtCache,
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
    path.join("/tmp/cf-home", "Library", "Caches", darwinCffixed.name, "com.apple.e5rt.e5bundlecache"),
  );

  const win = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "win32", arch: "x64" });
  assert.equal(win.coremlCache, null);
  assert.equal(win.e5rtCache, null);

  const linux = privacyPaths({ home: "/tmp/u-home", env: {}, platform: "linux", arch: "x64" });
  assert.equal(linux.coremlCache, null);
  assert.equal(linux.e5rtCache, null);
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

test("cross-process lease reclaims crashed-process leases and protects shared E5RT cache across different XDG_CACHE_HOME", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-xproc-crash-"));
  const envA = { XDG_CONFIG_HOME: path.join(home, "cfg-a"), XDG_CACHE_HOME: path.join(home, "cache-a"), CFFIXED_USER_HOME: home };
  const envB = { XDG_CONFIG_HOME: path.join(home, "cfg-b"), XDG_CACHE_HOME: path.join(home, "cache-b"), CFFIXED_USER_HOME: home };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const setupA = setupVerifiedRealModelFixtures(home, envA);
  const pathsB = privacyPaths({ home, env: envB, platform: "darwin", arch: "arm64" });
  assert.equal(setupA.paths.e5rtCache, pathsB.e5rtCache, "different XDG_CACHE_HOME still shares darwin E5RT cache");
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

  // While Process A is alive (even under a different XDG_CACHE_HOME), Process B must refuse to delete shared E5RT cache.
  await assert.rejects(
    privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision }),
    { code: "ccdx_privacy_shared_cache_busy" },
  );
  assert.equal(fs.existsSync(e5rtFile), true);

  // Crash Process A via SIGKILL (leaving lease file behind on disk).
  const exited = new Promise(resolve => procA.once("exit", resolve));
  procA.kill("SIGKILL");
  await exited;

  // Process B reclaims the dead-PID lease automatically and clears shared E5RT cache cleanly.
  const cleared = await privacyB.action({ action: "clear_cache", revision: privacyB.snapshot().revision });
  assert.equal(cleared.cache.e5rt_bytes, 0);
  assert.equal(fs.existsSync(pathsB.e5rtCache), false);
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
