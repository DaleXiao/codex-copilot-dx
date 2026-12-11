import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { createPrivacyDetectionCacheStore, privacyDetectionCachePath } from "../src/privacy-detection-cache-store.mjs";
import { validatePrivacyFindings } from "../src/privacy-detection.mjs";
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
