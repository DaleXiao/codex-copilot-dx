import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { createPrivacyDetectionCacheStore, privacyDetectionCachePath } from "../src/privacy-detection-cache-store.mjs";
import { createPrivacyDetection, validatePrivacyFindings } from "../src/privacy-detection.mjs";
import { privacyPaths, PRIVACY_COMPONENT_RELEASE } from "../src/privacy-model.mjs";
import { readUserSettings, userSettingsPath } from "../src/user-settings.mjs";
import {
  createFakePrivacyModel,
  createFakePrivacyWorker,
  makePrivacyTempHome,
  seedVerifiedPrivacyComponent,
  sha256,
  spanFor,
  waitForCondition,
  writeFileSized,
} from "../test-support/privacy-harness.mjs";

test("default-off privacy_persist_cache writes zero disk cache files", async t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });

  const model = createFakePrivacyModel({
    componentRelease: "1.6.8",
    find: texts => texts.map(text => [spanFor(text, "secret-default-off")]),
  });
  const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 0 });
  const session = await privacy.prepareSession({ input: "Keep secret-default-off private" }, { protocol: "responses", client: "codex" });
  assert.equal(session.count, 1);
  session.release();
  assert.equal(privacy.snapshot().persist_cache, false);
  assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);
  privacy.close();
  assert.equal(fs.existsSync(cacheFile), false);
});

test("opt-in encrypted disk cache restores detections across restarts including non-ASCII UTF-16 spans without storing plaintext", async t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });
  const prompt = "用户机密项目代号 secret-alpha-42 提交完成 🚀";

  // Instance 1: detects and writes encrypted cache on close.
  const m1 = createFakePrivacyModel({
    componentRelease: "1.6.8",
    find: texts => texts.map(text => [spanFor(text, "secret-alpha-42")]),
  });
  const p1 = createLocalPrivacy({ home, env, model: m1, diskCacheSaveDebounceMs: 0 });
  const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
  assert.equal(m1.counts.finds, 1);
  assert.equal(s1.count, 1);
  assert.ok(!s1.body.input.includes("secret-alpha-42"));
  assert.equal(s1.restoreText(s1.body.input), prompt);
  s1.release();
  p1.close();

  assert.equal(fs.existsSync(cacheFile), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
  }
  const rawDisk = fs.readFileSync(cacheFile);
  assert.equal(rawDisk.includes(Buffer.from("secret-alpha-42")), false);
  assert.equal(rawDisk.includes(Buffer.from("用户机密")), false);
  assert.equal(rawDisk.includes(Buffer.from("common_secret")), false);

  // Instance 2: hydrates from encrypted disk cache and serves prompt with zero model.find calls.
  const m2 = createFakePrivacyModel({
    componentRelease: "1.6.8",
    find: () => { throw new Error("model.find should not run on disk cache hit"); },
  });
  const p2 = createLocalPrivacy({ home, env, model: m2, diskCacheSaveDebounceMs: 0 });
  t.after(() => p2.close());
  const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
  assert.equal(m2.counts.finds, 0);
  assert.equal(s2.count, 1);
  assert.equal(s2.body.input, s1.body.input);
  assert.equal(s2.restoreText(s2.body.input), prompt);
  s2.release();
  assert.equal(p2.snapshot().detection.disk_cache.hydrated, true);
  assert.equal(p2.snapshot().detection.disk_cache.disk_hits, 1);
});

test("tampered ciphertext, rotated key, model revision change, and component release change fail closed and wipe cache", async t => {
  const prompt = "Confidential token-xyz-999 payload";
  const cases = ["tamper", "rotate_key", "model_revision", "component_release"];

  for (const scenario of cases) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    const settingsFile = userSettingsPath({ home, env });
    writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });
    const keyFile = path.join(path.dirname(settingsFile), "privacy-key");

    const m1 = createFakePrivacyModel({
      componentRelease: "1.6.8",
      find: texts => texts.map(text => [spanFor(text, "token-xyz-999")]),
    });
    const p1 = createLocalPrivacy({ home, env, model: m1, modelRevision: "rev-a", diskCacheSaveDebounceMs: 0 });
    const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    s1.release();
    p1.close();
    assert.equal(fs.existsSync(cacheFile), true);

    if (scenario === "tamper") {
      const bytes = fs.readFileSync(cacheFile);
      bytes[bytes.length - 5] ^= 0xff;
      fs.writeFileSync(cacheFile, bytes);
    } else if (scenario === "rotate_key") {
      fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    }

    const m2 = createFakePrivacyModel({
      componentRelease: scenario === "component_release" ? "1.6.9" : "1.6.8",
      find: texts => texts.map(text => [spanFor(text, "token-xyz-999")]),
    });
    const p2 = createLocalPrivacy({
      home,
      env,
      model: m2,
      modelRevision: scenario === "model_revision" ? "rev-b" : "rev-a",
      diskCacheSaveDebounceMs: 5000, // Delay re-save so we can observe invalid_wiped status first.
    });
    t.after(() => p2.close());
    const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(m2.counts.finds, 1, `scenario ${scenario} must miss and re-run model.find`);
    assert.equal(p2.snapshot().detection.disk_cache.last_load_status, "invalid_wiped", scenario);
    assert.equal(p2.snapshot().detection.disk_cache.disk_hits, 0, scenario);
    assert.equal(s2.count, 1);
    s2.release();
  }
});

