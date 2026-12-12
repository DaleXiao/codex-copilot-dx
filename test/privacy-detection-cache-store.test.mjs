import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { createPrivacyDetectionCacheStore, privacyDetectionCachePath } from "../src/privacy-detection-cache-store.mjs";
import { createPrivacyDetection, validatePrivacyFindings } from "../src/privacy-detection.mjs";
import { readUserSettings, userSettingsPath } from "../src/user-settings.mjs";

function makeTempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-privacy-disk-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache") };
  return { home, env };
}

function makeModel(findImpl, { componentRelease = "1.6.8" } = {}) {
  let state = "ready";
  let calls = 0;
  const model = {
    snapshot: () => ({ state, component_release: componentRelease, target_component_release: componentRelease, pending_checks: 0 }),
    installed: async () => state !== "not_downloaded",
    download: async () => { state = "installed"; },
    load: async () => { state = "ready"; },
    find: async (texts, options) => {
      calls++;
      return findImpl ? findImpl(texts, options) : texts.map(() => []);
    },
    stop: () => { state = "installed"; },
    remove: async () => { state = "not_downloaded"; },
    close() {},
    busy: () => false,
  };
  return { model, calls: () => calls };
}

function spanFor(text, needle, label = "common_secret", score = 0.96) {
  const charIndex = text.indexOf(needle);
  assert.ok(charIndex >= 0);
  const start = Buffer.byteLength(text.slice(0, charIndex), "utf8");
  const end = start + Buffer.byteLength(needle, "utf8");
  return { start, end, label, score };
}

test("default-off privacy_persist_cache writes zero disk cache files", async t => {
  const { home, env } = makeTempHome(t);
  const settingsFile = userSettingsPath({ home, env });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });

  const m = makeModel(texts => texts.map(text => [spanFor(text, "secret-default-off")]));
  const privacy = createLocalPrivacy({ home, env, model: m.model, diskCacheSaveDebounceMs: 0 });
  const session = await privacy.prepareSession({ input: "Keep secret-default-off private" }, { protocol: "responses", client: "codex" });
  assert.equal(session.count, 1);
  session.release();
  assert.equal(privacy.snapshot().persist_cache, false);
  assert.equal(privacy.snapshot().detection.disk_cache.enabled, false);
  privacy.close();
  assert.equal(fs.existsSync(cacheFile), false);
});

test("opt-in encrypted disk cache restores detections across restarts including non-ASCII UTF-16 spans without storing plaintext", async t => {
  const { home, env } = makeTempHome(t);
  const settingsFile = userSettingsPath({ home, env });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });
  const prompt = "用户机密项目代号 secret-alpha-42 提交完成 🚀";

  // Instance 1: detects and writes encrypted cache on close.
  const m1 = makeModel(texts => texts.map(text => [spanFor(text, "secret-alpha-42")]));
  const p1 = createLocalPrivacy({ home, env, model: m1.model, diskCacheSaveDebounceMs: 0 });
  const s1 = await p1.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
  assert.equal(m1.calls(), 1);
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
  const m2 = makeModel(() => { throw new Error("model.find should not run on disk cache hit"); });
  const p2 = createLocalPrivacy({ home, env, model: m2.model, diskCacheSaveDebounceMs: 0 });
  t.after(() => p2.close());
  const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
  assert.equal(m2.calls(), 0);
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
    const { home, env } = makeTempHome(t);
    const settingsFile = userSettingsPath({ home, env });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });
    const keyFile = path.join(path.dirname(settingsFile), "privacy-key");

    const m1 = makeModel(texts => texts.map(text => [spanFor(text, "token-xyz-999")]), { componentRelease: "1.6.8" });
    const p1 = createLocalPrivacy({ home, env, model: m1.model, modelRevision: "rev-a", diskCacheSaveDebounceMs: 0 });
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

    const m2 = makeModel(
      texts => texts.map(text => [spanFor(text, "token-xyz-999")]),
      { componentRelease: scenario === "component_release" ? "1.6.9" : "1.6.8" },
    );
    const p2 = createLocalPrivacy({
      home,
      env,
      model: m2.model,
      modelRevision: scenario === "model_revision" ? "rev-b" : "rev-a",
      diskCacheSaveDebounceMs: 5000, // Delay re-save so we can observe invalid_wiped status first.
    });
    t.after(() => p2.close());
    const s2 = await p2.prepareSession({ input: prompt }, { protocol: "responses", client: "codex" });
    assert.equal(m2.calls(), 1, `scenario ${scenario} must miss and re-run model.find`);
    assert.equal(p2.snapshot().detection.disk_cache.last_load_status, "invalid_wiped", scenario);
    assert.equal(p2.snapshot().detection.disk_cache.disk_hits, 0, scenario);
    assert.equal(s2.count, 1);
    s2.release();
  }
});

