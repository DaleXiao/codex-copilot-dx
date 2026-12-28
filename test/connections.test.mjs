import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { parse } from "smol-toml";
import { accessSettingsPath, createAccessSettingsReader, readAccessSettings, updateAccessSettings, checkedApi, defaultAccessSettings } from "../src/access-settings.mjs";
import { createApiSecretStore } from "../src/api-secrets.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createProviderRuntime } from "../src/provider-runtime.mjs";
import { createConnectionRuntime } from "../src/connection-runtime.mjs";
import { readClientGatewayKeys } from "../src/client-gateway-keys.mjs";
import { configureCodexApi } from "../src/codex-api-config.mjs";
import { runWithRequestContext } from "../src/request-context.mjs";
import { apiTargetAllowed } from "../src/api-target.mjs";
import { m365Paths, updateM365Settings } from "../src/m365-settings.mjs";
import { transportErrorDetails } from "../src/operation-error.mjs";
import { claudeModelEntries } from "../src/claude-models.mjs";
import { deploymentModelId } from "../src/model-capabilities.mjs";

process.env.CCDX_DISABLE_USAGE = "1";
test("the access snapshot immediately observes external atomic replacement and rejects invalid settings", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-access-snapshot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} }, file = accessSettingsPath(options);
  const first = updateAccessSettings(value => value, options);
  const read = createAccessSettingsReader(options), cached = read();
  assert.strictEqual(read(), cached);
  first.clients.codex.enabled = !cached.clients.codex.enabled;
  const replace = value => {
    fs.writeFileSync(file + ".new", value);
    fs.renameSync(file + ".new", file);
  };
  replace(JSON.stringify(first));
  assert.equal(read().clients.codex.enabled, first.clients.codex.enabled);
  replace("invalid settings");
  assert.throws(read, { code: "ccdx_connections_invalid" });
  replace(JSON.stringify(first));
  assert.equal(read().clients.codex.enabled, first.clients.codex.enabled);
});

test("runtime revalidates installed contracts once, invalidates plans and respects manual sync", async t => {
  let inspections = 0, release;
  const contract = { status: "verified", fingerprint: "same-contract", installation: "build-a", app_version: "5.0.0", fields: { models: true, context: true, output: false, discovery: true }, profiles: [{ model: "claude-opus-4-6", efforts: ["low", "medium", "high", "max"] }] };
  const s = runtime(t, { inspectAppContract: async () => { inspections++;if (release) await release.promise;return structuredClone(contract); } });
  const id = await save(s.runtime);
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], deployments: [{ source: id, model: "any-message-model" }], auto_sync: false });
  await s.runtime.refreshClientCapabilities();
  const app = () => s.runtime.connections().clients.find(client => client.id === "claude_app");
  assert.equal(app().model_plan.support.app, true);assert.equal(app().setup, "manual_sync");
  let finish;release = { promise: new Promise(resolve => { finish = resolve; }) };
  const before = inspections;contract.app_version = "6.0.0";contract.installation = "build-b";
  const a = s.runtime.refreshClientCapabilities(), b = s.runtime.refreshClientCapabilities();finish();await Promise.all([a, b]);release = null;
  assert.equal(inspections, before + 1);assert.equal(app().model_plan.support.app_version, "6.0.0");assert.equal(app().auto_sync, false);
  contract.status = "unavailable";contract.fingerprint = null;await s.runtime.refreshClientCapabilities();
  assert.equal(app().model_plan.support.app, false);assert.equal(app().deployments.length, 1);
});

test("encrypted credential observations stay with App sync and clear when no longer observed", async t => {
  let sealed = true;
  const s = runtime(t, { platform: "darwin", configureClaude: input => ({ [input.client === "claude_app" ? "app" : "code"]: "configured",
    ...(input.client === "claude_app" && sealed ? { app_credential: "encrypted_unverified" } : {}) }) });
  const id = await save(s.runtime);
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], deployments: [{ source: id, model: "any-message-model" }] });
  const find = id => s.runtime.connections().clients.find(client => client.id === id);
  assert.equal(find("claude_app").credential_state, "encrypted_unverified");
  assert.equal(find("claude_code").credential_state, undefined);
  sealed = false;await s.runtime.syncClients(["claude_app"]);
  assert.equal(find("claude_app").credential_state, undefined);
});

test("source impact includes nondefault deployments and rejects an outdated confirmation", async t => {
  const s = runtime(t), one = await save(s.runtime), { id, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  const state = await s.runtime.manageConnections({ operation: "save_api", config: { ...config, name: "Second API" }, key: "synthetic-key", allowed: ["claude_app"] });
  const two = state.providers.find(provider => provider.name === "Second API").id;await s.runtime.manageConnections({ operation: "discover", id: two });
  const select = source => s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [one, two],
    deployments: [one, two].map(source => ({ source, model: "any-message-model" })), default_model: deploymentModelId(source, "any-message-model") });
  await select(one);const before = s.runtime.connections().source_impacts[two];
  assert.deepEqual(before.clients, [{ id: "claude_app", removed: 1, remaining: 1, default_affected: false, needs_replacement: false }]);
  await select(two);
  await assert.rejects(s.runtime.manageConnections({ operation: "provider", id: two, enabled: false, impact_revision: before.revision }), { code: "ccdx_connections_conflict" });
  assert.equal(s.runtime.connections().providers.find(provider => provider.id === two).enabled, true);
  await select(one);const impact = s.runtime.connections().source_impacts[two];
  const closed = await s.runtime.manageConnections({ operation: "provider", id: two, enabled: false, impact_revision: impact.revision });
  const app = closed.clients.find(c => c.id === "claude_app");assert.equal(app.default_model, deploymentModelId(one, "any-message-model"));
  assert.deepEqual(app.deployments, [{ source: one, model: "any-message-model" }]);assert.equal(s.calls.length, 0);
});

test("concurrent source grants reject a stale revision without partial changes", async t => {
  const s = runtime(t), id = await save(s.runtime), revision = s.runtime.connections().source_impacts[id].revision;
  const [first, second] = await Promise.allSettled([
    s.runtime.manageConnections({ operation: "source_access", id, allowed: ["codex", "claude_app"], impact_revision: revision }),
    s.runtime.manageConnections({ operation: "source_access", id, allowed: ["codex", "claude_code"], impact_revision: revision }),
  ]);
  assert.equal(first.status, "fulfilled");assert.equal(second.status, "rejected");assert.equal(second.reason.code, "ccdx_connections_conflict");
  const clients = s.runtime.connections().clients;
  assert.deepEqual(clients.filter(client => client.allowed.includes(id)).map(client => client.id), ["codex", "claude_app"]);
  assert.equal(s.stored.values.size, 1);
});

const apiConfig = { id: "api_example", name: "Example", enabled: true, base_url: "https://api.example.test/v1", endpoints: {
  messages: "https://api.example.test/v1/messages", responses: "https://api.example.test/v1/responses", chat: "https://api.example.test/v1/chat/completions" },
  auth_header: "x-api-key", secret_ref: "a".repeat(32), models: [{ id: "any-message-model", protocols: ["messages"] }, { id: "custom/response", protocols: ["responses"] }] };
const localHome = t => { const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-connections-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));return home; };
const secrets = () => { const values = new Map();return { values, get: async id => values.get(id) || "synthetic-key-only", set: async (id, key) => { values.set(id, key); }, remove: async id => { values.delete(id); }, close() {} }; };
function runtime(t, overrides = {}) {
  const home = overrides.home || localHome(t), calls = [], catalogCalls = [], stored = secrets(), configured = [];
  overrides.prepareHome?.(home);
  const result = createProviderRuntime({ home, env: { CCDX_M365: "0" }, platform: "linux", secretStore: stored,
    githubClient: {}, githubRegistry: { models: { data: [] } }, inspectDesktop: async () => false,
    configureClaude: input => { configured.push(input);return { [input.client === "claude_app" ? "app" : "code"]: "configured" }; },
    restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, async fetch(url, init) {
      const body = init.body ? JSON.parse(init.body) : null;(body ? calls : catalogCalls).push({ url, init });
      if (!body) return Response.json({ data: [{ id: "model-new" }] });
      if (url.endsWith("messages")) return Response.json({ type: "message", id: "msg_local", model: body.model, role: "assistant", content: [{ type: "text", text: "synthetic" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } });
      return Response.json({ id: "resp_local", object: "response", status: "completed", model: body.model, output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "synthetic", annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 2 } });
    } }) }), ...overrides });
  t.after(() => result.close());return { home, env: overrides.env || { CCDX_M365: "0" }, runtime: result, calls, catalogCalls, stored, configured };
}

test("Codex offers only available models and shows a retired saved model as unavailable", async t => {
  const old = { id: "gpt-5.6-terra", supported_endpoints: ["/responses"] };
  const current = { ...old, id: "gpt-6.1-terra" };
  const restricted = { ...old, id: "gpt-restricted", policy: { state: "disabled" } };
  const hidden = { ...old, id: "gpt-hidden", model_picker_enabled: false };
  const githubRegistry = { models: { data: [old, current] } };
  const s = runtime(t, { githubRegistry });
  await s.runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [{ source: "github", model: old.id }], default_model: old.id });

  githubRegistry.models = { data: [current, restricted, hidden] };
  const plan = s.runtime.connections().clients.find(client => client.id === "codex").model_plan;
  assert.deepEqual(plan.available.map(model => model.id), [current.id]);
  assert.deepEqual(plan.unavailable.map(({ id, reason }) => [id, reason]), [[old.id, "model_missing"]]);
  assert.equal(plan.default_unavailable, true);

  const fresh = runtime(t, { githubRegistry }).runtime.connections().clients.find(client => client.id === "codex").model_plan;
  assert.deepEqual(fresh.available.map(model => model.id), [current.id]);
  assert.deepEqual(fresh.unavailable, []);
});