test("disable, remove, persist_cache opt-out, and env force-off immediately wipe the encrypted cache file", async t => {
  const prompt = "Internal secret-wipe-777 text";

  for (const mode of ["disable", "remove", "opt_out_action", "env_force_off"]) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const m1 = createFakePrivacyModel({
      componentRelease: "1.6.8",
      find: texts => texts.map(text => [spanFor(text, "secret-wipe-777")]),
    });
    const p1 = createLocalPrivacy({ home, env, model: m1, diskCacheSaveDebounceMs: 0 });
    const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    s1.release();
    assert.equal(fs.existsSync(cacheFile), true, `cache file should exist before ${mode}`);

    if (mode === "disable") {
      await p1.action({ action: "disable", revision: p1.snapshot().revision });
      assert.equal(fs.existsSync(cacheFile), false);
      p1.close();
    } else if (mode === "remove") {
      await p1.action({ action: "remove", revision: p1.snapshot().revision });
      assert.equal(fs.existsSync(cacheFile), false);
      p1.close();
    } else if (mode === "opt_out_action") {
      await p1.action({ action: "persist_cache", persist_cache: false, revision: p1.snapshot().revision });
      assert.equal(fs.existsSync(cacheFile), false);
      assert.equal(readUserSettings({ home, env, strict: true }).privacy_persist_cache, false);
      p1.close();
    } else {
      p1.close();
      assert.equal(fs.existsSync(cacheFile), true);
      const p2 = createLocalPrivacy({
        home,
        env: { ...env, CCDX_PRIVACY_PERSIST_CACHE: "0" },
        model: createFakePrivacyModel({ componentRelease: "1.6.8" }),
      });
      assert.equal(fs.existsSync(cacheFile), false);
      assert.equal(p2.snapshot().persist_cache, false);
      p2.close();
    }
  }
});

test("CCDX_PRIVACY_PERSIST_CACHE=1 activates opt-in persistence and privacy_persist_cache setting validates strictly", async t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  const settingsFile = userSettingsPath({ home, env });
  writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: "invalid" }));
  assert.throws(() => readUserSettings({ home, env, strict: true }), /privacy_persist_cache must be a boolean/);
  assert.equal(readUserSettings({ home, env, strict: false }).privacy_persist_cache, undefined);

  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true }));
  const envOn = { ...env, CCDX_PRIVACY_PERSIST_CACHE: "1" };
  const cacheFile = privacyDetectionCachePath({ home, env: envOn });
  const m1 = createFakePrivacyModel({
    componentRelease: "1.6.8",
    find: texts => texts.map(text => [spanFor(text, "env-secret-1")]),
  });
  const p1 = createLocalPrivacy({ home, env: envOn, model: m1, diskCacheSaveDebounceMs: 0 });
  const s1 = await p1.prepareSession({ input: "Use env-secret-1 here" }, { protocol: "responses", client: "codex" });
  s1.release();
  p1.close();
  assert.equal(fs.existsSync(cacheFile), true);
});

