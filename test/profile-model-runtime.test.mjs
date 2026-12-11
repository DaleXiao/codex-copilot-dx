import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadModelCache,
  MODEL_CACHE_SOFT_TTL_MS,
  saveModelCache,
} from "../src/model-cache.mjs";
import { createProfileModelRuntime } from "../src/profile-model-runtime.mjs";

const CREDENTIAL_FINGERPRINT = "enterprise-fingerprint";

function modelResult(models) {
  return { status: 200, body: JSON.stringify(models) };
}

function catalog(id = "gpt-5.5") {
  return {
    data: [{
      id,
      vendor: "openai",
      model_picker_enabled: true,
      supported_endpoints: ["/responses"],
    }],
  };
}

function clientWithList(listModels) {
  const endpointCatalogs = [];
  return {
    endpointCatalogs,
    listModels,
    cacheModelEndpoints(models) {
      endpointCatalogs.push(models);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("Codex model runtime initializes from the live catalog and persists it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-live-"));
  const models = catalog();
  let calls = 0;
  const client = clientWithList(async () => {
    calls += 1;
    return modelResult(models);
  });
  const runtime = createProfileModelRuntime({
    codexClient: client,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    home,
    log: () => {},
    autoReviewModelResolver: () => "gpt-5.5",
  });

  const initialized = await runtime.initialize();

  assert.deepEqual(Object.keys(runtime).sort(), ["codexRegistry", "initialize", "invalidateCatalog", "refreshAll", "refreshCodex"]);
  assert.equal(calls, 1);
  assert.equal(runtime.codexRegistry.source, "live");
  assert.deepEqual(initialized.codex.models, models);
  assert.deepEqual(client.endpointCatalogs, [models]);
  assert.deepEqual(loadModelCache({
    home,
    profile: "codex",
    credentialFingerprint: CREDENTIAL_FINGERPRINT,
  }), models);
});

test("credential invalidation retires an active catalog flight and leaves the new account's catalog intact", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-switch-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const old = deferred(), models = catalog("gpt-new");
  let fingerprint = "old";
  const client = clientWithList(() => fingerprint === "old" ? old.promise : modelResult(models));
  const runtime = createProfileModelRuntime({ codexClient: client, codexCredentialFingerprint: () => fingerprint, home, log: () => {} });
  const obsolete = runtime.refreshCodex();
  fingerprint = "new";
  runtime.invalidateCatalog();
  assert.equal(runtime.codexRegistry.models, undefined);
  assert.deepEqual(await runtime.refreshCodex({ strict: true }), models);
  old.resolve(modelResult(catalog("gpt-old")));
  await obsolete;
  assert.deepEqual(client.endpointCatalogs, [models]);
  assert.deepEqual(runtime.codexRegistry.models, models);
});

test("Codex model runtime uses a fresh cache without a network refresh", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-cache-"));
  const models = catalog("gpt-cached");
  saveModelCache(models, { home, credentialFingerprint: CREDENTIAL_FINGERPRINT });
  let calls = 0;
  const client = clientWithList(async () => {
    calls += 1;
    return modelResult(catalog("gpt-live"));
  });
  const runtime = createProfileModelRuntime({
    codexClient: client,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    home,
    log: () => {},
  });

  await runtime.initialize();

  assert.equal(calls, 0);
  assert.equal(runtime.codexRegistry.source, "cache");
  assert.deepEqual(runtime.codexRegistry.models, models);
});

test("Codex model runtime refreshes a stale cache in the background", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-swr-"));
  const stale = catalog("gpt-cached");
  const live = catalog("gpt-live");
  saveModelCache(stale, {
    home,
    now: () => Date.now() - MODEL_CACHE_SOFT_TTL_MS - 1000,
  });
  const pending = deferred();
  let calls = 0;
  const client = clientWithList(() => {
    calls += 1;
    return pending.promise;
  });
  const runtime = createProfileModelRuntime({ codexClient: client, home, log: () => {} });

  const initialized = await runtime.initialize();

  assert.equal(calls, 1);
  assert.equal(runtime.codexRegistry.source, "cache");
  assert.equal(runtime.codexRegistry.refreshInFlight, true);
  assert.equal(initialized.codex.backgroundRefresh instanceof Promise, true);
  pending.resolve(modelResult(live));
  await initialized.codex.backgroundRefresh;
  assert.equal(runtime.codexRegistry.source, "live");
  assert.equal(runtime.codexRegistry.refreshInFlight, false);
  assert.deepEqual(runtime.codexRegistry.models, live);
});

test("Codex model runtime coalesces concurrent refreshes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-singleflight-"));
  const pending = deferred();
  let calls = 0;
  const client = clientWithList(() => {
    calls += 1;
    return pending.promise;
  });
  const runtime = createProfileModelRuntime({ codexClient: client, home, log: () => {} });

  const first = runtime.refreshCodex();
  const second = runtime.refreshCodex();
  const all = runtime.refreshAll();
  assert.equal(calls, 1);
  pending.resolve(modelResult(catalog()));
  await Promise.all([first, second, all]);

  assert.equal(calls, 1);
  assert.equal(runtime.codexRegistry.generation, 1);
  assert.equal(runtime.codexRegistry.refreshInFlight, false);
});

test("an explicit directory refresh reports failure while keeping the last-good runtime catalog", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-strict-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let failed = false;
  const runtime = createProfileModelRuntime({ home, log() {}, codexClient: clientWithList(async () => {
    if (failed) throw new Error("HTTP 503 unavailable");return modelResult(catalog("gpt-existing"));
  }) });
  await runtime.initialize();const previous = runtime.codexRegistry.models;failed = true;
  await assert.rejects(runtime.refreshCodex({ strict: true }), /HTTP 503/);
  assert.equal(runtime.codexRegistry.models, previous);
  assert.equal(await runtime.refreshCodex(), previous);
});