test("Claude App can select the new MAI 2.1 after Copilot removes the old ID", async t => {
  const saved = ["avocet", "mai-code-1.1-flash"];
  const current = "mai-code-2.1";
  const record = id => ({ id, supported_endpoints: ["/responses"] });
  const githubRegistry = { models: { data: saved.map(record) } };
  const s = runtime(t, { githubRegistry });
  await s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  const select = (ids, defaultModel) => s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: ids.map(model => ({ source: "github", model })), default_model: deploymentModelId("github", defaultModel) });
  const before = (await select(saved, saved[0])).clients.find(c => c.id === "claude_app");
  const oldPublicId = before.model_plan.default_model;
  githubRegistry.models = { data: [record(current)] };

  await assert.rejects(select([...saved, current], saved[0]), { code: "ccdx_api_model_unavailable" });
  await assert.rejects(select([...saved, current, "uncatalogued-model"], current), { code: "ccdx_api_model_unavailable" });
  const app = (await select([...saved, current], current)).clients.find(c => c.id === "claude_app");
  assert.deepEqual(app.deployments.map(item => item.model), [...saved, current]);
  assert.deepEqual(app.model_plan.models.map(item => item.id), [current]);
  assert.deepEqual(app.model_plan.unavailable.map(({ id, reason }) => [id, reason]), saved.map(id => [id, "model_missing"]));
  assert.notEqual(app.model_plan.default_model, oldPublicId);
  const keys = readClientGatewayKeys({ home: s.home });
  const old = await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}` }, body: { model: oldPublicId, messages: [{ role: "user", content: "synthetic" }] } });
  assert.equal(old.status, 400);
});

test("Claude App discovers new Copilot MAI models while retaining saved choices and policy restrictions", async t => {
  const record = (id, fields = {}) => ({ id, supported_endpoints: ["/responses"], ...fields });
  const current = record("mai-code-2.1");
  const githubRegistry = { models: { data: [current] } };
  const s = runtime(t, { githubRegistry });
  await s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  const binding = { operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github" };
  await s.runtime.manageConnections({ ...binding, deployments: [{ source: "github", model: current.id }],
    default_model: deploymentModelId("github", current.id) });
  const app = () => s.runtime.connections().clients.find(client => client.id === "claude_app");
  const oldDefault = app().model_plan.default_model;
  const future = [record("mai-code-next-preview"), record("new-family-build", { capabilities: { family: "mai-next" } }),
    record("new-labeled-build", { name: "MAI Code Next" })];
  const unavailable = [record("mai-disabled", { policy: { state: "disabled" } }),
    record("mai-hidden", { model_picker_enabled: false }), record("mai-ws-only", { supported_endpoints: ["ws:/responses"] }),
    record("mai-image", { capabilities: { type: "image" } }), record("router", { name: "Main Route" }), record("other-responses")];
  githubRegistry.models = { data: [...future, ...unavailable, current, null] };
  assert.deepEqual(app().model_plan.available.map(model => model.id), [...future, current].map(model => model.id));
  assert.deepEqual(app().model_plan.models.map(model => model.id), [current.id]);
  assert.equal(app().model_plan.default_model, oldDefault);
  const catalog = await s.runtime.manageConnections({ operation: "source_catalog", id: "github" });
  const reason = id => catalog.models.find(model => model.id === id).client_visibility.find(row => row.client === "claude_app").reason;
  for (const model of future) assert.equal(reason(model.id), "model_not_selected");
  for (const model of unavailable) assert.ok(["source_restricted", "protocol_unsupported"].includes(reason(model.id)));
  assert.equal(reason(current.id), null);
  const deployments = [current, ...future].map(model => ({ source: "github", model: model.id }));
  await s.runtime.manageConnections({ ...binding, deployments, default_model: deploymentModelId("github", current.id) });
  const key = readClientGatewayKeys({ home: s.home }).claude_app;
  const modelsEndpoint = () => invoke(s.runtime.handleClaude, { method: "GET", url: "/v1/models", headers: { "x-api-key": key } });
  assert.deepEqual(JSON.parse((await modelsEndpoint()).body).data.map(model => model.id), app().model_plan.models.map(model => model.public_id));
  githubRegistry.models = { data: [...githubRegistry.models.data, record("mai-next-later")] };
  assert.equal(app().model_plan.available.at(-1).id, "mai-next-later");
  assert.deepEqual(app().model_plan.models.map(model => model.id), [current, ...future].map(model => model.id));
  assert.equal(app().model_plan.default_model, oldDefault);
});

test("Claude App contract refreshes when all saved deployments are missing and on manual sync", async t => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  let contract = { status: "unverified", fingerprint: "old", installation: "build-a", app_version: "19.0.0", fields: {}, profiles: [] };
  const githubRegistry = { models: { data: [{ id: "avocet", supported_endpoints: ["/responses"], capabilities: { supports: { reasoning_effort: efforts } } }] } };
  const s = runtime(t, { githubRegistry, inspectAppContract: async () => structuredClone(contract) });
  await s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: [{ source: "github", model: "avocet" }], default_model: deploymentModelId("github", "avocet") });

  githubRegistry.models = { data: [{ id: "mai-code-2.1", supported_endpoints: ["/responses"], capabilities: { supports: { reasoning_effort: efforts } } }] };
  contract = { status: "verified", fingerprint: "new", installation: "build-b", app_version: "19.1.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true }, profiles: [{ model: "claude-opus-4-7", efforts }] };
  await s.runtime.refreshClientCapabilities({ sync: false });
  const migrated = s.runtime.connections().clients.find(c => c.id === "claude_app");
  assert.equal(migrated.model_plan.models.length, 0);
  assert.equal(migrated.model_plan.available.find(item => item.id === "mai-code-2.1")?.effort_control, "native");

  const updated = await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: [{ source: "github", model: "avocet" }, { source: "github", model: "mai-code-2.1" }],
    default_model: deploymentModelId("github", "mai-code-2.1") });
  const keys = readClientGatewayKeys({ home: s.home });
  const modelsBefore = await invoke(s.runtime.handleClaude, { method: "GET", url: "/v1/models", headers: { "x-api-key": keys.claude_app } });
  assert.equal(modelsBefore.status, 200);
  assert.equal(JSON.parse(modelsBefore.body).data[0].behaves_as, "claude-opus-4-7");

  contract = { ...contract, fingerprint: "upgrade", installation: "build-c", profiles: [{ model: "claude-opus-4-8", efforts }] };
  const revision = updated.clients.find(c => c.id === "claude_app").revision;
  await s.runtime.manageConnections({ operation: "sync_client", id: "claude_app", client_revision: revision });
  assert.equal(s.configured.at(-1).appContract.profiles[0].model, "claude-opus-4-8");
  const modelsAfter = await invoke(s.runtime.handleClaude, { method: "GET", url: "/v1/models", headers: { "x-api-key": keys.claude_app } });
  assert.equal(modelsAfter.status, 200);
  assert.equal(JSON.parse(modelsAfter.body).data[0].behaves_as, "claude-opus-4-8");
});

test("abandoned Claude App preview does not prevent automatic refresh from syncing a newer build", async t => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const buildA = { status: "verified", fingerprint: "fp-a", installation: "build-a", app_version: "19.0.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true, context: true, output: false },
    profiles: [{ model: "claude-opus-4-7", efforts }] };
  const buildB = { status: "verified", fingerprint: "fp-b", installation: "build-b", app_version: "19.1.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true, context: true, output: true },
    profiles: [{ model: "claude-opus-4-8", efforts }] };
  let contract = buildA;
  const githubRegistry = { models: { data: [{ id: "mai-code-2.1", supported_endpoints: ["/responses"],
    capabilities: { limits: { max_context_window_tokens: 200000, max_output_tokens: 16384 }, supports: { reasoning_effort: efforts } } }] } };
  const s = runtime(t, { githubRegistry, inspectAppContract: async () => structuredClone(contract) });
  await s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: [{ source: "github", model: "mai-code-2.1" }], default_model: deploymentModelId("github", "mai-code-2.1") });
  assert.equal(s.configured.at(-1).appContract.installation, "build-a");

  contract = buildB;
  const writesBeforePreview = s.configured.length;
  const preview = await s.runtime.manageConnections({ operation: "preview_client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: [{ source: "github", model: "mai-code-2.1" }], default_model: deploymentModelId("github", "mai-code-2.1") });
  assert.equal(preview.preview.saved, false);
  assert.equal(preview.preview.shared.output_tokens, 16384);
  assert.equal(s.configured.length, writesBeforePreview);
  assert.equal(s.configured.at(-1).appContract.installation, "build-a");
  assert.equal(s.runtime.connections().clients.find(c => c.id === "claude_app").model_plan.support.app_contract.installation, "build-a");

  await s.runtime.refreshClientCapabilities();
  assert.equal(s.runtime.connections().clients.find(c => c.id === "claude_app").model_plan.support.app_contract.installation, "build-b");
  assert.equal(s.configured.at(-1).appContract.installation, "build-b");
  assert.equal(s.configured.at(-1).appContract.profiles[0].model, "claude-opus-4-8");
});

test("queued background capability refresh cannot roll back a newer manual sync", async t => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const buildA = { status: "verified", fingerprint: "fp-a", installation: "build-a", app_version: "19.0.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true }, profiles: [{ model: "claude-opus-4-7", efforts }] };
  const buildB = { status: "verified", fingerprint: "fp-b", installation: "build-b", app_version: "19.1.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true }, profiles: [{ model: "claude-opus-4-8", efforts }] };
  let contract = buildA, holdDesktop = false, releaseDesktop, desktopEntered, onInspect = null;
  const desktopGate = new Promise(resolve => { releaseDesktop = resolve; });
  const enteredDesktop = new Promise(resolve => { desktopEntered = resolve; });
  const githubRegistry = { models: { data: [{ id: "mai-code-2.1", supported_endpoints: ["/responses"], capabilities: { supports: { reasoning_effort: efforts } } }] } };
  const s = runtime(t, {
    githubRegistry,
    inspectAppContract: async () => {
      const value = structuredClone(contract);
      onInspect?.(value);
      return value;
    },
    inspectDesktop: async () => {
      if (holdDesktop) {
        holdDesktop = false;
        desktopEntered();
        await desktopGate;
      }
      return false;
    },
  });
  await s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  const saved = await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: ["github"], source: "github",
    deployments: [{ source: "github", model: "mai-code-2.1" }], default_model: deploymentModelId("github", "mai-code-2.1") });
  const revision = saved.clients.find(c => c.id === "claude_app").revision;
  assert.equal(s.configured.at(-1).appContract.installation, "build-a");

  holdDesktop = true;
  const firstSync = s.runtime.manageConnections({ operation: "sync_client", id: "claude_app", client_revision: revision });
  await enteredDesktop;
  const secondManualSync = s.runtime.manageConnections({ operation: "sync_client", id: "claude_app", client_revision: revision });
  const backgroundInspected = new Promise(resolve => { onInspect = value => { onInspect = null; resolve(value); }; });
  const backgroundRefresh = s.runtime.refreshClientCapabilities();
  assert.equal((await backgroundInspected).installation, "build-a");
  await new Promise(resolve => setImmediate(resolve));

  contract = buildB;
  releaseDesktop();
  await Promise.all([firstSync, secondManualSync, backgroundRefresh]);

  const app = s.runtime.connections().clients.find(c => c.id === "claude_app");
  assert.equal(app.model_plan.support.app_contract.installation, "build-b");
  assert.equal(s.configured.at(-1).appContract.installation, "build-b");
  assert.equal(s.configured.at(-1).appContract.profiles[0].model, "claude-opus-4-8");
  const keys = readClientGatewayKeys({ home: s.home });
  const models = await invoke(s.runtime.handleClaude, { method: "GET", url: "/v1/models", headers: { "x-api-key": keys.claude_app } });
  assert.equal(models.status, 200);
  assert.equal(JSON.parse(models.body).data[0].behaves_as, "claude-opus-4-8");
});

async function save(r, options = {}) {
  const { id, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  const state = await r.manageConnections({ operation: "save_api", config, allowed: ["codex", "claude_app", "claude_code"], key: "synthetic-key-only", ...options });
  const savedId = state.providers.find(p => !p.builtin).id;await r.manageConnections({ operation: "discover", id: savedId });return savedId;
}

test("adaptive effort stays source-bound, preserves explicit app values and leaves Code untouched", async t => {
  const s = runtime(t), { id: _id, enabled: _enabled, secret_ref: _ref, ...config } = structuredClone(apiConfig);
  config.models[0].capabilities = { reasoning: true, reasoning_efforts: ["low", "high", "xhigh"], reasoning_format: "messages" };
  const id = await save(s.runtime, { config }), keys = readClientGatewayKeys({ home: s.home, env: {} });
  const choose = (client, deployments) => s.runtime.manageConnections({ operation: "client", id: client, enabled: true, allowed: [id], deployments });
  await choose("claude_app", [{ source: id, model: "any-message-model", reasoning_effort: "xhigh" }]);
  await choose("claude_code", [{ source: id, model: "any-message-model" }]);
  const headers = { authorization: `Bearer ${keys.claude_app}` };
  assert.equal((await invoke(s.runtime.handleClaude, { headers })).status, 200);
  assert.equal(JSON.parse(s.calls.at(-1).init.body).output_config.effort, "xhigh");
  const body = { model: "any-message-model", messages: [{ role: "user", content: "synthetic" }], max_tokens: 4, output_config: { effort: "low" } };
  assert.equal((await invoke(s.runtime.handleClaude, { headers, body })).status, 200);assert.equal(JSON.parse(s.calls.at(-1).init.body).output_config.effort, "low");
  const before = s.calls.length;
  assert.equal((await invoke(s.runtime.handleClaude, { headers, body: { ...body, output_config: { effort: "medium" } } })).status, 400);
  assert.equal(s.calls.length, before, "Unsupported explicit values are not mapped to another level");
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_code}`, "x-ccdx-client": "claude-app" } })).status, 200);
  assert.equal(JSON.parse(s.calls.at(-1).init.body).output_config, undefined);
  await assert.rejects(choose("claude_code", [{ source: id, model: "any-message-model", reasoning_effort: "low" }]), { code: "ccdx_connections_invalid" });
  await assert.rejects(choose("claude_app", [{ source: id, model: "any-message-model", reasoning_effort: "medium" }]), { code: "ccdx_client_effort_unavailable" });
  const app = s.runtime.connections().clients.find(client => client.id === "claude_app");
  assert.equal(app.deployments[0].reasoning_effort, "xhigh");assert.equal(app.model_plan.models[0].reasoning_effort, "xhigh");
  assert.equal(app.model_plan.available[0].effort_control, "gateway");
});

test("adaptive effort retains a removed preference for correction and rejects its application", async t => {
  const s = runtime(t), { id: _id, enabled: _enabled, secret_ref: _ref, ...config } = structuredClone(apiConfig);
  config.models[0].capabilities = { reasoning_efforts: ["low", "high", "xhigh"] };
  const id = await save(s.runtime, { config }), keys = readClientGatewayKeys({ home: s.home, env: {} });
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], deployments: [{ source: id, model: "any-message-model", reasoning_effort: "xhigh" }] });
  config.models[0].capabilities.reasoning_efforts = ["low", "high"];
  await s.runtime.manageConnections({ operation: "save_api", id, config, allowed: ["codex", "claude_app", "claude_code"] });
  const state = s.runtime.connections().clients.find(client => client.id === "claude_app");assert.equal(state.deployments[0].reasoning_effort, "xhigh");
  const result = await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}` } });
  assert.equal(result.status, 400);assert.equal(s.calls.length, 0);assert.match(result.body, /ccdx_client_effort_unavailable/);
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], deployments: [{ source: id, model: "any-message-model" }] });
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}` } })).status, 200);
  assert.equal(JSON.parse(s.calls.at(-1).init.body).output_config, undefined);
});