test("disk cache store rejects symlinks without modifying targets and enforces maxDiskCacheBytes cap", t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  const cacheFile = privacyDetectionCachePath({ home, env });
  const victim = path.join(home, "victim.txt");
  fs.writeFileSync(victim, "preserve-me");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  if (process.platform !== "win32") {
    fs.symlinkSync(victim, cacheFile);
    const keyBytes = randomBytes(32);
    const store = createPrivacyDetectionCacheStore({ home, env, diskCacheSaveDebounceMs: 0 });
    store.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.8" });
    assert.equal(store.snapshot().last_load_status, "invalid_wiped");
    assert.equal(fs.readFileSync(victim, "utf8"), "preserve-me");
    store.close();
  }

  // Bounded file size trims oldest entries while preserving newest valid entries.
  const keyBytes = randomBytes(32);
  const bounded = createPrivacyDetectionCacheStore({
    home,
    env,
    maxDiskCacheBytes: 2048,
    diskCacheSaveDebounceMs: 0,
  });
  bounded.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.8" });
  for (let i = 0; i < 60; i++) {
    bounded.record(`key-${i}`, [{ start: 0, end: 5, label: `label_${i}`, score: 0.9 }]);
  }
  bounded.close();
  assert.ok(fs.statSync(cacheFile).size <= 2048);

  const reopened = createPrivacyDetectionCacheStore({
    home,
    env,
    maxDiskCacheBytes: 2048,
    diskCacheSaveDebounceMs: 0,
  });
  reopened.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.8" });
  assert.equal(reopened.snapshot().last_load_status, "loaded");
  assert.ok(reopened.snapshot().entries > 0 && reopened.snapshot().entries < 60);
  const newest = reopened.lookup("key-59", "hello world", validatePrivacyFindings);
  assert.equal(newest?.length, 1);
  assert.equal(newest[0].label, "label_59");
  reopened.close();
});

async function waitForCount(list, expected) {
  for (let i = 0; i < 200 && list.length < expected; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(list.length >= expected, `expected at least ${expected} jobs, got ${list.length}`);
}

test("stale policy passed via wrap() or prepare() cannot reactivate or write disk cache after opt-out or disable", async t => {
  for (const mode of ["persist_off", "disable"]) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const model = createFakePrivacyModel({
      componentRelease: "1.6.8",
      find: texts => texts.map(text => {
        const match = /stale-secret-\d+/.exec(text);
        return match ? [spanFor(text, match[0])] : [];
      }),
    });
    const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 0 });
    t.after(() => privacy.close());

    // Seed encrypted disk cache while persistence is active.
    const seed = await privacy.prepareSession({ input: "seed stale-secret-1" }, { protocol: "responses", client: "codex" });
    seed.release();
    assert.equal(fs.existsSync(cacheFile), true);

    // Capture a wrapped handler whose closure pins the old { enabled: true, persist_cache: true } policy
    // (including the per-response policy cache in wrap()).
    const fakeRes = {
      on() {}, once() {}, off() {}, writeHead() {}, setHeader() {}, removeHeader() {}, write() { return true; }, end() {}, destroy() {},
    };
    let forwarded = null;
    const wrapped = privacy.wrap(async body => {
      forwarded = body;
      return { ok: true };
    }, { protocol: "responses", client: "codex", res: fakeRes });

    // Disable persistence or local masking BEFORE the wrapped call invokes prepare().
    if (mode === "persist_off") {
      await privacy.action({ action: "persist_cache", persist_cache: false, revision: privacy.snapshot().revision });
    } else {
      await privacy.action({ action: "disable", revision: privacy.snapshot().revision });
    }
    assert.equal(fs.existsSync(cacheFile), false, `${mode} must immediately wipe disk cache`);
    assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);

    // Now the stale-policy wrapped request runs prepare().
    await wrapped({ input: "follow-up stale-secret-2" });
    assert.ok(forwarded && !forwarded.input.includes("stale-secret-2"));
    assert.equal(privacy.snapshot().detection.disk_cache.enabled, false, `${mode} must keep disk cache inactive`);
    assert.equal(fs.existsSync(cacheFile), false, `${mode} stale wrap() must not recreate disk cache`);

    // A second wrap() on the same res reuses the pinned policy from WeakMap and must also never resurrect disk cache.
    const wrappedReuse = privacy.wrap(async body => body, { protocol: "responses", client: "codex", res: fakeRes });
    await wrappedReuse({ input: "reuse-res stale-secret-2b" });
    assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);
    assert.equal(fs.existsSync(cacheFile), false, `${mode} reused res policy must not recreate disk cache`);

    // Direct prepare() with an explicit stale policy must also refuse to reactivate disk cache.
    const direct = await privacy.prepare(
      { input: "direct stale-secret-3" },
      { protocol: "responses", client: "codex", policy: { enabled: true, personal: false, mode: "strict", persist_cache: true } },
    );
    assert.ok(!direct.input.includes("stale-secret-3"));
    assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);
    assert.equal(fs.existsSync(cacheFile), false, `${mode} explicit stale policy must not recreate disk cache`);
  }
});