test("a catalog acquired while the GitHub identity changes never overwrites the saved account catalog", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-identity-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let fingerprint = "first", pending = null;
  const runtime = createProfileModelRuntime({ home, log() {}, codexCredentialFingerprint: () => fingerprint,
    codexClient: clientWithList(async () => pending ? pending.promise : modelResult(catalog("gpt-existing"))) });
  await runtime.initialize();const previous = runtime.codexRegistry.models;
  pending = deferred();const refresh = runtime.refreshCodex({ strict: true });fingerprint = "second";
  pending.resolve(modelResult(catalog("gpt-other-account")));
  await assert.rejects(refresh, /account changed/);
  assert.equal(runtime.codexRegistry.models, previous);
  assert.equal(loadModelCache({ home, credentialFingerprint: "second" }), null);
  assert.deepEqual(loadModelCache({ home, credentialFingerprint: "first" }), previous);
});

test("Codex model runtime ignores another credential's cache and redacts refresh failures", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-credential-"));
  saveModelCache(catalog("gpt-old"), {
    home,
    credentialFingerprint: "old-fingerprint",
  });
  const client = clientWithList(async () => {
    throw new Error("offline Bearer ghp_must_not_leak");
  });
  const runtime = createProfileModelRuntime({
    codexClient: client,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    home,
    log: () => {},
  });

  await runtime.initialize();

  assert.equal(runtime.codexRegistry.models, undefined);
  assert.match(runtime.codexRegistry.lastError, /Bearer <redacted>/);
  assert.doesNotMatch(runtime.codexRegistry.lastError, /ghp_must_not_leak/);
});

test("long refresh error diagnostics clip cleanly with ellipsis so wrapped notices keep their closing parenthesis", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-long-err-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const logs = [];
  const client = clientWithList(async () => {
    throw new Error("Copilot API upstream failure: " + "detail ".repeat(60));
  });
  const runtime = createProfileModelRuntime({
    codexClient: client,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    home,
    log: (kind, message) => logs.push({ kind, message }),
  });
  await runtime.initialize();
  assert.ok(runtime.codexRegistry.lastError.length <= 180);
  assert.ok(runtime.codexRegistry.lastError.endsWith("…"));
  const warn = logs.find(entry => entry.kind === "warn");
  assert.ok(warn?.message.endsWith("…)"), warn?.message);
  assert.ok(warn.message.length <= 260);
});

test("degraded refreshes without selectable Codex or GPT models preserve the previous catalog and cache", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-degraded-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const healthy = catalog("gpt-5.5");
  let nextPayload = healthy;
  const runtime = createProfileModelRuntime({
    home,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    log: () => {},
    codexClient: clientWithList(async () => modelResult(nextPayload)),
  });
  await runtime.initialize();
  const previous = runtime.codexRegistry.models;

  for (const [label, degraded, expectedPattern] of [
    ["embeddings only", { data: [{ id: "text-embedding-3-small", supported_endpoints: ["/embeddings"] }] }, /no selectable Codex models/],
    ["policy-disabled GPT", { data: [{ id: "gpt-5.5", model_picker_enabled: true, policy: { state: "unconfigured" }, supported_endpoints: ["/responses"] }] }, /no selectable Codex models/],
    ["picker-disabled GPT", { data: [{ id: "gpt-5.5", model_picker_enabled: false, supported_endpoints: ["/responses"] }] }, /no selectable Codex models/],
    ["non-GPT only", { data: [{ id: "claude-sonnet-4", model_picker_enabled: true, supported_endpoints: ["/chat/completions"] }] }, /no selectable GPT models/],
  ]) {
    nextPayload = degraded;
    await assert.rejects(runtime.refreshCodex({ strict: true }), expectedPattern, label);
    assert.equal(runtime.codexRegistry.models, previous, label);
    assert.match(runtime.codexRegistry.lastError, expectedPattern, label);
    assert.equal(await runtime.refreshCodex(), previous, label);
    assert.deepEqual(loadModelCache({ home, credentialFingerprint: CREDENTIAL_FINGERPRINT }), healthy, label);
  }
});

test("bare-array upstream catalogs canonicalize to { data } and degraded cold starts do not poison disk cache", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-runtime-shape-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let payload = [{ id: "text-embedding-3-small", supported_endpoints: ["/embeddings"] }];
  const runtime = createProfileModelRuntime({
    home,
    codexCredentialFingerprint: CREDENTIAL_FINGERPRINT,
    log: () => {},
    codexClient: clientWithList(async () => modelResult(payload)),
  });

  await runtime.initialize();
  assert.equal(Array.isArray(runtime.codexRegistry.models), false);
  assert.deepEqual(runtime.codexRegistry.models.data.map(m => m.id), ["text-embedding-3-small"]);
  assert.equal(loadModelCache({ home, credentialFingerprint: CREDENTIAL_FINGERPRINT }), null);

  payload = [{ id: "gpt-5.5", vendor: "openai", model_picker_enabled: true, supported_endpoints: ["/responses"] }];
  await runtime.refreshCodex({ strict: true });
  assert.deepEqual(runtime.codexRegistry.models, { data: payload });
  assert.deepEqual(loadModelCache({ home, credentialFingerprint: CREDENTIAL_FINGERPRINT }), { data: payload });
});