test("adaptive effort does not add generation controls to count-token requests", async t => {
  const sent = [], s = runtime(t, { createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, async fetch(url, init) {
    if (!init.body) return Response.json({ data: [] });
    sent.push({ url, body: JSON.parse(init.body) });return Response.json({ input_tokens: 4 });
  } }) }) }), { id: _id, enabled: _enabled, secret_ref: _ref, ...config } = structuredClone(apiConfig);
  config.models[0].capabilities = { reasoning_efforts: ["low", "high", "xhigh"] };
  const id = await save(s.runtime, { config }), keys = readClientGatewayKeys({ home: s.home, env: {} });
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], deployments: [{ source: id, model: "any-message-model", reasoning_effort: "xhigh" }] });
  const result = await invoke(s.runtime.handleClaude, { url: "/v1/messages/count_tokens", headers: { authorization: `Bearer ${keys.claude_app}` } });
  assert.equal(result.status, 200);assert.equal(JSON.parse(result.body).input_tokens, 4);assert.equal(sent.length, 1);
  assert.equal(sent[0].body.output_config, undefined);
});
test("error capture requires an enabled Messages deployment and never changes saved settings", async t => {
  const s = runtime(t), source = await save(s.runtime), file = accessSettingsPath(s), before = fs.readFileSync(file, "utf8");
  assert.deepEqual(s.runtime.errorCaptureSnapshot(), { state: "off" });
  for (const model of ["missing", "custom/response"]) assert.throws(() => s.runtime.captureUpstreamError({ operation: "arm", source, model }));
  assert.throws(() => s.runtime.captureUpstreamError({ operation: "arm", source: "missing", model: "any-message-model" }));
  assert.equal(s.runtime.captureUpstreamError({ operation: "arm", source, model: "any-message-model" }).state, "armed");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(s.runtime.captureUpstreamError({ operation: "cancel" }), { state: "off" });
});
test("cached source catalogs and client inspection never create a gateway binding or rewrite Codex sign-in", async t => {
  const native = [{ id: "native-one", supported_endpoints: ["/responses"] }, { id: "native-other", supported_endpoints: ["/v1/messages"] }];
  const s = runtime(t, { githubRegistry: { models: { data: native } }, prepareHome(home) {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex/config.toml"), 'model = "native-one"\n');
    fs.writeFileSync(path.join(home, ".codex/auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"synthetic-only"}}');
  } });
  const config = fs.readFileSync(path.join(s.home, ".codex/config.toml")), auth = fs.readFileSync(path.join(s.home, ".codex/auth.json"));
  const before = fs.existsSync(accessSettingsPath({ home: s.home, env: s.env }));
  const state = s.runtime.connections();assert.equal(state.management_version, 1);assert.ok(state.clients.every(client => /^[a-f0-9]{64}$/.test(client.revision)));
  const catalog = await s.runtime.manageConnections({ operation: "source_catalog", id: "github" });
  assert.deepEqual(catalog.models.map(model => model.id), ["native-one", "native-other"]);assert.equal(catalog.access_checked, false);
  assert.equal(fs.existsSync(accessSettingsPath({ home: s.home, env: s.env })), before);
  assert.deepEqual(fs.readFileSync(path.join(s.home, ".codex/config.toml")), config);assert.deepEqual(fs.readFileSync(path.join(s.home, ".codex/auth.json")), auth);
  assert.equal(s.calls.length, 0);assert.equal(s.catalogCalls.length, 0);
});
test("managed GitHub review preferences are read back from disk after restart", async t => {
  const primary = "gpt-6.1-sol", review = "gpt-5.5";
  const githubRegistry = { models: { data: [primary, review].map(id => ({
    id, supported_endpoints: ["/responses"], reasoning_efforts: ["low", "high"],
  })) } };
  const s = runtime(t, { githubRegistry });
  await s.runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [primary, review].map(model => ({ source: "github", model })), default_model: deploymentModelId("github", primary), auto_sync: false });
  await s.runtime.action({ action: "auto-review", provider: "github", model: review, effort: "high" });
  const persisted = readAccessSettings({ home: s.home, env: s.env }).clients.codex;
  assert.equal(persisted.auto_review_model, deploymentModelId("github", review));
  assert.equal(persisted.auto_review_effort, "high");
  await s.runtime.close();
  const restarted = runtime(t, { home: s.home, githubRegistry });
  assert.deepEqual(restarted.runtime.snapshot().github.preference, { model: review, source: "settings", reasoningEffort: "high" });
  const locked = runtime(t, { home: s.home, githubRegistry, env: { ...s.env, CCDX_AUTO_REVIEW_MODEL: primary } });
  assert.equal(locked.runtime.snapshot().github.preference.source, "environment");
  const request = { model: "codex-auto-review" };
  locked.runtime.resolveCodex(request, { headers: {} });
  assert.deepEqual(request, { model: primary, reasoning: { effort: "low" } });
  await assert.rejects(locked.runtime.action({ action: "auto-review", provider: "github", model: review, effort: "low" }),
    { code: "ccdx_review_environment_override" });
});
test("managed auto review uses only the confirmed session model and defaults to supported low", async t => {
  const primary = "gpt-6.1-sol", alternate = "gpt-5.5";
  const s = runtime(t, { githubRegistry: { models: { data: [primary, alternate].map(id => ({
    id, supported_endpoints: ["/responses"], reasoning_efforts: ["low", "high"],
  })) } } });
  await s.runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [primary, alternate].map(model => ({ source: "github", model })), default_model: deploymentModelId("github", primary), auto_sync: false });
  const route = (model, session, confirm = true, reasoning) => {
    const body = { model, ...(reasoning ? { reasoning } : {}) }, context = { application: "codex_app", purpose: "conversation" };
    runWithRequestContext(context, () => {
      s.runtime.resolveCodex(body, { headers: { session_id: session } });
      if (confirm) context.noteReviewModel?.();
    });
    return body;
  };
  route(alternate, "session-a");
  route(alternate, "unconfirmed", false);
  assert.deepEqual(route("codex-auto-review", "session-a"), { model: alternate, reasoning: { effort: "low" } });
  assert.deepEqual(route("codex-auto-review", "unconfirmed"), { model: primary, reasoning: { effort: "low" } });
  assert.deepEqual(route("codex-auto-review", "session-a", true, { effort: "high" }), { model: alternate, reasoning: { effort: "high" } });
  await s.runtime.action({ action: "auto-review", provider: "github", model: primary, effort: "high" });
  assert.deepEqual(route("codex-auto-review", "session-a"), { model: primary, reasoning: { effort: "high" } });
});

test("custom Gemini discovery and generation pin credentials and paths to the configured model root", async () => {
  const root = "https://api.example.test/v1beta/models", calls = [];
  const provider = createApiProvider({ config: checkedApi({ ...apiConfig, base_url: "https://api.example.test/v1beta",
    endpoints: { gemini: root }, models: [{ id: "gemini-fixture", protocols: ["gemini"] }] }), secrets: { get: async () => "synthetic-gemini-key" },
    networkFactory: async ({ targets, geminiModelsUrl }) => ({ close() {}, async fetch(url, init) {
      assert.equal(apiTargetAllowed(url, targets.map(value => new URL(value).href), init.method, geminiModelsUrl), true);
      calls.push({ url, init });
      if (init.method === "GET") return Response.json(url === root
        ? { models: [{ name: "models/gemini-fixture", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 100000 }], nextPageToken: "next+page" }
        : { models: [{ name: "models/embedding-fixture", supportedGenerationMethods: ["embedContent"] }] });
      if (JSON.parse(init.body).generationConfig?.candidateCount === 0)
        return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid candidate_count" } }, { status: 400 });
      return Response.json({ totalTokens: 7 });
    } }) });
  try {
    const catalog = await provider.discover();
    assert.deepEqual(catalog.map(model => model.id), ["gemini-fixture"]);
    assert.equal(catalog[0].metadata.protocols.gemini.context_window, 100000);
    assert.equal(calls[1].url, root + "?pageToken=next%2Bpage");
    const input = { model: "gemini-fixture", request: { labels: { root_cascade_id: "local-only" }, contents: [] } };
    await provider.client.gemini(input, { countTokens: true });
    const observations = [];
    const generate = { ...input, request: { ...input.request, generationConfig: {
      maxOutputTokens: 64, thinkingConfig: { thinkingLevel: "XHIGH" },
    } } };
    await runWithRequestContext({ streamPerformance: { upstreamStarted() {}, observeContext: fields => observations.push(fields) } },
      () => provider.client.gemini(generate, { stream: true }));
    assert.equal(calls[2].url, root + "/gemini-fixture:countTokens");
    assert.equal(calls[3].url, root + "/gemini-fixture:streamGenerateContent?alt=sse");
    assert.deepEqual(JSON.parse(calls[2].init.body), { generateContentRequest: { model: "models/gemini-fixture", contents: [] } });
    assert.deepEqual(JSON.parse(calls[3].init.body), { contents: [], generationConfig: generate.request.generationConfig });
    assert.ok(observations.some(fields => fields.reasoning_effort_sent === "xhigh" && fields.max_output_tokens_sent === 64));
    const invalid = await provider.client.gemini({ ...input, request: { contents: [], generationConfig: { candidateCount: 0 } } });
    assert.equal(invalid.status, 400);
    await invalid.json();
    assert.equal(calls.length, 5, "A provider's Gemini 400 is returned without retries");
    assert.equal(JSON.parse(calls[4].init.body).generationConfig.candidateCount, 0);
    for (const { init } of calls) {
      assert.equal(init.headers["x-goog-api-key"], "synthetic-gemini-key");
      assert.equal(init.headers.Authorization, undefined);
    }
    for (const url of ["https://other.example.test/v1beta/models?spec=1", root + "/evil:delete", root + "/gemini-fixture:generateContent?key=leak"])
      assert.equal(apiTargetAllowed(url, [root], "POST", root), false);
  } finally { provider.close(); }
});
test("explicit manual sync writes only the target, retains auto_sync false and refuses stale client drafts", async t => {
  const writes = [], s = runtime(t, { configureCodex: input => { writes.push(input);return { state: "configured" }; } });
  const api = await save(s.runtime), client = s.runtime.connections().clients.find(client => client.id === "codex"), model = client.model_plan.available.find(model => model.source === api && model.id === "custom/response");
  await s.runtime.manageConnections({ operation: "client", id: "codex", enabled: true, source: client.source, allowed: client.allowed,
    deployments: [{ source: api, model: "custom/response" }], default_model: model.route_id, auto_sync: false, client_revision: client.revision });
  const current = s.runtime.connections().clients.find(client => client.id === "codex"), before = writes.length, claude = s.configured.length;
  assert.equal(current.setup, "manual_sync");
  const result = await s.runtime.manageConnections({ operation: "sync_client", id: "codex", client_revision: current.revision });
  assert.equal(writes.length, before + 1);assert.equal(s.configured.length, claude);
  assert.equal(result.clients.find(client => client.id === "codex").auto_sync, false);
  assert.equal(result.clients.find(client => client.id === "codex").setup, "configured");
  await assert.rejects(s.runtime.manageConnections({ operation: "sync_client", id: "codex", client_revision: client.revision }), { code: "ccdx_connections_conflict" });
  assert.equal(writes.length, before + 1);
});

test("concurrent client sync preserves a queued manual sync", async t => {
  let block = false, entered, release;const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; }), writes = [];
  t.after(() => release());
  const s = runtime(t, { inspectDesktop: async () => { if (block) { entered();await gate; }return false; },
    configureClaude: ({ client }) => { writes.push(client);return { [client === "claude_app" ? "app" : "code"]: "configured" }; } });
  const id = await save(s.runtime);
  await s.runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, allowed: [id], source: id });
  await s.runtime.manageConnections({ operation: "client", id: "claude_code", enabled: true, allowed: [id], source: id,
    deployments: [{ source: id, model: "any-message-model" }], default_model: deploymentModelId(id, "any-message-model"), auto_sync: false });
  assert.equal(s.runtime.connections().clients.find(client => client.id === "claude_code").setup, "manual_sync");
  writes.length = 0;block = true;
  const first = s.runtime.syncClients(["claude_app"]);await started;
  const second = s.runtime.syncClients(["claude_code"], { manual: true });release();
  await Promise.all([first, second]);
  assert.deepEqual(writes, ["claude_app", "claude_code"]);
  assert.equal(s.runtime.connections().clients.find(client => client.id === "claude_code").setup, "configured");
});