test("in-flight detection completing after opt-out, disable, or off-then-on toggle cannot resurrect disk cache", async t => {
  for (const mode of ["persist_off", "disable", "persist_off_then_on", "disable_then_enable"]) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const deferred = [];
    const model = createFakePrivacyModel({
      componentRelease: "1.6.8",
      find: texts => new Promise(resolve => {
        deferred.push({
          texts,
          resolve: () => resolve(texts.map(text => {
            const match = /inflight-secret-\d+/.exec(text);
            return match ? [spanFor(text, match[0])] : [];
          })),
        });
      }),
    });
    const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 0 });
    t.after(() => privacy.close());

    // Start request R1 while persistence is active (epoch E1) and hold it inside model.find().
    const r1Promise = privacy.prepareSession({ input: "old turn inflight-secret-1" }, { protocol: "responses", client: "codex" });
    await waitForCount(deferred, 1);

    // Mutate policy while R1 is in-flight.
    if (mode === "persist_off") {
      await privacy.action({ action: "persist_cache", persist_cache: false, revision: privacy.snapshot().revision });
    } else if (mode === "disable") {
      await privacy.action({ action: "disable", revision: privacy.snapshot().revision });
    } else if (mode === "persist_off_then_on") {
      await privacy.action({ action: "persist_cache", persist_cache: false, revision: privacy.snapshot().revision });
      await privacy.action({ action: "persist_cache", persist_cache: true, revision: privacy.snapshot().revision });
    } else {
      await privacy.action({ action: "disable", revision: privacy.snapshot().revision });
      await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
      for (let i = 0; i < 100 && privacy.snapshot().action_pending; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(privacy.snapshot().enabled, true);
      assert.equal(privacy.snapshot().detection.disk_cache.enabled, true);
    }

    // Complete the pre-transition in-flight detection R1.
    deferred[0].resolve();
    const r1 = await r1Promise;
    assert.equal(r1.count, 1);
    r1.release();

    // R1 started before the wipe/epoch bump, so it must NEVER be written to disk.
    assert.equal(fs.existsSync(cacheFile), false, `${mode}: stale in-flight completion must not write cache file`);
    assert.equal(privacy.snapshot().detection.disk_cache.entries, 0, `${mode}: stale in-flight completion must not populate disk cache`);

    // For re-enabled modes, a fresh request R2 started in the new epoch MUST persist cleanly.
    if (mode === "persist_off_then_on" || mode === "disable_then_enable") {
      const r2Promise = privacy.prepareSession({ input: "new turn inflight-secret-2" }, { protocol: "responses", client: "codex" });
      await waitForCount(deferred, 2);
      deferred[1].resolve();
      const r2 = await r2Promise;
      assert.equal(r2.count, 1);
      r2.release();
      assert.equal(fs.existsSync(cacheFile), true, `${mode}: fresh epoch request must persist to disk`);
      assert.equal(privacy.snapshot().detection.disk_cache.entries, 1);
    }
  }
});