test("disable, remove, persist_cache opt-out, and env force-off immediately wipe the encrypted cache file", async t => {
  const prompt = "Internal secret-wipe-777 text";

  for (const mode of ["disable", "remove", "opt_out_action", "env_force_off"]) {
    const { home, env } = makeTempHome(t);
    const settingsFile = userSettingsPath({ home, env });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const m1 = makeModel(texts => texts.map(text => [spanFor(text, "secret-wipe-777")]));
    const p1 = createLocalPrivacy({ home, env, model: m1.model, diskCacheSaveDebounceMs: 0 });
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
      const m2 = makeModel();
      const p2 = createLocalPrivacy({ home, env: { ...env, CCDX_PRIVACY_PERSIST_CACHE: "0" }, model: m2.model });
      assert.equal(fs.existsSync(cacheFile), false);
      assert.equal(p2.snapshot().persist_cache, false);
      p2.close();
    }
  }
});

test("CCDX_PRIVACY_PERSIST_CACHE=1 activates opt-in persistence and privacy_persist_cache setting validates strictly", async t => {
  const { home, env } = makeTempHome(t);
  const settingsFile = userSettingsPath({ home, env });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: "invalid" }));
  assert.throws(() => readUserSettings({ home, env, strict: true }), /privacy_persist_cache must be a boolean/);
  assert.equal(readUserSettings({ home, env, strict: false }).privacy_persist_cache, undefined);

  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true }));
  const envOn = { ...env, CCDX_PRIVACY_PERSIST_CACHE: "1" };
  const cacheFile = privacyDetectionCachePath({ home, env: envOn });
  const m1 = makeModel(texts => texts.map(text => [spanFor(text, "env-secret-1")]));
  const p1 = createLocalPrivacy({ home, env: envOn, model: m1.model, diskCacheSaveDebounceMs: 0 });
  const s1 = await p1.prepareSession({ input: "Use env-secret-1 here" }, { protocol: "responses", client: "codex" });
  s1.release();
  p1.close();
  assert.equal(fs.existsSync(cacheFile), true);
});

test("disk cache store rejects symlinks without modifying targets and enforces maxDiskCacheBytes cap", t => {
  const { home, env } = makeTempHome(t);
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
    const { home, env } = makeTempHome(t);
    const settingsFile = userSettingsPath({ home, env });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const m = makeModel(texts => texts.map(text => {
      const match = /stale-secret-\d+/.exec(text);
      return match ? [spanFor(text, match[0])] : [];
    }));
    const privacy = createLocalPrivacy({ home, env, model: m.model, diskCacheSaveDebounceMs: 0 });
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
    const { home, env } = makeTempHome(t);
    const settingsFile = userSettingsPath({ home, env });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const deferred = [];
    const m = makeModel(texts => new Promise(resolve => {
      deferred.push({
        texts,
        resolve: () => resolve(texts.map(text => {
          const match = /inflight-secret-\d+/.exec(text);
          return match ? [spanFor(text, match[0])] : [];
        })),
      });
    }));
    const privacy = createLocalPrivacy({ home, env, model: m.model, diskCacheSaveDebounceMs: 0 });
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
  const { home, env } = makeTempHome(t);
  const cacheFile = privacyDetectionCachePath({ home, env });
  const keyBytes = randomBytes(32);
  const store = createPrivacyDetectionCacheStore({ home, env, diskCacheSaveDebounceMs: 0 });
  t.after(() => store.close());
  store.activate({ keyBytes, modelRevision: "r1", componentRelease: "1.6.16" });

  const deferred = [];
  const model = {
    find: texts => new Promise(resolve => deferred.push({ texts, resolve })),
  };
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
    const { home, env } = makeTempHome(t);
    const settingsFile = userSettingsPath({ home, env });
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
    const cacheFile = privacyDetectionCachePath({ home, env });

    const m = makeModel(texts => texts.map(text => [spanFor(text, "debounced-secret-1")]));
    const privacy = createLocalPrivacy({ home, env, model: m.model, diskCacheSaveDebounceMs: 60_000 });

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
  const { home, env } = makeTempHome(t);
  const settingsFile = userSettingsPath({ home, env });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ privacy_enabled: true, privacy_persist_cache: true }));
  const cacheFile = privacyDetectionCachePath({ home, env });

  const m = makeModel(texts => texts.map(text => {
    const match = /timer-secret-\d+/.exec(text);
    return match ? [spanFor(text, match[0])] : [];
  }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const privacy = createLocalPrivacy({ home, env, model: m.model, diskCacheSaveDebounceMs: 200 });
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