test("a failed client write preserves the saved source and selected models with an explicit sync failure", async t => {
  const s = runtime(t, { configureCodex() { throw Error("fixture write denied"); } });
  const id = await save(s.runtime), client = s.runtime.connections().clients.find(c => c.id === "codex");
  const result = await s.runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: client.allowed,
    deployments: [{ source: id, model: "custom/response" }], client_revision: client.revision });
  const saved = result.clients.find(c => c.id === "codex");
  assert.equal(saved.setup, "configuration_unavailable");assert.equal(saved.deployments[0].model, "custom/response");
  assert.ok(result.providers.some(p => p.id === id));assert.equal(s.calls.length, 0);
});

test("catalog visibility explains client selection and protocol exclusions without changing access", async t => {
  const s = runtime(t), id = await save(s.runtime);
  const graph = fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }));
  const catalog = await s.runtime.manageConnections({ operation: "source_catalog", id });
  const messages = catalog.models.find(m => m.id === "any-message-model"), responses = catalog.models.find(m => m.id === "custom/response");
  assert.equal(messages.client_visibility.find(c => c.client === "codex").reason, "protocol_unsupported");
  assert.equal(responses.client_visibility.find(c => c.client === "codex").reason, "model_not_selected");
  assert.deepEqual(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env })), graph);
});
test("source authorization is source-scoped, revision-checked and cannot grant incompatible GitHub access", async t => {
  const s = runtime(t), api = await save(s.runtime), before = s.runtime.connections();
  await s.runtime.manageConnections({ operation: "source_access", id: api, allowed: ["claude_app"], impact_revision: before.source_impacts[api].revision });
  const after = s.runtime.connections();assert.equal(after.clients.find(client => client.id === "codex").allowed.includes(api), false);
  assert.equal(after.clients.find(client => client.id === "claude_app").allowed.includes(api), true);
  assert.equal(after.clients.find(client => client.id === "claude_app").source, null);
  await assert.rejects(s.runtime.manageConnections({ operation: "source_access", id: api, allowed: [], impact_revision: before.source_impacts[api].revision }), { code: "ccdx_connections_conflict" });
  await assert.rejects(s.runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["claude_code"] }), { code: "ccdx_api_protocol_required" });
});

test("revoking a shared M365 grant preserves the retained Claude client's sync choice", async t => {
  for (const autoSync of [true, false]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-access-migration-")), env = {}, configured = [], restored = [];
    const model = { id: "fixture-model", supported_endpoints: ["/v1/messages"] };
    const m365 = { id: "m365", name: "Microsoft 365", registry: { generation: 1, models: { data: [model] } },
      models: family => family === "claude" ? [model] : [], profileId: () => "m365:synthetic", close() {} };
    const github = { id: "github", name: "GitHub Copilot", registry: { generation: 1, models: { data: [] } },
      models: () => [], profileId: () => "github:synthetic", close() {} };
    const legacy = { github, source: id => id === "m365" ? m365 : id === "github" ? github : null,
      selection: () => ({ codex: "github", m365: null }), snapshot: () => ({ m365: { enabled: true, state: "ready", claude: { clients: {}, requests: { active: 0 } } } }),
      track: () => () => {}, close: async () => {} };
    const initial = defaultAccessSettings();initial.clients.codex = { enabled: true, allowed: ["github"], source: "github" };
    for (const id of ["claude_app", "claude_code"]) initial.clients[id] = { enabled: true, allowed: ["m365"], source: "m365" };
    initial.clients.claude_code.auto_sync = autoSync;updateAccessSettings(() => initial, { home, env });
    const r = createConnectionRuntime({ home, env, platform: "linux", legacy, secretStore: { close() {} }, inspectDesktop: async () => false,
      configureClaude: input => { configured.push(input);return { [input.client === "claude_app" ? "app" : "code"]: "configured" }; },
      restoreClaude: ({ client }) => { restored.push(client);return { preserved: 1 }; } });
    t.after(async () => { await r.close();fs.rmSync(home, { recursive: true, force: true }); });
    const before = fs.readFileSync(accessSettingsPath({ home, env }));assert.equal(r.managesClaude(), false);
    await assert.rejects(r.manageConnections({ operation: "source_access", id: "m365", allowed: ["claude_code", "claude_code"] }), { code: "ccdx_connections_action_invalid" });
    assert.deepEqual(fs.readFileSync(accessSettingsPath({ home, env })), before);assert.equal(configured.length, 0);
    const result = await r.manageConnections({ operation: "source_access", id: "m365", allowed: ["claude_code"] });
    const saved = readAccessSettings({ home, env });
    assert.equal(saved.claude_private_keys, true);assert.equal(r.managesClaude(), true);
    assert.deepEqual(saved.clients.codex, initial.clients.codex);
    assert.equal(saved.clients.claude_app.source, null);assert.deepEqual(saved.clients.claude_app.allowed, []);assert.equal(saved.clients.claude_app.history_isolation, true);
    assert.equal(saved.clients.claude_code.source, "m365");assert.deepEqual(saved.clients.claude_code.allowed, ["m365"]);
    assert.deepEqual(restored, ["claude_app"]);
    assert.deepEqual(result.client_refresh, autoSync ? ["claude_code"] : []);
    assert.deepEqual(result.client_review, autoSync ? [] : ["claude_code"]);
    assert.equal(configured.length, autoSync ? 1 : 0);
    if (autoSync) {
      const keys = readClientGatewayKeys({ home, env, create: false });
      assert.equal(configured[0].client, "claude_code");assert.ok(configured[0].apiKey === keys.claude_code);
      assert.ok(configured[0].apiKey !== keys.claude_app);
    }
  }
});

test("removing an API requires disabled unbound state, removes its grants and cleans only its credential", async t => {
  const s = runtime(t), api = await save(s.runtime);
  await assert.rejects(s.runtime.manageConnections({ operation: "remove_api", id: api }), { code: "ccdx_source_in_use" });
  await s.runtime.manageConnections({ operation: "provider", id: api, enabled: false });
  const before = s.runtime.connections(), result = await s.runtime.manageConnections({ operation: "remove_api", id: api, impact_revision: before.source_impacts[api].revision });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.providers.some(source => source.id === api), false);assert.ok(result.clients.every(client => !client.allowed.includes(api)));
  assert.equal(s.stored.values.size, 0);assert.equal(result.providers.find(source => source.id === "github").enabled, true);
});
test("removing Microsoft 365 clears only its saved profile after disabling", async t => {
  const s = runtime(t), paths = m365Paths({ home: s.home });
  fs.mkdirSync(paths.directory, { recursive: true });
  const saved = [paths.account, paths.catalog, paths.gateway, paths.conversations];
  for (const file of [...saved, paths.settings, paths.ownership]) fs.writeFileSync(file, "{}");
  const request = revision => ({ operation: "remove_m365", id: "m365", impact_revision: revision });
  const active = s.runtime.connections();
  await assert.rejects(s.runtime.manageConnections(request(active.source_impacts.m365.revision)), { code: "ccdx_source_in_use" });

  await s.runtime.manageConnections({ operation: "provider", id: "m365", enabled: false });
  const paused = s.runtime.connections();
  assert.equal(paused.providers.find(provider => provider.id === "m365").local_profile_saved, true);
  await assert.rejects(s.runtime.manageConnections(request("previous-revision")), { code: "ccdx_connections_conflict" });
  fs.rmSync(paths.conversations);
  fs.mkdirSync(paths.conversations);
  await assert.rejects(s.runtime.manageConnections(request(paused.source_impacts.m365.revision)), /unexpected file/);
  assert.ok(saved.every(file => fs.existsSync(file)));
  fs.rmdirSync(paths.conversations);
  fs.writeFileSync(paths.conversations, "{}");

  const removed = await s.runtime.manageConnections(request(paused.source_impacts.m365.revision));
  assert.ok(saved.every(file => !fs.existsSync(file)));
  assert.ok(fs.existsSync(paths.settings));
  assert.ok(fs.existsSync(paths.ownership));
  assert.equal(removed.providers.find(provider => provider.id === "m365").local_profile_saved, false);
  assert.equal(removed.providers.find(provider => provider.id === "m365").enabled, false);
  assert.equal(removed.providers.find(provider => provider.id === "github").enabled, true);
});

function invoke(handler, { url = "/v1/messages", method = "POST", headers = {}, body = { model: "any-message-model", messages: [{ role: "user", content: "synthetic" }], max_tokens: 4 } } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(method === "GET" ? [] : [Buffer.from(JSON.stringify(body))]);Object.assign(req, { url, method, headers: { host: "127.0.0.1:2026", "content-type": "application/json", ...headers }, socket: { remoteAddress: "127.0.0.1" } });
    const res = new EventEmitter();res.headersSent = false;res.writableEnded = false;res.destroyed = false;res.statusCode = 200;let value = "";
    res.setHeader = () => {};res.writeHead = status => { res.statusCode = status;res.headersSent = true; };res.write = chunk => { value += chunk;return true; };res.end = chunk => { value += chunk || "";res.writableEnded = true;res.emit("finish");resolve({ status: res.statusCode, body: value }); };res.destroy = reject;
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test("connections fail closed on corrupt files and validate origin, model APIs and stable IDs", t => {
  const home = localHome(t), options = { home, env: {} }, file = accessSettingsPath(options);
  assert.equal(readAccessSettings(options).clients.codex.enabled, true);assert.equal(fs.existsSync(file), false);
  assert.equal(checkedApi(structuredClone(apiConfig)).id, apiConfig.id);
  for (const bad of [
    { ...apiConfig, base_url: "http://api.example.test/v1" },
    { ...apiConfig, endpoints: { messages: "https://other.test/messages" } },
    { ...apiConfig, models: [{ id: "same", protocols: ["messages"] }, { id: "same", protocols: ["responses"] }] },
    { ...apiConfig, models: [{ id: "a", protocols: [] }] },
    { ...apiConfig, key: "must-not-be-config" },
  ]) assert.throws(() => checkedApi(bad), { statusCode: 400 });
  fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, "{broken");
  assert.throws(() => updateAccessSettings(() => defaultAccessSettings(), options), { code: "ccdx_connections_invalid" });assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test("M365 grants support zero, one and several apps without changing the Codex source or configuration", async t => {
  let codexWrites = 0;const s = runtime(t, { configureCodex: () => { codexWrites++;return {}; } });
  assert(s.runtime.connections().clients.every(c => !c.allowed.includes("m365")));
  const before = s.runtime.connections().clients.find(c => c.id === "codex");
  for (const allowed of [["claude_app"], ["claude_app", "claude_code", "codex"], []]) {
    await s.runtime.manageConnections({ operation: "source_access", id: "m365", allowed });
    const state = s.runtime.connections();assert.deepEqual(state.clients.filter(c => c.allowed.includes("m365")).map(c => c.id).sort(), [...allowed].sort());
    assert.equal(state.clients.find(c => c.id === "codex").source, before.source);assert.equal(codexWrites, 0);
  }
  const saved = fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8");
  await assert.rejects(s.runtime.manageConnections({ operation: "source_access", id: "m365", allowed: ["unknown"] }), { code: "ccdx_connections_action_invalid" });
  assert.equal(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8"), saved);
});

test("revoking M365 removes its selected routes but preserves another API and rejects old M365 aliases", async t => {
  let m365Calls = 0;
  const s = runtime(t, { env: {}, platform: "darwin", createM365: () => ({ id: "m365", refresh: async () => {}, close() {}, profileId: () => "m365:synthetic-account",
    registry: { models: { data: [] } }, models: family => family === "claude" ? [{ id: "ms-message", supported_endpoints: ["/v1/messages"] }] : [], catalog: () => [],
    snapshot: () => ({ state: "ready", models: { total: 1, claude: 1, gpt: 0, source: "cache" } }),
    client: { messages: async body => { m365Calls++;return Response.json({ type: "message", model: body.model, content: [{ type: "text", text: "synthetic" }], stop_reason: "end_turn" }); } },
  }) });
  const api = await save(s.runtime);await s.runtime.start();await s.runtime.manageConnections({ operation: "source_access", id: "m365", allowed: ["claude_app"] });
  const c = s.runtime.connections().clients.find(c => c.id === "claude_app"), ms = c.model_plan.available.find(model => model.source === "m365");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, deployments: [{ source: "m365", model: "ms-message" }, { source: api, model: "any-message-model" }], default_model: ms.route_id });
  const selected = s.runtime.connections().clients.find(c => c.id === "claude_app"), alias = selected.model_plan.models.find(model => model.source === "m365").public_id;
  const headers = { authorization: `Bearer ${readClientGatewayKeys({ home: s.home, env: s.env }).claude_app}` };
  const body = { model: alias, messages: [{ role: "user", content: "synthetic" }], max_tokens: 4 };
  assert.equal((await invoke(s.runtime.handleClaude, { headers, body })).status, 200);
  await s.runtime.manageConnections({ operation: "source_access", id: "m365", allowed: [] });
  const after = s.runtime.connections().clients.find(c => c.id === "claude_app");assert.deepEqual(after.deployments.map(model => model.source), [api]);
  assert.equal((await invoke(s.runtime.handleClaude, { headers, body })).status, 400);assert.equal(m365Calls, 1);
  assert.equal((await invoke(s.runtime.handleClaude, { headers })).status, 200);
});

test("restoring M365 never selects paused legacy Claude clients and M365 counts stay source-scoped", async t => {
  let legacyConfigured = 0;
  const gpt = id => ({ id, supported_endpoints: ["/responses"], capabilities: { supports: { reasoning_effort: ["low", "high"] } } });
  const models = [{ id: "ms-message", supported_endpoints: ["/v1/messages"] }, gpt("gpt-one"), gpt("gpt-two")];
  const s = runtime(t, { env: {}, platform: "darwin", prepareHome: home => updateM365Settings({ enabled: false }, { home, env: {} }),
    configureClients: () => { legacyConfigured++;return { code: "configured", app: "configured" }; },
    createM365: () => ({ id: "m365", refresh: async () => {}, close() {}, profileId: () => "m365:synthetic-account", registry: { models: { data: models.slice(1) } },
      models: family => family === "claude" ? models.slice(0, 1) : models.slice(1), catalog: () => models,
      snapshot: () => ({ state: "ready", models: { total: 3, claude: 1, gpt: 2, source: "cache" } }),
      client: { messages: async body => Response.json({ type: "message", id: "ms_local", model: body.model, content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) },
    }) });
  const id = await save(s.runtime);await s.runtime.manageConnections({ operation: "provider", id: "m365", enabled: true });
  assert.equal(legacyConfigured, 0);assert.equal(s.runtime.connections().clients.find(c => c.id === "claude_app").source, null);
  await assert.rejects(invoke(s.runtime.handleClaude), { code: "ccdx_client_source_disabled" });
  await s.runtime.manageConnections({ operation: "source_access", id: "m365", allowed: ["codex", "claude_app"] });
  for (const [name, source] of [["claude_app", "m365"], ["claude_code", id], ["codex", "m365"]]) {
    const c = s.runtime.connections().clients.find(c => c.id === name);await s.runtime.manageConnections({ operation: "client", id: name, source, enabled: true, allowed: c.allowed });
  }
  const local = readClientGatewayKeys({ home: s.home, env: s.env });
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${local.claude_app}` }, body: { model: "ms-message", messages: [{ role: "user", content: "m365-synthetic" }], max_tokens: 4 } })).status, 200);
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${local.claude_code}` } })).status, 200);
  const state = s.runtime.snapshot();assert.equal(state.claude.requests.completed, 2);assert.equal(state.m365.claude.requests.completed, 1);assert.equal(state.m365.claude.clients.code, "not_selected");
  await s.runtime.action({ action: "auto-review", provider: "m365", model: "gpt-two", effort: "high" });
  assert.equal(s.runtime.providerPreference("m365").auto_review_model, "gpt-two");assert.equal(s.runtime.snapshot().m365.preference.auto_review_effort, "high");
});