test("in-flight detection and split-large-text assembly cannot repopulate caches after clearCache() or epoch change", async t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  const cacheFile = privacyDetectionCachePath({ home, env });
  const keyBytes = randomBytes(32);
  const store = createPrivacyDetectionCacheStore({ home, env, diskCacheSaveDebounceMs: 0 });
  t.after(() => store.close());
  store.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.16" });

  const deferred = [];
  const model = createFakePrivacyModel({
    find: texts => new Promise(resolve => deferred.push({ texts, resolve })),
  });
  const detection = createPrivacyDetection(model, { persistentCache: store });
  t.after(() => detection.close());

  // 1) Normal in-flight text vs clearCache().
  const pending1 = detection.find(["secret text alpha"]);
  await waitForCount(deferred, 1);
  detection.clearCache();
  deferred[0].resolve([[{ start: 0, end: 6, label: "common_secret", score: 0.95 }]]);
  const found1 = await pending1;
  assert.equal(found1[0].length, 1);
  assert.equal(detection.snapshot().cache_entries, 0, "in-flight completion must not repopulate cleared memory cache");
  assert.equal(store.snapshot().entries, 0, "in-flight completion must not repopulate cleared disk cache");
  assert.equal(fs.existsSync(cacheFile), false);

  // 2) Split large-text (>64 KiB) assembly vs deactivate + reactivate mid-flight.
  const largeText = ("line with secret-piece token\n").repeat(2800);
  let largeDone = false;
  const pendingLarge = detection.find([largeText], { splitLargeTexts: true }).finally(() => { largeDone = true; });
  await waitForCount(deferred, 2);
  store.deactivateAndWipe();
  store.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.16" });
  for (let ticks = 0; ticks < 200 && !largeDone; ticks++) {
    while (deferred.length > 1) {
      const job = deferred.splice(1, 1)[0];
      job.resolve(job.texts.map(() => []));
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(largeDone, true, "split-large-text request must finish");
  await pendingLarge;
  assert.equal(store.snapshot().entries, 0, "stale split-large-text pieces and joined assembly must not persist in new epoch");
  assert.equal(fs.existsSync(cacheFile), false);
});

test("external settings edits disabling persistence block pending debounced flush and close()", async t => {
  for (const scenario of ["persist_false", "privacy_disabled", "corrupt_json"]) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    const settingsFile = userSettingsPath({ home, env });
    writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const model = createFakePrivacyModel({
      componentRelease: "1.6.8",
      find: texts => texts.map(text => [spanFor(text, "debounced-secret-1")]),
    });
    const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 60_000 });

    const s1 = await privacy.prepareSession({ input: "Keep debounced-secret-1 safe" }, { protocol: "responses", client: "codex" });
    s1.release();
    // Save is debounced, so not on disk yet.
    assert.equal(fs.existsSync(cacheFile), false);
    assert.equal(privacy.snapshot().detection.disk_cache.entries, 1);

    // Externally edit settings.json to forbid persistence before close() tries to flush.
    if (scenario === "persist_false") {
      fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: false }) + "\n");
    } else if (scenario === "privacy_disabled") {
      fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: false, privacy_persist_cache: true }) + "\n");
    } else {
      fs.writeFileSync(settingsFile, "{ invalid json");
    }

    privacy.close();
    assert.equal(fs.existsSync(cacheFile), false, `${scenario}: close() must not flush dirty cache after external opt-out`);
  }

  // Also verify debounced timer firing after external edit wipes existing cache file instead of rewriting it.
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  const settingsFile = userSettingsPath({ home, env });
  writeFileSized(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });

  const model = createFakePrivacyModel({
    componentRelease: "1.6.8",
    find: texts => texts.map(text => {
      const match = /timer-secret-\d+/.exec(text);
      return match ? [spanFor(text, match[0])] : [];
    }),
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 200 });
  t.after(() => privacy.close());

  const s1 = await privacy.prepareSession({ input: "first timer-secret-1" }, { protocol: "responses", client: "codex" });
  s1.release();
  t.mock.timers.tick(250);
  assert.equal(fs.existsSync(cacheFile), true, "initial debounced save should succeed while allowed");

  const s2 = await privacy.prepareSession({ input: "second timer-secret-2" }, { protocol: "responses", client: "codex" });
  s2.release();
  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: false }) + "\n");
  t.mock.timers.tick(250);
  assert.equal(fs.existsSync(cacheFile), false, "debounced flush after external opt-out must wipe instead of writing");
  assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);
});

test("startup fallback and unready model never stamp cache under target_component_release; restart into target re-detects", async t => {
  const prompt = "Customer credential fallback-secret-99 must be masked";

  // 1) Real createPrivacyModel startup fallback: target is PRIVACY_COMPONENT_RELEASE (1.6.16),
  //    but only fallback 1.6.8 is installed and misses the secret (returns []).
  {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));

    const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
    const weights = Buffer.from("synthetic model weights");
    const { modelFiles } = seedVerifiedPrivacyComponent(paths, { weights, release: "1.6.8" });
    const spawn1Calls = [];
    const p1 = createLocalPrivacy({
      home,
      env,
      platform: "darwin",
      arch: "arm64",
      modelFiles,
      fetchImpl: async () => { throw new Error("offline"); },
      spawnImpl: runnerFile => {
        const release = path.basename(path.dirname(runnerFile));
        return createFakePrivacyWorker({
          onMessage: msg => {
            if (!msg.texts) return undefined;
            spawn1Calls.push({ release, texts: msg.texts });
            return { id: msg.id, found: msg.texts.map(text => release === PRIVACY_COMPONENT_RELEASE ? [spanFor(text, "fallback-secret-99")] : []) };
          },
        });
      },
      diskCacheSaveDebounceMs: 0,
    });
    // Call prepareSession immediately during cold start (before warm() becomes ready).
    const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(s1.count, 0);
    s1.release();
    assert.equal(p1.snapshot().component_release, "1.6.8");
    assert.equal(p1.snapshot().target_component_release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(p1.snapshot().detection.disk_cache.component_release, "1.6.8");
    assert.equal(spawn1Calls.length, 1);
    assert.equal(spawn1Calls[0].release, "1.6.8");
    p1.close();

    // Restart with actual target release (1.6.16) installed: must NOT hit poisoned cache from 1.6.8.
    seedVerifiedPrivacyComponent(paths, { weights, release: PRIVACY_COMPONENT_RELEASE, writeWeights: false });
    const spawn2Calls = [];
    const p2 = createLocalPrivacy({
      home,
      env,
      platform: "darwin",
      arch: "arm64",
      modelFiles,
      fetchImpl: async () => { throw new Error("offline"); },
      spawnImpl: runnerFile => {
        const release = path.basename(path.dirname(runnerFile));
        return createFakePrivacyWorker({
          onMessage: msg => {
            if (!msg.texts) return undefined;
            spawn2Calls.push({ release, texts: msg.texts });
            return { id: msg.id, found: msg.texts.map(text => release === PRIVACY_COMPONENT_RELEASE ? [spanFor(text, "fallback-secret-99")] : []) };
          },
        });
      },
      diskCacheSaveDebounceMs: 0,
    });
    t.after(() => p2.close());
    await waitForCondition(() => p2.snapshot().state === "ready", "p2 target ready", { timeoutMs: 2000, intervalMs: 5 });
    assert.equal(p2.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
    const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(spawn2Calls.length, 1, "target release must re-detect instead of reusing fallback 1.6.8 cache");
    assert.equal(spawn2Calls[0].release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(s2.count, 1);
    assert.ok(!s2.body.input.includes("fallback-secret-99"));
    assert.equal(s2.restoreText(s2.body.input), prompt);
    s2.release();
    p2.close();

    // Restart again with the SAME target release (1.6.16): must reuse disk cache with 0 model calls.
    const spawn3Calls = [];
    const p3 = createLocalPrivacy({
      home,
      env,
      platform: "darwin",
      arch: "arm64",
      modelFiles,
      fetchImpl: async () => { throw new Error("offline"); },
      spawnImpl: runnerFile => {
        const release = path.basename(path.dirname(runnerFile));
        return createFakePrivacyWorker({
          onMessage: msg => {
            if (!msg.texts) return undefined;
            spawn3Calls.push({ release, texts: msg.texts });
            throw new Error("same-version restart should hit encrypted disk cache");
          },
        });
      },
      diskCacheSaveDebounceMs: 0,
    });
    t.after(() => p3.close());
    await waitForCondition(() => p3.snapshot().state === "ready", "p3 same-version ready", { timeoutMs: 2000, intervalMs: 5 });
    const s3 = await p3.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(spawn3Calls.length, 0);
    assert.equal(s3.count, 1);
    assert.equal(s3.restoreText(s3.body.input), prompt);
    assert.equal(p3.snapshot().detection.disk_cache.hydrated, true);
    assert.equal(p3.snapshot().detection.disk_cache.disk_hits, 1);
    s3.release();
  }

  // 2) Unready mock model (component_release: null, target_component_release: 1.6.16) skips disk write completely.
  {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const unreadyFallbackModel = createFakePrivacyModel({
      state: "installed",
      componentRelease: null,
      targetComponentRelease: PRIVACY_COMPONENT_RELEASE,
      load: async () => {},
    });
    const p1 = createLocalPrivacy({ home, env, model: unreadyFallbackModel, diskCacheSaveDebounceMs: 0 });
    const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(unreadyFallbackModel.counts.finds, 1);
    assert.equal(s1.count, 0);
    s1.release();
    assert.equal(p1.snapshot().detection.disk_cache.enabled, false);
    p1.close();
    assert.equal(fs.existsSync(cacheFile), false, "unready/unattributed execution must not write disk cache");

    const m2 = createFakePrivacyModel({
      componentRelease: PRIVACY_COMPONENT_RELEASE,
      find: texts => texts.map(text => [spanFor(text, "fallback-secret-99")]),
    });
    const p2 = createLocalPrivacy({ home, env, model: m2, diskCacheSaveDebounceMs: 0 });
    t.after(() => p2.close());
    const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(m2.counts.finds, 1);
    assert.equal(s2.count, 1);
    s2.release();
  }
});

test("in-process component switch (1.6.8 -> target) invalidates caches and prevents in-flight cross-version pollution", async t => {
  const prompt = "Switch secret-upgrade-77 payload";

  // 1) Real createPrivacyModel staged in-process upgrade: 1.6.8 caches [], background download stages 1.6.16,
  //    next request adopts 1.6.16 at idle boundary and re-detects the previously empty-cached text.
  {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));

    const paths = privacyPaths({ home, env, platform: "darwin", arch: "arm64" });
    const { modelFiles } = seedVerifiedPrivacyComponent(paths, { weights: Buffer.from("synthetic model weights"), release: "1.6.8" });
    const upgradedRunner = Buffer.from(`synthetic runner ${PRIVACY_COMPONENT_RELEASE}`);
    let releaseDownload;
    const downloadGate = new Promise(resolve => { releaseDownload = resolve; });
    const spawnCalls = [];
    const privacy = createLocalPrivacy({
      home,
      env,
      platform: "darwin",
      arch: "arm64",
      modelFiles,
      fetchImpl: async url => {
        await downloadGate;
        if (url.endsWith("SHA256SUMS")) return new Response(`${sha256(upgradedRunner)}  ${paths.name}\n`);
        return new Response(upgradedRunner);
      },
      spawnImpl: runnerFile => {
        const release = path.basename(path.dirname(runnerFile));
        return createFakePrivacyWorker({
          onMessage: msg => {
            if (!msg.texts) return undefined;
            spawnCalls.push({ release, texts: msg.texts });
            return { id: msg.id, found: msg.texts.map(text => release === PRIVACY_COMPONENT_RELEASE ? [spanFor(text, "secret-upgrade-77")] : []) };
          },
        });
      },
      diskCacheSaveDebounceMs: 0,
    });
    t.after(() => privacy.close());

    await waitForCondition(() => privacy.snapshot().state === "ready" && privacy.snapshot().component_release === "1.6.8", "1.6.8 ready", { timeoutMs: 2000, intervalMs: 5 });
    const s1 = await privacy.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(s1.count, 0);
    s1.release();
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].release, "1.6.8");

    // Release background download so 1.6.16 becomes staged in-process.
    releaseDownload();
    await waitForCondition(() => privacy.snapshot().component_update === "staged", "1.6.16 staged", { timeoutMs: 2000, intervalMs: 5 });

    // Same prompt must NOT be served from 1.6.8's in-memory or disk cache; idle boundary adopts 1.6.16 and re-detects.
    const s2 = await privacy.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(privacy.snapshot().component_release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[1].release, PRIVACY_COMPONENT_RELEASE);
    assert.equal(s2.count, 1);
    assert.ok(!s2.body.input.includes("secret-upgrade-77"));
    assert.equal(s2.restoreText(s2.body.input), prompt);
    s2.release();
  }

  // 2) In-flight detection spanning a component switch (1.6.8 -> 1.6.16) cannot pollute post-switch memory or disk cache.
  {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const deferred = [];
    const model = createFakePrivacyModel({
      state: "ready",
      componentRelease: "1.6.8",
      targetComponentRelease: PRIVACY_COMPONENT_RELEASE,
      pendingChecks: () => deferred.length,
      find: texts => new Promise(resolve => deferred.push({ texts, resolve })),
    });
    const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 0 });
    t.after(() => privacy.close());

    // Start R1 while model reports 1.6.8.
    const r1Promise = privacy.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    await waitForCount(deferred, 1);

    // Model switches to 1.6.16 mid-flight before R1 resolves with empty [].
    model.setComponentRelease(PRIVACY_COMPONENT_RELEASE);
    deferred[0].resolve([[]]);
    const r1 = await r1Promise;
    assert.equal(r1.count, 0);
    r1.release();

    // Unconfirmed/cross-switch R1 must NOT pollute 1.6.16's memory or disk cache.
    assert.equal(privacy.snapshot().detection.cache_entries, 0);
    assert.equal(privacy.snapshot().detection.disk_cache.entries, 0);
    assert.equal(fs.existsSync(cacheFile), false);

    // Next request on 1.6.16 must re-detect and mask the secret.
    const r2Promise = privacy.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    await waitForCount(deferred, 2);
    deferred[1].resolve([[spanFor(prompt, "secret-upgrade-77")]]);
    const r2 = await r2Promise;
    assert.equal(r2.count, 1);
    assert.ok(!r2.body.input.includes("secret-upgrade-77"));
    r2.release();
    assert.equal(privacy.snapshot().detection.disk_cache.entries, 1);
    assert.equal(fs.existsSync(cacheFile), true);
  }
});