test("OS secrets use private stdin, cache reads, and fail without plaintext fallback", async t => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const home = localHome(t), calls = [], key = "key-TEST-only-123", ref = "b".repeat(32);
    const store = createApiSecretStore({ home, env: {}, platform, run: async (command, args, input) => { calls.push({ command, args, input });
      if (platform === "win32") return input.trimEnd() === key ? "a".repeat(256) : key;return command.endsWith("security") && args.includes("-w") || args[0] === "lookup" ? key : ""; } });
    await store.set(ref, key);assert.equal(await store.get(ref), key);
    assert.ok(calls.every(call => !call.args.join(" ").includes(key)));assert.equal(calls[0].input.includes(key), true);
    store.close();assert.equal(await store.get(ref), key);store.close();
    if (platform === "win32") {
      const file = path.join(path.dirname(accessSettingsPath({ home, env: {} })), "api-secrets", ref);
      assert.equal(fs.readFileSync(file, "utf8").includes(key), false);assert.ok(calls[0].args.at(-1).includes("ProtectedData]::Protect"));
      const before = calls.length;fs.writeFileSync(file, "not encrypted bytes");await assert.rejects(store.get(ref), { code: "ccdx_api_secret_unavailable" });assert.equal(calls.length, before);
    }
    const blocked = createApiSecretStore({ home, env: {}, platform, run: async () => { throw Error("private detail"); } });await assert.rejects(blocked.set("c".repeat(32), key));
    assert.equal(fs.existsSync(accessSettingsPath({ home, env: {} })), false);
  }
});

test("a successful interactive Keychain exit is not accepted until its stored value is confirmed", async t => {
  const home = localHome(t), store = createApiSecretStore({ home, env: {}, platform: "darwin", run: async (_command, args) => args[0] === "-i" ? "" : "different-synthetic-value" });
  await assert.rejects(store.set("f".repeat(32), "synthetic-key-only"), { code: "ccdx_api_secret_unavailable" });store.close();
});

test("manual API save reads only the catalog and does not activate a client", async t => {
  const s = runtime(t), id = await save(s.runtime);
  assert.equal(s.calls.length, 0);assert.equal(s.runtime.selection().codex, "github");
  const publicData = JSON.stringify(s.runtime.connections());assert.equal(publicData.includes("synthetic-key-only"), false);assert.equal(publicData.includes("secret_ref"), false);
  assert.equal(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8").includes("synthetic-key-only"), false);
  assert.deepEqual(s.runtime.connections().clients.find(c => c.id === "claude_app").allowed, [id]);
});

test("a slow catalog cannot block unrelated configuration and disabling aborts its publication", async t => {
  let release, signal;
  const s = runtime(t, { createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
    signal = init.signal;return new Promise(resolve => { release = resolve; });
  } }) }) });
  const { id: _id, enabled: _enabled, secret_ref: _secret, ...config } = structuredClone(apiConfig);
  const saved = await s.runtime.manageConnections({ operation: "save_api", config, key: "synthetic-key-only", allowed: [] });
  const id = saved.providers.find(p => !p.builtin).id;
  await new Promise(resolve => setImmediate(resolve));assert.ok(release);
  const pending = s.runtime.manageConnections({ operation: "discover", id });const failed = assert.rejects(pending, { code: "ccdx_connections_conflict" });
  const changed = await Promise.race([s.runtime.manageConnections({ operation: "client", id: "codex", enabled: false, source: null, allowed: ["github", "m365"] }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Catalog blocked configuration")), 1000);timer.unref(); })]);
  assert.equal(changed.clients.find(c => c.id === "codex").enabled, false);
  await s.runtime.manageConnections({ operation: "provider", id, enabled: false });assert.equal(signal.aborted, true);
  release(Response.json({ data: [{ id: "late", context_window: 1000000 }] }));await failed;
  assert.equal(s.runtime.connections().providers.find(p => p.id === id).checked_at, undefined);
});

test("Claude clients route independently and hints cannot impersonate another credential", async t => {
  const s = runtime(t), id = await save(s.runtime), keys = readClientGatewayKeys({ home: s.home, env: {} });
  const c = s.runtime.connections().clients.find(c => c.id === "claude_app");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id });
  const result = await runWithRequestContext({ requestId: "synthetic-app" }, () => invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}`, "x-ccdx-client": "claude-code" } }));
  assert.equal(result.status, 200);assert.equal(s.calls.length, 1);assert.equal(s.calls[0].init.headers["x-api-key"], "synthetic-key-only");
  assert.equal(s.calls[0].init.headers["X-ClientType"], undefined);
  assert.ok(s.configured.every(input => input.client === "claude_app"));
  assert.ok(s.configured.every(input => input.desktopAliases === true));
  assert.ok(s.configured.every(input => input.defaultModel === undefined), "Legacy bindings preserve client defaults and model order");
  await assert.rejects(invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_code}`, "x-ccdx-client": "claude-app" } }), { code: "ccdx_client_source_disabled" });
  await assert.rejects(invoke(s.runtime.handleClaude, { headers: { authorization: "Bearer invalid", "x-ccdx-client": "claude-app" } }), { statusCode: 401 });
  const stats = s.runtime.snapshot().claude.requests.performance.recent_requests;
  assert.equal(stats[0].application, "claude_app");assert.equal(stats[0].provider, id);
});