test("disabling persistence during a cold-start (unready -> ready) in-flight detection never writes to disk", async t => {
  for (const mode of ["persist_off", "persist_off_then_on", "disable"]) {
    const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
    writeFileSized(userSettingsPath({ home, env }), JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const deferred = [];
    const model = createFakePrivacyModel({
      state: "installed",
      componentRelease: null,
      targetComponentRelease: PRIVACY_COMPONENT_RELEASE,
      pendingChecks: () => deferred.length,
      load: async () => {},
      find: (texts, opts) => new Promise(resolve => deferred.push({ texts, opts, resolve })),
      onStop: () => model.setComponentRelease(null),
      onRemove: () => model.setComponentRelease(null),
    });
    const privacy = createLocalPrivacy({ home, env, model, diskCacheSaveDebounceMs: 0 });
    t.after(() => privacy.close());

    // Start R1 while model is NOT ready (diskCache suspended, entry.diskEpoch === -1).
    const r1Promise = privacy.prepareSession({ input: "Cold start secret-cold-88" }, { protocol: "responses", client: "codex" });
    await waitForCount(deferred, 1);

    // Disable persistence (or toggle off->on) while R1 is in-flight.
    if (mode === "persist_off") {
      await privacy.action({ action: "persist_cache", persist_cache: false, revision: privacy.snapshot().revision });
    } else if (mode === "persist_off_then_on") {
      await privacy.action({ action: "persist_cache", persist_cache: false, revision: privacy.snapshot().revision });
      await privacy.action({ action: "persist_cache", persist_cache: true, revision: privacy.snapshot().revision });
    } else {
      await privacy.action({ action: "disable", revision: privacy.snapshot().revision });
    }

    // Now the cold-start worker finishes booting to ready/1.6.16 and resolves R1.
    model.setState("ready");
    model.setComponentRelease(PRIVACY_COMPONENT_RELEASE);
    deferred[0].opts?.onSubmitted?.({ componentRelease: PRIVACY_COMPONENT_RELEASE });
    deferred[0].resolve([[spanFor("Cold start secret-cold-88", "secret-cold-88")]]);
    const r1 = await r1Promise;
    assert.equal(r1.count, 1);
    r1.release();

    assert.equal(fs.existsSync(cacheFile), false, `${mode}: cold-start pre-transition detection must never persist to disk`);
    assert.equal(privacy.snapshot().detection.disk_cache.entries, 0, `${mode}: disk cache entries must remain 0`);
  }
});

test("maxCacheEntries limit evicts oldest entries cleanly across restart", t => {
  const { home, env } = makePrivacyTempHome(t, "ccdx-privacy-disk-cache-");
  const keyBytes = randomBytes(32);
  const store = createPrivacyDetectionCacheStore({
    home,
    env,
    maxCacheEntries: 3,
    diskCacheSaveDebounceMs: 0,
  });
  store.activate({ keyBytes, modelRevision: "r1", componentRelease: PRIVACY_COMPONENT_RELEASE });
  for (let i = 0; i < 5; i++) {
    store.record(`entry-${i}`, [{ start: 0, end: 5, label: `label_${i}`, score: 0.9 }], { componentRelease: PRIVACY_COMPONENT_RELEASE });
  }
  assert.equal(store.snapshot().entries, 3);
  store.close();

  const reopened = createPrivacyDetectionCacheStore({
    home,
    env,
    maxCacheEntries: 3,
    diskCacheSaveDebounceMs: 0,
  });
  t.after(() => reopened.close());
  reopened.activate({ keyBytes, modelRevision: "r1", componentRelease: PRIVACY_COMPONENT_RELEASE });
  assert.equal(reopened.snapshot().last_load_status, "loaded");
  assert.equal(reopened.snapshot().entries, 3);
  assert.equal(reopened.lookup("entry-0", "hello world", validatePrivacyFindings), undefined, "oldest entry-0 must be evicted");
  assert.equal(reopened.lookup("entry-1", "hello world", validatePrivacyFindings), undefined, "oldest entry-1 must be evicted");
  for (const idx of [2, 3, 4]) {
    const hit = reopened.lookup(`entry-${idx}`, "hello world", validatePrivacyFindings);
    assert.equal(hit?.length, 1);
    assert.equal(hit[0].label, `label_${idx}`);
  }
});