test("App aliases stay source-bound and cannot be activated by a Code request header", async t => {
  const s = runtime(t), id = await save(s.runtime), keys = readClientGatewayKeys({ home: s.home, env: {} });
  for (const name of ["claude_app", "claude_code"]) {
    const c = s.runtime.connections().clients.find(c => c.id === name);
    await s.runtime.manageConnections({ operation: "client", id: name, enabled: true, allowed: c.allowed, source: id });
  }
  const alias = claudeModelEntries([{ id: "any-message-model" }], { desktopAliases: true })[0].name;
  const body = { model: alias, messages: [{ role: "user", content: "synthetic" }], max_tokens: 4 };
  const reply = await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}` }, body });
  assert.equal(reply.status, 200);assert.equal(JSON.parse(reply.body).model, alias);
  assert.equal(JSON.parse(s.calls[0].init.body).model, "any-message-model");
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_code}`, "x-ccdx-client": "claude-app" }, body })).status, 400);
  assert.equal(s.calls.length, 1);
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_code}` } })).status, 200);
  assert.equal(s.configured.findLast(input => input.client === "claude_code").desktopAliases, false);
  const unavailable = claudeModelEntries([{ id: "custom/response" }], { desktopAliases: true })[0].name;
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { authorization: `Bearer ${keys.claude_app}` }, body: { ...body, model: unavailable } })).status, 400);
  assert.equal(s.calls.length, 2, "App aliases cannot grant Messages access to a Responses-only model");
});

test("custom Responses requires the Codex credential and exposes only configured models", async t => {
  const s = runtime(t), id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id, model: "custom/response", auto_review_model: "custom/response" });
  const keys = readClientGatewayKeys({ home: s.home, env: {} });
  assert.throws(() => s.runtime.current({ headers: { authorization: `Bearer ${keys.claude_app}` } }), { statusCode: 403 });
  const target = s.runtime.current({ headers: { authorization: `Bearer ${keys.codex}` } });assert.equal(target.id, id);
  assert.deepEqual(JSON.parse((await target.client.listModels()).body).data.map(m => m.id), ["custom/response"]);
  const config = parse(fs.readFileSync(path.join(s.home, ".codex", "config.toml"), "utf8"));
  assert.equal(config.model_providers.ccdx_gateway.base_url, "http://127.0.0.1:2026/v1");assert.equal(config.model_providers.ccdx_gateway.experimental_bearer_token, keys.codex);
  assert.throws(() => target.selectModel({}, { upstreamModel: "any-message-model" }), { code: "ccdx_api_model_unavailable" });
  assert.deepEqual(s.runtime.historyContext({}, target), { historyNamespace: target.profileId() });
});

test("disable rejects new requests, retains in-flight providers and restores without silent switching", async t => {
  const s = runtime(t), id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id });
  const selected = s.runtime.current(), finish = s.runtime.track(selected);
  await assert.rejects(s.runtime.manageConnections({ operation: "provider", id, enabled: false }), { code: "ccdx_source_in_use" });
  await s.runtime.manageConnections({ operation: "provider", id, enabled: false, replacements: { codex: null } });
  assert.equal(s.runtime.dashboardProviders().some(p => p.id === id), false);assert.equal(s.runtime.connections().providers.find(p => p.id === id).enabled, false);
  assert.throws(() => s.runtime.current(), { code: "ccdx_client_source_disabled" });
  assert.equal((await selected.client.responses({ model: "custom/response", input: [] })).status, 200);finish();
  await s.runtime.manageConnections({ operation: "provider", id, enabled: true });assert.equal(s.runtime.selection().codex, null);
  assert.equal(s.runtime.connections().providers.find(p => p.id === id).key_saved, true);
});

test("catalog discovery does not invent API support or make inference calls", async t => {
  const s = runtime(t), id = await save(s.runtime), result = await s.runtime.manageConnections({ operation: "discover", id });
  assert.deepEqual(result.discovered.map(({ id, protocols, metadata }) => ({ id, protocols, state: metadata.state })), [{ id: "model-new", protocols: [], state: "missing" }]);assert.equal(s.calls.length, 0);assert.equal(s.catalogCalls.length, 1);assert.equal(s.catalogCalls[0].init.method, "GET");
});

test("Codex ownership preserves unrelated configuration and user edits", t => {
  const home = localHome(t), file = path.join(home, ".codex", "config.toml");fs.mkdirSync(path.dirname(file));
  const before = '# keep this comment\nmodel = "chosen"\n[features]\ncontext_management = true\n';fs.writeFileSync(file, before);
  assert.equal(configureCodexApi({ home, env: {}, baseUrl: "http://127.0.0.1:2026/v1", apiKey: "d".repeat(64) }).state, "configured");
  const after = fs.readFileSync(file, "utf8");assert.match(after, /# keep this comment/);assert.equal(parse(after).features.context_management, true);
  configureCodexApi({ home, env: {}, restore: true });assert.equal(parse(fs.readFileSync(file, "utf8")).model, "chosen");assert.equal(parse(fs.readFileSync(file, "utf8")).model_provider, undefined);
  configureCodexApi({ home, env: {}, baseUrl: "http://127.0.0.1:2026/v1", apiKey: "d".repeat(64) });fs.appendFileSync(file, "# custom provider edit\n");
  assert.equal(configureCodexApi({ home, env: {}, restore: true }).state, "preserved");
});

test("Codex gateway retains existing sign-in without changing its credentials", t => {
  const home = localHome(t), directory = path.join(home, ".codex"), file = path.join(directory, "config.toml"), authFile = path.join(directory, "auth.json");
  fs.mkdirSync(directory);const before = 'model = "original"\n';fs.writeFileSync(file, before);
  const options = { home, env: {}, baseUrl: "http://127.0.0.1:2026/v1", apiKey: "d".repeat(64) };
  for (const auth of [{ auth_mode: "chatgpt", tokens: { access_token: "synthetic-only" } }, { OPENAI_API_KEY: "synthetic-only" }]) {
    const bytes = JSON.stringify(auth);fs.writeFileSync(authFile, bytes);const modified = fs.statSync(authFile).mtimeMs;
    configureCodexApi(options);assert.equal(parse(fs.readFileSync(file, "utf8")).model_providers.ccdx_gateway.requires_openai_auth, true);
    if (auth.auth_mode === "chatgpt") {
      const journal = path.join(path.dirname(accessSettingsPath({ home, env: {} })), "codex-gateway-owner.json");
      const owner = JSON.parse(fs.readFileSync(journal, "utf8")), oldSection = owner.section.replace(/^requires_openai_auth = true\n/m, "");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(owner.section, oldSection));owner.section = oldSection;fs.writeFileSync(journal, JSON.stringify(owner));
      configureCodexApi(options);assert.equal(parse(fs.readFileSync(file, "utf8")).model_providers.ccdx_gateway.requires_openai_auth, true, "An unchanged 1.2.17 owned section is repaired");
    }
    assert.equal(fs.readFileSync(authFile, "utf8"), bytes);assert.equal(fs.statSync(authFile).mtimeMs, modified);
    configureCodexApi({ ...options, restore: true });assert.equal(parse(fs.readFileSync(file, "utf8")).model, "original");
    assert.equal(parse(fs.readFileSync(file, "utf8")).model_provider, undefined);
  }
  fs.rmSync(authFile);configureCodexApi(options);
  assert.equal(parse(fs.readFileSync(file, "utf8")).model_providers.ccdx_gateway.requires_openai_auth, false, "A fresh API-only installation needs no OpenAI sign-in");
  configureCodexApi({ ...options, restore: true });
  fs.writeFileSync(file, before + 'cli_auth_credentials_store = "keyring"\n');configureCodexApi(options);
  assert.equal(parse(fs.readFileSync(file, "utf8")).model_providers.ccdx_gateway.requires_openai_auth, true, "Keychain sign-in must not be masked when no auth.json exists");
  configureCodexApi({ ...options, restore: true });
  fs.writeFileSync(file, before);fs.writeFileSync(authFile, "invalid synthetic auth");
  assert.throws(() => configureCodexApi(options), { code: "ccdx_codex_config_invalid" });assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a native model choice does not block repair of the separately owned Codex auth section", t => {
  const home = localHome(t), directory = path.join(home, ".codex"), file = path.join(directory, "config.toml");fs.mkdirSync(directory);
  fs.writeFileSync(file, 'model = "original"\n');
  const options = { home, env: {}, baseUrl: "http://127.0.0.1:2026/v1", apiKey: "d".repeat(64), model: "gateway-default" };
  configureCodexApi(options);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('model = "gateway-default"', 'model = "user-chosen-model"'));
  const auth = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "synthetic-only" } });fs.writeFileSync(path.join(directory, "auth.json"), auth);
  assert.equal(configureCodexApi(options).state, "preserved");
  const result = parse(fs.readFileSync(file, "utf8"));assert.equal(result.model, "user-chosen-model");assert.equal(result.model_providers.ccdx_gateway.requires_openai_auth, true);
  assert.equal(fs.readFileSync(path.join(directory, "auth.json"), "utf8"), auth);
  const before = fs.readFileSync(file, "utf8");assert.equal(configureCodexApi({ ...options, restore: true }).state, "preserved");assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("upstream errors cannot echo the API key or leak vendor error bodies", async () => {
  const p = createApiProvider({ config: apiConfig, secrets: { get: async () => "synthetic-key-only" }, networkFactory: async () => ({ close() {}, fetch: async () => Response.json({ error: { message: "synthetic-key-only private vendor body" } }, { status: 403 }) }) });
  try { const response = await p.client.messages({ model: "any-message-model", messages: [] });assert.equal(response.status, 403);const text = await response.text();assert.equal(text.includes("synthetic-key-only"), false);assert.match(text, /ccdx_api_http_403/); } finally { p.close(); }
});

test("public snapshots and save inputs cannot mutate the live connection graph", async t => {
  const s = runtime(t), id = await save(s.runtime), before = fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8");
  const view = s.runtime.connections(), api = view.providers.find(p => p.id === id);
  api.models.length = 0;api.endpoints.responses = "https://other.test/responses";view.clients[0].allowed.length = 0;
  assert.equal(s.runtime.connections().providers.find(p => p.id === id).models.length, 2);
  const { id: omitted, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await s.runtime.manageConnections({ operation: "save_api", id, config, allowed: ["codex", "claude_app", "claude_code"] });
  config.models.length = 0;
  assert.equal(s.runtime.connections().providers.find(p => p.id === id).models.length, 2);
  assert.equal(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8").includes("other.test"), false);assert.ok(before.length > 0);
});

test("headless API keys can use an explicit environment reference without any credential utility", async t => {
  const external = "synthetic-env-key-only", s = runtime(t, { env: { CCDX_M365: "0", CCDX_TEST_API_KEY: external } });
  const config = { name: "Environment API", base_url: apiConfig.base_url, endpoints: { responses: apiConfig.endpoints.responses }, auth_header: "bearer",
    key_env: "CCDX_TEST_API_KEY", models: [{ id: "env-model", protocols: ["responses"] }] };
  const saved = await s.runtime.manageConnections({ operation: "save_api", config, allowed: ["codex"] });
  assert.equal(s.stored.values.size, 0);assert.equal(JSON.stringify(saved).includes(external), false);
  assert.equal(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }), "utf8").includes(external), false);
  const id = saved.providers.find(p => !p.builtin).id, c = saved.clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id });
  assert.equal((await s.runtime.current().client.responses({ model: "env-model", input: [] })).status, 200);
  assert.equal(s.calls[0].init.headers.Authorization, `Bearer ${external}`);
});

test("a missing environment key can be configured but cannot activate a client", async t => {
  const s = runtime(t), config = { name: "Missing", base_url: apiConfig.base_url, endpoints: { responses: apiConfig.endpoints.responses }, auth_header: "bearer",
    key_env: "CCDX_ABSENT_API_KEY", models: [{ id: "env-model", protocols: ["responses"] }] };
  const saved = await s.runtime.manageConnections({ operation: "save_api", config, allowed: ["codex"] }), api = saved.providers.find(p => !p.builtin), c = saved.clients.find(c => c.id === "codex");
  assert.equal(api.key_saved, false);
  await assert.rejects(s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: api.id }), { code: "ccdx_api_environment_key_missing" });
  assert.equal(s.runtime.selection().codex, "github");assert.equal(s.calls.length, 0);
});

test("conflicting external settings are preserved and a candidate key is rolled back", async t => {
  const s = runtime(t), id = await save(s.runtime), file = accessSettingsPath({ home: s.home, env: s.env });
  const next = readAccessSettings({ home: s.home, env: s.env });next.clients.codex.enabled = false;fs.writeFileSync(file, JSON.stringify(next));const bytes = fs.readFileSync(file);
  const { id: ignored, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await assert.rejects(s.runtime.manageConnections({ operation: "save_api", id, config, key: "replacement-synthetic-key", allowed: ["codex", "claude_app", "claude_code"] }), { code: "ccdx_connections_conflict" });
  assert.equal(fs.readFileSync(file).equals(bytes), true);assert.equal(s.stored.values.size, 1);assert.equal([...s.stored.values.values()][0], "synthetic-key-only");
});

test("Codex model selection survives repeated owned configuration updates and restores the original model", t => {
  const home = localHome(t), file = path.join(home, ".codex", "config.toml");fs.mkdirSync(path.dirname(file));fs.writeFileSync(file, 'model = "original"\n');
  const options = { home, env: {}, baseUrl: "http://127.0.0.1:2026/v1", apiKey: "d".repeat(64), model: "vendor/model" };
  configureCodexApi(options);const first = fs.statSync(file).mtimeMs;configureCodexApi(options);assert.equal(fs.statSync(file).mtimeMs, first);
  configureCodexApi({ ...options, model: "vendor/second" });configureCodexApi({ home, env: {}, restore: true });
  const config = parse(fs.readFileSync(file, "utf8"));assert.equal(config.model, "original");assert.equal(config.model_provider, undefined);assert.equal(config.model_providers?.ccdx_gateway, undefined);
});

test("Windows CurrentUser credential protection round-trips without storing the plaintext", { skip: process.platform !== "win32" }, async t => {
  const home = localHome(t), env = { ...process.env, XDG_CONFIG_HOME: path.join(home, ".config") }, store = createApiSecretStore({ home, env }), ref = "e".repeat(32), key = "ccdx-synthetic-roundtrip-only";
  await store.set(ref, key);store.close();assert.equal(await store.get(ref), key);
  const file = path.join(path.dirname(accessSettingsPath({ home, env })), "api-secrets", ref);assert.equal(fs.readFileSync(file, "utf8").includes(key), false);await store.remove(ref);assert.equal(fs.existsSync(file), false);store.close();
});

test("Claude App can rebuild a selected source after key rotation and retains only hashes", async t => {
  const s = runtime(t), id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === "claude_app");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id });
  const key = readClientGatewayKeys({ home: s.home, env: s.env }).claude_app, headers = { Authorization: `Bearer ${key}`, "x-conversation-id": "synthetic-session-only" };
  // IncomingMessage normalizes header names; use that same native shape here.
  headers.authorization = headers.Authorization;delete headers.Authorization;
  assert.equal((await invoke(s.runtime.handleClaude, { headers })).status, 200);
  const { id: omitted, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await s.runtime.manageConnections({ operation: "save_api", id, config, key: "rotated-synthetic-key", allowed: ["codex", "claude_app", "claude_code"] });
  const old = await invoke(s.runtime.handleClaude, { headers, body: { model: "any-message-model", messages: [{ role: "user", content: "synthetic" }, { role: "assistant", content: "old" }, { role: "user", content: "next" }], max_tokens: 4 } });
  assert.equal(old.status, 200);assert.equal(s.calls.length, 2);
  assert.equal((await invoke(s.runtime.handleClaude, { headers: { ...headers, "x-conversation-id": "fresh-session-only" } })).status, 200);
  const owners = fs.readFileSync(path.join(path.dirname(accessSettingsPath({ home: s.home, env: s.env })), "conversation-sources.json"), "utf8");
  for (const secret of ["synthetic-session-only", "fresh-session-only", "synthetic-key-only", "rotated-synthetic-key", "any-message-model"]) assert.equal(owners.includes(secret), false);
});

test("Claude Code retains its source guard across API key rotation", async t => {
  const s = runtime(t), id = await save(s.runtime), client = s.runtime.connections().clients.find(c => c.id === "claude_code");
  await s.runtime.manageConnections({ operation: "client", id: client.id, enabled: true, allowed: client.allowed, source: id });
  const headers = { authorization: `Bearer ${readClientGatewayKeys({ home: s.home, env: s.env }).claude_code}`, "x-conversation-id": "code-session" };
  assert.equal((await invoke(s.runtime.handleClaude, { headers })).status, 200);
  const { id: omitted, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await s.runtime.manageConnections({ operation: "save_api", id, config, key: "rotated-synthetic-key", allowed: ["codex", "claude_app", "claude_code"] });
  assert.equal((await invoke(s.runtime.handleClaude, { headers, body: { model: "any-message-model", messages: [{ role: "user", content: "synthetic" }, { role: "assistant", content: "old" }, { role: "user", content: "next" }], max_tokens: 4 } })).status, 409);
  assert.equal(s.calls.length, 1);
});

test("API worker recovery is deferred to a later request and never replays a failed call", async () => {
  let created = 0, requests = 0, healthy = true;
  const provider = createApiProvider({ config: apiConfig, secrets: { get: async () => "synthetic-key-only" }, networkFactory: async () => {
    const first = ++created === 1;return { healthy: () => !first || healthy, close() {}, async fetch() { requests++;if (first) { healthy = false;throw Error("worker ended"); }return Response.json({ ok: true }); } };
  } });
  try { await assert.rejects(provider.client.messages({ model: "any-message-model", messages: [] }), { code: "ccdx_api_network_unavailable" });assert.equal(requests, 1);
    assert.equal((await provider.client.messages({ model: "any-message-model", messages: [] })).status, 200);assert.equal(created, 2);assert.equal(requests, 2);
  } finally { provider.close(); }
});

test("API transport errors preserve only bounded diagnostic fields without exposing upstream secrets", async () => {
  const cause = Object.assign(new Error("https://private.test synthetic-key-only private prompt"), { code: "ECONNRESET",
    transport: { code: "ECONNRESET", phase: "tls", reused_socket: true, hostname: "private.test", key: "synthetic-key-only" } });
  const provider = createApiProvider({ config: apiConfig, secrets: { get: async () => "synthetic-key-only" },
    networkFactory: async () => ({ close() {}, fetch: async () => { throw cause; } }) });
  try {
    await assert.rejects(provider.client.messages({ model: "any-message-model", messages: [] }), error => {
      assert.equal(error.code, "ccdx_api_network_unavailable");assert.equal(error.cause, cause);
      assert.deepEqual(error.transport, { code: "ECONNRESET", phase: "tls", reused_socket: true });
      const json = JSON.stringify(error.jsonBody);assert.equal(json.includes("private"), false);assert.equal(json.includes("synthetic-key-only"), false);return true;
    });
  } finally { provider.close(); }
});

test("unrecognized transport codes and phases cannot carry arbitrary diagnostic content", () => {
  assert.deepEqual(transportErrorDetails({ code: "synthetic-private-key", message: "private prompt", transport: { code: "synthetic-private-key", phase: "https://private.test", reused_socket: "private" } }),
    { code: "unknown", phase: "unknown", reused_socket: null });
  assert.equal(transportErrorDetails({ code: "HPE_INVALID_CONSTANT" }).code, "HPE_INVALID_CONSTANT");
});

test("catalog and display edits refresh metadata without changing existing Responses history identity", () => {
  const initial = { ...structuredClone(apiConfig), endpoints: { responses: apiConfig.endpoints.responses }, models: apiConfig.models.filter(m => m.protocols.includes("responses")) };
  const updated = { ...structuredClone(initial), name: "Renamed", endpoints: { ...initial.endpoints, messages: apiConfig.endpoints.messages },
    models: [...initial.models, { id: "new-message-model", protocols: ["messages"] }] };
  const a = createApiProvider({ config: initial, secrets: {} }), b = createApiProvider({ config: updated, secrets: {} });
  try { assert.equal(a.profileId(), b.profileId());assert.notEqual(a.registry.generation, b.registry.generation);assert.notEqual(a.profileId("messages"), b.profileId("messages")); }
  finally { a.close();b.close(); }
});

test("new requests cannot retain an old credential after its last pinned request finishes", async t => {
  const s = runtime(t), id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: c.id, source: id, enabled: true, allowed: c.allowed });
  const old = s.runtime.current(), finishOld = s.runtime.track(old), oldRef = [...s.stored.values.keys()][0];
  const { id: ignored, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await s.runtime.manageConnections({ operation: "save_api", id, config, key: "new-synthetic-credential", allowed: ["codex", "claude_app", "claude_code"] });
  const finishNew = s.runtime.track(s.runtime.current());assert.equal(s.stored.values.has(oldRef), true);finishOld();
  await Promise.resolve();assert.equal(s.stored.values.has(oldRef), false);assert.equal(s.stored.values.size, 1);finishNew();
});

test("rotated credentials remain available until every pinned request has finished", async t => {
  const s = runtime(t), id = await save(s.runtime), client = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: client.id, source: id, enabled: true, allowed: client.allowed });
  const old = s.runtime.current(), close = old.close;let closes = 0;
  old.close = () => { closes++;return close.call(old); };
  const first = s.runtime.track(old), second = s.runtime.track(old), oldRef = [...s.stored.values.keys()][0];
  const { id: ignored, enabled, secret_ref, ...config } = structuredClone(apiConfig);
  await s.runtime.manageConnections({ operation: "save_api", id, config, key: "rotated-synthetic-key", allowed: ["codex", "claude_app", "claude_code"] });
  assert.notEqual(s.runtime.current(), old);assert.equal(s.stored.values.has(oldRef), true);assert.equal(closes, 0);
  second();second();await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.stored.values.has(oldRef), true);assert.equal(closes, 0);
  assert.equal((await old.client.responses({ model: "custom/response", input: [] })).status, 200);
  first();await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.stored.values.has(oldRef), false);assert.equal(s.stored.values.size, 1);assert.equal(closes, 1);
});

test("the full declared source/model capacity reloads while live status stays compact", t => {
  const home = localHome(t), graph = defaultAccessSettings();graph.providers.m365 = false;graph.clients.codex.source = "github";
  graph.apis = Array.from({ length: 16 }, (_, index) => ({ ...structuredClone(apiConfig), id: "api_bulk_" + index, name: "Bulk " + index,
    models: Array.from({ length: 500 }, (_, model) => ({ id: `vendor-${index}/${model}-` + "x".repeat(130), protocols: ["messages", "responses"] })) }));
  updateAccessSettings(() => graph, { home, env: {} });assert.equal(readAccessSettings({ home, env: {} }).apis[15].models.length, 500);
  const r = createProviderRuntime({ home, env: { CCDX_M365: "0" }, githubClient: {}, githubRegistry: { models: { data: [] } }, secretStore: secrets(), createApi: () => assert.fail("status must not construct a provider transport") });
  t.after(() => r.close());const state = r.snapshot(), text = JSON.stringify(state);assert.ok(Buffer.byteLength(text) < 20000);assert.equal(text.includes("vendor-15/499"), false);
  assert.equal(state.connections.providers.find(p => p.id === "api_bulk_15").model_count, 500);
});


test("saving model selections cannot remove models used by an active client", async t => {
  for (const client of ["claude_app", "codex"]) {
    const s = runtime(t), id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === client);
    await s.runtime.manageConnections({ operation: "client", id: client, enabled: true, allowed: c.allowed, source: id });
    const before = fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }));
    const { id: omitted, enabled, secret_ref, ...config } = structuredClone(apiConfig);
    config.models = client === "claude_app" ? config.models.filter(model => !model.protocols.includes("messages")) : [...config.models.filter(model => !model.protocols.includes("responses")), { id: "replacement-response", protocols: ["responses"] }];
    await assert.rejects(s.runtime.manageConnections({ operation: "save_api", id, config, allowed: ["codex", "claude_app", "claude_code"] }), { code: "ccdx_api_model_unavailable" });
    assert.equal(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env })).equals(before), true);
  }
});

test("automatic catalog refresh preserves bindings, native sign-in, manual overrides and active snapshots", async t => {
  let clock = Date.now(), output = 16000, failure = false, reads = 0, closes = 0;
  const s = runtime(t, { now: () => clock, createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() { closes++; }, async fetch(_url, init) {
    if (init.body) return Response.json(JSON.parse(init.body));
    reads++;if (failure) return Response.json({ secret: "not-public" }, { status: 403 });
    return Response.json({ data: [{ id: "any-message-model", type: "model", max_input_tokens: 128000, max_tokens: output, capabilities: {
      thinking: { supported: true }, effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } },
    } }] });
  } }) }) });
  const auth = path.join(s.home, ".codex", "auth.json");fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(auth, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "synthetic-native-sign-in", refresh_token: "synthetic-refresh" } }));
  const authBytes = fs.readFileSync(auth), id = await save(s.runtime);
  assert.equal(reads, 1);const c = s.runtime.connections().clients.find(c => c.id === "claude_app");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, deployments: [{ source: id, model: "any-message-model" }] });
  const before = s.runtime.connections().clients.find(c => c.id === "claude_app"), old = s.runtime.source(id), finish = s.runtime.track(old);
  const oldCloses = closes;
  const api = readAccessSettings({ home: s.home, env: s.env }).apis.find(api => api.id === id);
  assert.equal(api.models[0].metadata.protocols.messages.max_output_tokens, 16000);
  await Promise.all(Array.from({ length: 12 }, () => s.runtime.refresh()));assert.equal(reads, 1);
  clock += 31 * 60000;output = 8000;await s.runtime.refresh();assert.equal(reads, 2);
  const current = s.runtime.connections().clients.find(c => c.id === "claude_app");
  assert.deepEqual(current.deployments, before.deployments);assert.equal(current.default_model, before.default_model);
  assert.equal(current.model_plan.models[0].capability.values.max_output_tokens, 8000);
  assert.equal(s.configured.at(-1).models[0].capability.values.max_output_tokens, 8000);
  assert.equal((await (await old.client.messages({ model: "any-message-model", max_tokens: 30000 })).json()).max_tokens, 16000);
  assert.equal(closes, oldCloses, "Active source still owns its transport");finish();assert.equal(closes, oldCloses + 1);
  const saved = fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env }));
  clock += 31 * 60000;failure = true;await s.runtime.refresh();await s.runtime.refresh();assert.equal(reads, 3);
  assert.equal(s.runtime.connections().providers.find(p => p.id === id).discovery.state, "stale");
  assert.ok(fs.readFileSync(accessSettingsPath({ home: s.home, env: s.env })).equals(saved));assert.ok(fs.readFileSync(auth).equals(authBytes));
  assert.equal(JSON.stringify(s.runtime.connections()).includes("not-public"), false);
});

test("environment-key changes create isolated profiles while existing requests retain the old key", async t => {
  const env = { CCDX_M365: "0", TEST_GATEWAY_KEY: "first-synthetic-key" }, seen = [];
  const s = runtime(t, { env, createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, async fetch(_url, init) {
    seen.push(init.headers.Authorization);return Response.json(init.body ? JSON.parse(init.body) : { data: [] });
  } }) }) });
  const { id: ignored, enabled, secret_ref, ...config } = structuredClone(apiConfig);config.key_env = "TEST_GATEWAY_KEY";
  const id = await save(s.runtime, { config, key: undefined }), old = s.runtime.source(id), finish = s.runtime.track(old);
  env.TEST_GATEWAY_KEY = "second-synthetic-key";const current = s.runtime.source(id);
  assert.notEqual(current.profileId(), old.profileId());
  await old.client.responses({ model: "custom/response", input: "synthetic" });await current.client.responses({ model: "custom/response", input: "synthetic" });
  assert.deepEqual(seen.slice(-2), ["Bearer first-synthetic-key", "Bearer second-synthetic-key"]);finish();
});

test("legacy single-source Codex review choices use refreshed capability evidence", async t => {
  const s = runtime(t, { createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, async fetch() {
    return Response.json({ data: [{ id: "custom/response", capabilities: { supports: { reasoning_effort: ["low", "high"] } } }] });
  } }) }) });
  const id = await save(s.runtime), c = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client", id: c.id, enabled: true, allowed: c.allowed, source: id, auto_review_effort: "high" });
  assert.equal(s.runtime.providerPreference(id).auto_review_effort, "high");
  assert.deepEqual(s.runtime.dashboardCatalog({ provider: id }).models.find(m => m.id === "custom/response").auto_review_efforts, ["low", "high"]);
});

test('maintenance startup cannot call client writers or publish background API discovery', async t => {
 let preserving=false,writes=0;
 const s=runtime(t,{preserveClientConfiguration:()=>preserving,configureCodex:()=>{writes++;return {state:'configured'};}});
 await save(s.runtime);const before=writes;preserving=true;
 await s.runtime.syncClients();await s.runtime.start();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(writes,before);assert.equal(s.calls.length,0);
 preserving=false;await s.runtime.syncClients(['codex']);assert.ok(writes>before);
});
test('private cached keys hand off only to their unchanged allowed reference set', async () => {
 const ref='e'.repeat(32),other='d'.repeat(32),key='synthetic-private-key';
 const store=createApiSecretStore({platform:'darwin',env:{},run:async()=>key});await store.get(ref);await store.get(other);
 const state=store.exportState([ref]);assert.deepEqual(state,[[ref,key]]);
 const restored=createApiSecretStore({platform:'darwin',env:{},run:async()=>{throw Error('vault should not be read');}});
 restored.importState(state,[ref]);assert.equal(await restored.get(ref),key);
 assert.throws(()=>restored.importState([[other,key]],[ref]));assert.equal(await restored.get(ref),key);store.close();restored.close();
});

test("unchanged graph saves preserve timestamps and v1 migration keeps the original bytes", t => {
  const home = localHome(t), options = { home, env: {} }, file = accessSettingsPath(options);
  const original = defaultAccessSettings();original.version = 1;
  original.clients.codex.source = "github";original.clients.codex.model = "kept-model";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = JSON.stringify(original, null, 2).replaceAll("\n", "\r\n") + "\r\n";
  fs.writeFileSync(file, bytes);const stamp = new Date("2020-01-02T03:04:05Z");fs.utimesSync(file, stamp, stamp);
  assert.equal(readAccessSettings(options).version, 2);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);assert.equal(fs.statSync(file).mtimeMs, stamp.getTime());
  updateAccessSettings(value => value, options);
  assert.equal(fs.readFileSync(file + ".v1-backup", "utf8"), bytes);
  assert.equal(readAccessSettings(options).clients.codex.model, "kept-model");
  const saved = fs.readFileSync(file);fs.utimesSync(file, stamp, stamp);const mode = fs.statSync(file).mode;
  updateAccessSettings(value => value, options);
  assert.deepEqual(fs.readFileSync(file), saved);assert.equal(fs.statSync(file).mtimeMs, stamp.getTime());assert.equal(fs.statSync(file).mode, mode);
});

test("restart inherits account material, gateway keys, model choices and uses saved capabilities", async t => {
  const values = new Map(), store = { get: async ref => { assert.ok(values.has(ref));return values.get(ref); }, set: async (ref, key) => { values.set(ref, key); }, remove: async ref => values.delete(ref), close() {} };
  const s = runtime(t, { secretStore: store, githubRegistry: { models: { data: [{ id: "native-one", supported_endpoints: ["/responses"] }] } }, prepareHome(home) {
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex/auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"synthetic-only","refresh_token":"synthetic-refresh"}}');
    fs.writeFileSync(path.join(home, ".codex/config.toml"), 'model = "native-one"\ncustom_user_option = "keep-me"\n');
  } });
  const auth = path.join(s.home, ".codex/auth.json"), authBytes = fs.readFileSync(auth), authTime = fs.statSync(auth).mtimeMs;
  const config = structuredClone(apiConfig);config.models[1].capabilities = { context_window: 65536, max_output_tokens: 512, reasoning_efforts: ["low", "high"], reasoning_format: "responses" };
  delete config.id;delete config.enabled;delete config.secret_ref;
  const created = await s.runtime.manageConnections({ operation: "save_api", config, key: "synthetic-persisted-key", allowed: ["codex", "claude_app"] });
  const id = created.providers.find(p => !p.builtin).id;await s.runtime.manageConnections({ operation: "discover", id });
  const choose = (clientId, model) => s.runtime.manageConnections({ operation: "client", id: clientId, enabled: true, allowed: [id], source: id, deployments: [{ source: id, model }], default_model: deploymentModelId(id, model), auto_sync: false });
  await choose("codex", "custom/response");await choose("claude_app", "any-message-model");
  const before = readAccessSettings({ home: s.home, env: s.env });
  const keys = readClientGatewayKeys({ home: s.home, env: s.env });const profile = s.runtime.source(id).profileId("responses");
  const configBytes = fs.readFileSync(path.join(s.home, ".codex/config.toml"));
  const file = accessSettingsPath({ home: s.home, env: s.env }), stamp = new Date("2020-01-02T03:04:05Z");fs.utimesSync(file, stamp, stamp);
  const binding = s.runtime.connections().clients.find(c => c.id === "codex");
  await s.runtime.manageConnections({ operation: "client_state", id: "codex", enabled: true, client_revision: binding.revision });
  assert.equal(fs.statSync(file).mtimeMs, stamp.getTime(), "An unchanged access save must not rewrite the graph");
  await s.runtime.close();
  const reload = runtime(t, { home: s.home, env: s.env, secretStore: store, githubRegistry: { models: { data: [{ id: "native-one", supported_endpoints: ["/responses"] }] } } });
  const state = reload.runtime.connections();
  assert.deepEqual(readAccessSettings({ home: s.home, env: s.env }), before);
  assert.deepEqual(readClientGatewayKeys({ home: s.home, env: s.env }), keys);
  assert.equal(reload.runtime.source(id).profileId("responses"), profile);
  assert.deepEqual(fs.readFileSync(auth), authBytes);assert.equal(fs.statSync(auth).mtimeMs, authTime);
  assert.deepEqual(fs.readFileSync(path.join(s.home, ".codex/config.toml")), configBytes);
  const selected = state.clients.find(c => c.id === "codex");assert.equal(selected.auto_sync, false);
  assert.deepEqual(selected.deployments, before.clients.codex.deployments);assert.equal(selected.default_model, before.clients.codex.default_model);
  const target = reload.runtime.current({ headers: { authorization: `Bearer ${keys.codex}` } });
  await target.client.responses({ model: "custom/response", input: "synthetic inheritance check", reasoning: { effort: "high" }, max_output_tokens: 4096 });
  const sent = JSON.parse(reload.calls[0].init.body);
  assert.equal(sent.model, "custom/response");assert.equal(sent.reasoning.effort, "high");assert.equal(sent.max_output_tokens, 512);
  assert.equal(new Headers(reload.calls[0].init.headers).get("authorization"), "Bearer synthetic-persisted-key");
  assert.deepEqual(fs.readFileSync(auth), authBytes);assert.equal(values.size, 1);
});

test("failed catalog discovery leaves the saved provider's generation cooldown untouched", async t => {
  const calls = [];
  const provider = createApiProvider({ config: apiConfig, secrets: { get: async () => "fixture-key" },
    networkFactory: async () => ({ close() {}, async fetch(_url, init) {
      calls.push(init.method);
      return init.method === "GET" ? Response.json({}, { status: 503, headers: { "Retry-After": "9" } }) : Response.json({ output: [] });
    } }) });
  t.after(() => provider.close());
  const before = provider.health();
  for (let i = 0; i < 2; i++) await assert.rejects(provider.discover(), { code: "ccdx_api_catalog_http_503", retryAfterMs: 9000 });
  assert.deepEqual(provider.health(), before);
  const response = await provider.client.responses({ model: "custom/response", input: "fixture" });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls, ["GET", "GET", "POST"]);
});

test("connection management serializes account actions through enqueue alongside switch actions", async () => {
  const { createConnectionManagement } = await import("../src/connection-management.mjs");
  const events = [];
  let queue = Promise.resolve();
  const enqueue = fn => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const management = createConnectionManagement({
    isManaged: () => false,
    binding: () => ({}),
    enqueue,
    legacy: {
      async action(input) {
        events.push(`start:${input.action}`);
        if (input.action === "account") { entered.resolve(); await release.promise; }
        events.push(`end:${input.action}`);
        return { ok: true };
      },
    },
  });
  const first = management.action({ action: "account", account: "acct-1" });
  await entered.promise;
  const second = management.action({ action: "switch", provider: "github" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["start:account"]);
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["start:account", "end:account", "start:switch", "end:switch"]);
});

test("unchanged Claude App contract refresh preserves cached gateway handler and token-count 404 cache", async t => {
  const efforts = ["low", "medium", "high", "max"];
  let contract = {
    status: "verified",
    fingerprint: "fp-stable-count-cache",
    installation: "build-stable",
    app_version: "19.0.0",
    fields: { models: true, discovery: true, behaves_as: true, effort_cap: true },
    profiles: [{ model: "claude-opus-4-7", efforts }],
  };
  let countUpstreamCalls = 0;
  const s = runtime(t, {
    inspectAppContract: async () => structuredClone(contract),
    createApi: options => {
      const provider = createApiProvider({
        ...options,
        networkFactory: async () => ({
          close() {},
          async fetch(url, init) {
            if (!init.body) return Response.json({ data: [{ id: "any-message-model" }] });
            if (String(url).includes("/count_tokens")) {
              countUpstreamCalls++;
              return Response.json({ error: { type: "not_found_error", message: "not supported" } }, { status: 404 });
            }
            return Response.json({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] });
          },
        }),
      });
      provider.coordinateMessagesCounts = true;
      const originalMessages = provider.client.messages;
      provider.client.messages = (body, callOptions = {}) => {
        if (callOptions.countTokens) {
          countUpstreamCalls++;
          return Promise.resolve(Response.json({ error: { type: "not_found_error", message: "not supported" } }, { status: 404 }));
        }
        return originalMessages(body, callOptions);
      };
      return provider;
    },
  });
  const id = await save(s.runtime);
  await s.runtime.manageConnections({
    operation: "client",
    id: "claude_app",
    enabled: true,
    allowed: [id],
    deployments: [{ source: id, model: "any-message-model" }],
    auto_sync: false,
  });
  const keys = readClientGatewayKeys({ home: s.home, env: s.env });
  const countRequest = () => invoke(s.runtime.handleClaude, {
    method: "POST",
    url: "/v1/messages/count_tokens",
    headers: { "x-api-key": keys.claude_app, "content-type": "application/json" },
    body: { model: "any-message-model", messages: [{ role: "user", content: "hello" }] },
  });

  const first = await countRequest();
  assert.equal(first.status, 404);
  assert.equal(countUpstreamCalls, 1);

  // Periodic desktop inspection returns a freshly cloned object with identical contract content.
  await s.runtime.refreshClientCapabilities({ force: true });

  // Cached handler and its 60s count_tokens unsupported cache must remain intact (no second upstream probe).
  const second = await countRequest();
  assert.equal(second.status, 404);
  assert.equal(countUpstreamCalls, 1);

  // A real contract change must still rebuild the cached handler.
  contract = {
    ...contract,
    fingerprint: "fp-next-count-cache",
    installation: "build-next",
    profiles: [{ model: "claude-opus-4-8", efforts }],
  };
  await s.runtime.refreshClientCapabilities({ force: true });
  const third = await countRequest();
  assert.equal(third.status, 404);
  assert.equal(countUpstreamCalls, 2);
});

test("access settings and gateway keys accept leading UTF-8 BOM and preserve v1 backup bytes verbatim", t => {
  const home = localHome(t), options = { home, env: {} }, file = accessSettingsPath(options);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const v1 = defaultAccessSettings();
  v1.version = 1;
  v1.clients.codex.source = "github";
  v1.clients.codex.model = "kept-bom-model";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rawV1 = Buffer.concat([bom, Buffer.from(JSON.stringify(v1, null, 2).replaceAll("\n", "\r\n") + "\r\n", "utf8")]);
  fs.writeFileSync(file, rawV1);

  const read = createAccessSettingsReader(options);
  const migrated = read();
  assert.equal(migrated.version, 2);
  assert.equal(migrated.clients.codex.model, "kept-bom-model");
  assert.deepEqual(fs.readFileSync(file), rawV1);

  updateAccessSettings(value => value, options);
  const backup = fs.readFileSync(file + ".v1-backup");
  assert.deepEqual(backup, rawV1);
  assert.deepEqual([...backup.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(readAccessSettings(options).clients.codex.model, "kept-bom-model");

  updateAccessSettings(value => ({ ...value, claude_private_keys: true }), options);
  assert.deepEqual(fs.readFileSync(file + ".v1-backup"), rawV1);

  const malformed = Buffer.concat([bom, Buffer.from("{broken", "utf8")]);
  fs.writeFileSync(file, malformed);
  assert.throws(() => readAccessSettings(options), { code: "ccdx_connections_invalid" });
  assert.deepEqual(fs.readFileSync(file), malformed);

  const keysFile = path.join(path.dirname(file), "client-gateway-keys.json");
  const expectedKeys = { codex: "1".repeat(64), claude_app: "2".repeat(64), claude_code: "3".repeat(64) };
  fs.writeFileSync(keysFile, Buffer.concat([bom, Buffer.from(JSON.stringify(expectedKeys), "utf8")]));
  assert.deepEqual(readClientGatewayKeys({ ...options, create: false }), expectedKeys);
  assert.deepEqual(readClientGatewayKeys(options), expectedKeys);
  fs.writeFileSync(keysFile, malformed);
  assert.throws(() => readClientGatewayKeys({ ...options, create: false }), SyntaxError);
  assert.throws(() => readClientGatewayKeys(options), { code: "ccdx_client_keys_invalid" });
  assert.deepEqual(fs.readFileSync(keysFile), malformed);
});
