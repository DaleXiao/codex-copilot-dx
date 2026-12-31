import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createServiceControl } from "../src/service-control.mjs";
import { readUserSettings, writeServicePreference } from "../src/user-settings.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import { invokeAdapter, invokeAdapterRequest } from "../test-support/adapter.mjs";
import { controlPrediction } from "../src/prediction-control.mjs";
import { handlePredictionOperation } from "../src/prediction-operations.mjs";
import { parseCodexToml } from "../src/config-toml.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";

function fixture(t, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-control-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let active = true;const themes = [], actions = [];
  const control = createServiceControl({ home, env, readImages: () => ({ api_key: "NEVER_EXPOSE" }), readPrediction: () => ({ enabled: true }),
    predictionControl: (operation, options) => controlPrediction(operation, { ...options, nativeOperation: handlePredictionOperation,
      platform: "darwin", exec() { throw Object.assign(new Error("fixture App closed"), { status: 1 }); } }),
    terminal: { apply: value => themes.push(value) }, clientIntegration: { snapshot: () => ({ prediction: { bridge: "running", active } }),
      setPredictionActive: value => { active = value; }, fix: async () => {} },
    providerRuntime: { snapshot: () => ({ codex_provider: "github", m365: { state: "ready" } }), action: async input => actions.push(input) } });
  return { control, home, env, themes, actions };
}
test("settings apply live flags while preserving configuration and report effective state", async t => {
  const f = fixture(t);const data = await f.control.action({ action: "preference", key: "prediction_enabled", value: false });
  assert.equal(data.saved.prediction_enabled, false);assert.equal(data.effective.prediction_enabled.value, false);
  assert.equal(data.effective.prediction_enabled.configured, true);
  assert.equal(readUserSettings(f).prediction_enabled, false);
  const image = await f.control.action({ action: "preference", key: "image_enabled", value: false });
  assert.equal(image.effective.image_enabled.configured, true);assert.equal(image.effective.image_enabled.value, false);
  assert.doesNotMatch(JSON.stringify(image), /NEVER_EXPOSE/);
  await f.control.action({ action: "animation", theme: "twin" });assert.equal(f.themes.at(-1).theme, "twin");
});
test("shared request-body setting is bounded, applies on next startup and honors the environment", async t => {
  const f = fixture(t), MIB = 1048576;
  const active = createAdapterHandler({ env: f.env, dashboardOptions: { home: f.home, serviceControl: f.control } });t.after(() => active.cleanup());
  const before = f.control.snapshot();
  assert.deepEqual(before.inflight_body, { bytes: 32 * MIB, mib: 32, source: "default" });
  assert.equal(active.snapshot().admission.maxBytes, 32 * MIB);
  for (const mib of [undefined, "64", 31, 129, 64.5]) await assert.rejects(f.control.action({ action: "inflight_body_limit", mib }), { code: "ccdx_inflight_limit_invalid" });
  assert.deepEqual(readUserSettings(f), {});
  writeServicePreference("open_webui", false, f);
  const result = await f.control.action({ action: "inflight_body_limit", mib: 64 });
  assert.equal(result.inflight_body.bytes, 64 * MIB);assert.deepEqual(result.decoded_body,before.decoded_body);
  assert.equal(active.snapshot().admission.maxBytes, 32 * MIB, "settings never resize the running gate");
  const next = createAdapterHandler({ env:f.env, dashboardOptions:{ home:f.home } });t.after(() => next.cleanup());
  assert.equal(next.snapshot().admission.maxBytes, 64 * MIB);
  assert.equal(readUserSettings(f).open_webui,false);
  const override = createServiceControl({ home: f.home, env:{ CCDX_MAX_INFLIGHT_BODY_BYTES:String(96*MIB) } });
  assert.deepEqual(override.snapshot().inflight_body,{ bytes:96*MIB, source:"environment" });
  await assert.rejects(override.action({ action:"inflight_body_limit",mib:64 }),{ code:"ccdx_inflight_limit_environment" });
  assert.equal((await f.control.action({ action:"inflight_body_limit",mib:null })).inflight_body.bytes,32*MIB);
});

test("Copilot outbound request limit is bounded, applies immediately without restart and honors the environment", async t => {
  const f = fixture(t), MIB = 1048576;
  const active = createAdapterHandler({ env: f.env, dashboardOptions: { home: f.home, serviceControl: f.control } });t.after(() => active.cleanup());
  const before = f.control.snapshot();
  assert.deepEqual(before.upstream_body, { bytes: 30 * MIB, mib: 30, source: "default" });
  assert.equal(active.snapshot().limits.max_upstream_body_bytes, 30 * MIB);
  for (const mib of [undefined, "30", 7, 65, 30.5]) {
    await assert.rejects(f.control.action({ action: "upstream_body_limit", mib }), { code: "ccdx_upstream_limit_invalid", statusCode: 400 });
  }
  assert.deepEqual(readUserSettings(f), {});
  writeServicePreference("open_webui", false, f);
  const result = await f.control.action({ action: "upstream_body_limit", mib: 48 });
  assert.deepEqual(result.upstream_body, { bytes: 48 * MIB, mib: 48, source: "settings" });
  assert.deepEqual(result.decoded_body, before.decoded_body);
  assert.deepEqual(result.inflight_body, before.inflight_body);
  assert.equal(active.snapshot().limits.max_upstream_body_bytes, 48 * MIB, "Copilot outbound limit hot-reloads on the running adapter");
  assert.equal(readUserSettings(f).open_webui, false);
  const override = createServiceControl({ home: f.home, env: { CCDX_MAX_UPSTREAM_BODY_BYTES: String(40 * MIB) } });
  assert.deepEqual(override.snapshot().upstream_body, { bytes: 40 * MIB, source: "environment" });
  await assert.rejects(override.action({ action: "upstream_body_limit", mib: 48 }), { code: "ccdx_upstream_limit_environment", statusCode: 409 });
  const reset = await f.control.action({ action: "upstream_body_limit", mib: null });
  assert.deepEqual(reset.upstream_body, { bytes: 30 * MIB, mib: 30, source: "default" });
  assert.equal(active.snapshot().limits.max_upstream_body_bytes, 30 * MIB);
});

test("Codex compressed request limit is bounded, applies immediately without restart and honors the environment", async t => {
  const f = fixture(t), MIB = 1048576;
  const active = createAdapterHandler({ env: f.env, dashboardOptions: { home: f.home, serviceControl: f.control } });t.after(() => active.cleanup());
  const before = f.control.snapshot();
  assert.deepEqual(before.codex_raw_body, { bytes: 64 * MIB, mib: 64, source: "default" });
  assert.equal(active.snapshot().limits.max_codex_raw_body_bytes, 64 * MIB);
  for (const mib of [undefined, "64", 63, 257, 128.5]) {
    await assert.rejects(f.control.action({ action: "codex_raw_body_limit", mib }), { code: "ccdx_codex_raw_limit_invalid", statusCode: 400 });
  }
  assert.deepEqual(readUserSettings(f), {});
  writeServicePreference("open_webui", false, f);
  const result = await f.control.action({ action: "codex_raw_body_limit", mib: 128 });
  assert.deepEqual(result.codex_raw_body, { bytes: 128 * MIB, mib: 128, source: "settings" });
  assert.deepEqual(result.decoded_body, before.decoded_body);
  assert.deepEqual(result.inflight_body, before.inflight_body);
  assert.deepEqual(result.upstream_body, before.upstream_body);
  assert.equal(active.snapshot().limits.max_codex_raw_body_bytes, 128 * MIB, "Codex compressed limit hot-reloads on the running adapter");
  assert.equal(readUserSettings(f).open_webui, false);
  const override = createServiceControl({ home: f.home, env: { CCDX_MAX_BODY_BYTES: String(96 * MIB) } });
  assert.deepEqual(override.snapshot().codex_raw_body, { bytes: 96 * MIB, source: "environment" });
  await assert.rejects(override.action({ action: "codex_raw_body_limit", mib: 128 }), { code: "ccdx_codex_raw_limit_environment", statusCode: 409 });
  const reset = await f.control.action({ action: "codex_raw_body_limit", mib: null });
  assert.deepEqual(reset.codex_raw_body, { bytes: 64 * MIB, mib: 64, source: "default" });
  assert.equal(active.snapshot().limits.max_codex_raw_body_bytes, 64 * MIB);
});

test("invalid controls and environment overrides do not silently mutate runtime", async t => {
  const f = fixture(t, { CCDX_TERMINAL_ANIMATION: "0", CCDX_M365: "0", CCDX_RESPONSE_HISTORY_MAX_BYTES: "67108864" });
  assert.equal(f.control.snapshot().effective.terminal_animation_enabled.locked, true);
  for (const input of [{ action: "preference", key: "unknown", value: true }, { action: "preference", key: "image_enabled", value: "yes" },
    { action: "animation", theme: "invalid" }, { action: "preference", key: "open_webui", value: false, extra: true },
    { action: "provider", operation: "on" }, { action: "history_limit", mib: 128 }]) await assert.rejects(f.control.action(input));
  assert.deepEqual(readUserSettings(f), {});assert.equal(f.actions.length, 0);
});
test("settings browser API requires loopback, a same-origin write, bounded JSON and a strict action", async t => {
  const f = fixture(t), options = { dashboardOptions: { serviceControl: f.control, env: {}, home: f.home } };
  const headers = { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1", origin: "http://127.0.0.1:2026" };
  const body = { action: "preference", key: "open_webui", value: false };
  const result = await invokeAdapter(options, { url: "/_ccdx/ui/settings", headers, body });assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).saved.open_webui, false);
  for (const patch of [{ origin: "https://evil.invalid" }, { host: "evil.invalid" }, { "x-ccdx-dashboard": "0" }, { origin: "null" }]) {
    const denied = await invokeAdapter(options, { url: "/_ccdx/ui/settings", headers: { ...headers, ...patch }, body });assert.equal(denied.status, 403);
  }
  const invalid = await invokeAdapter(options, { url: "/_ccdx/ui/settings", headers, body: { ...body, value: "false" } });assert.equal(invalid.status, 400);
});

test("the Codex Visualize switch persists and takes effect on the running gateway", async t => {
  const { home, env, control } = fixture(t);
  const rule = /默认直接交付可操作的内联控件/;
  const input = [
    { type: "message", role: "developer", content: "- visualize: Interactive visuals (/skills/visualize/SKILL.md)" },
    { type: "message", role: "user", content: "Try a few guest counts." },
  ];
  const received = [];
  const handler = createAdapterHandler({
    env, dashboardOptions: { home, serviceControl: control },
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async body => {
      received.push(body.input[0].content);
      return Response.json({ id: `resp_visualize_preference_${received.length}`, status: "completed", output: [] });
    },
  });
  t.after(() => handler.cleanup());
  const host = "127.0.0.1:2026";
  async function post(url, body, headers = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url, method: "POST", headers: { host, "content-type": "application/json", ...headers }, socket: { remoteAddress: "127.0.0.1" } });
    const response = await invokeAdapterRequest({}, req, handler);
    assert.equal(response.status, 200, response.text);
    return JSON.parse(response.text);
  }
  const generate = () => post("/v1/responses", { model: "gpt-6.2-sol", input }, { originator: "codex_desktop" });
  const set = value => post("/_ccdx/ui/settings", { action: "preference", key: "codex_visualize_enabled", value },
    { origin: `http://${host}`, "x-ccdx-dashboard": "1" });
  assert.equal(control.snapshot().effective.codex_visualize_enabled.value, false);
  await generate();
  assert.doesNotMatch(received.at(-1), rule);
  assert.equal((await set(true)).effective.codex_visualize_enabled.value, true);
  await generate();
  assert.match(received.at(-1), rule);
  assert.equal(readUserSettings({ home, env }).codex_visualize_enabled, true);
  assert.equal((await set(false)).effective.codex_visualize_enabled.value, false);
  await generate();
  assert.doesNotMatch(received.at(-1), rule);
  const restarted = createServiceControl({ home, env: { ...env, CCDX_CODEX_VISUALIZE: "1" } });
  assert.equal(restarted.codexVisualizeEnabled(), false, "Saved off wins over the launch default");
});

test("the WebUI keeps CCUI off by default, registers Codex on enable, and blocks new panels on disable", async t => {
  const { home, env } = fixture(t);
  const config = path.join(home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const original = 'model = "gpt-6.2-sol" # Keep this comment\n\n[mcp_servers.other]\ncommand = "other"\n';
  fs.writeFileSync(config, original);
  writeServicePreference("codex_visualize_enabled", true, { home, env });
  const control = createServiceControl({ home, env, adapterPort: 2077 });
  const handler = createAdapterHandler({ env, dashboardOptions: { home, serviceControl: control } });
  t.after(() => handler.cleanup());
  const host = "127.0.0.1:2077";
  async function post(url, body, headers = {}) {
    const req = Readable.from([JSON.stringify(body)]);
    Object.assign(req, { url, method: "POST", headers: { host, "content-type": "application/json", ...headers }, socket: { remoteAddress: "127.0.0.1" } });
    const reply = await invokeAdapterRequest({}, req, handler);
    assert.equal(reply.status, 200, reply.text);
    return JSON.parse(reply.text);
  }
  const set = value => post("/_ccdx/ui/settings", { action: "preference", key: "codex_ccui_enabled", value },
    { origin: `http://${host}`, "x-ccdx-dashboard": "1" });
  const mcp = (method, params) => post(CCUI_MCP_PATH, { jsonrpc: "2.0", id: 1, method, params });
  const open = () => mcp("tools/call", { name: "open_panel", arguments: { title: "Quote" } });

  assert.equal(control.snapshot().effective.codex_ccui_enabled.value, false);
  assert.equal(control.codexVisualizeEnabled(), true);
  assert.deepEqual((await mcp("tools/list")).result.tools, []);
  assert.equal((await open()).result.isError, true);
  assert.equal(fs.readFileSync(config, "utf8"), original);
  assert.equal((await set(true)).effective.codex_ccui_enabled.value, true);
  const enabled = fs.readFileSync(config, "utf8");
  assert.ok(enabled.startsWith(original));
  assert.equal(parseCodexToml(enabled).mcp_servers.ccui.url, "http://127.0.0.1:2077/mcp/ccui");
  assert.equal(createServiceControl({ home, env, adapterPort: 2077 }).codexCcuiEnabled(), true);
  const tools = (await mcp("tools/list")).result.tools;
  assert.deepEqual(tools.map(tool => tool.name), ["open_panel", "read_updates", "save_state", "read_asset"]);
  assert.deepEqual(tools.find(tool => tool.name === "save_state")._meta.ui.visibility, ["app"]);
  assert.deepEqual(tools.find(tool => tool.name === "read_asset")._meta.ui.visibility, ["app"]);
  const { job } = (await open()).result.structuredContent;
  assert.ok(job);
  assert.equal((await set(false)).effective.codex_ccui_enabled.value, false);
  assert.equal(parseCodexToml(fs.readFileSync(config, "utf8")).mcp_servers.ccui.enabled, false);
  assert.equal(createServiceControl({ home, env, adapterPort: 2077 }).codexCcuiEnabled(), false);
  assert.deepEqual((await mcp("tools/list")).result.tools, []);
  assert.equal((await open()).result.isError, true);
  assert.deepEqual((await mcp("tools/call", { name: "read_updates", arguments: { job, since: 0 } })).result.structuredContent,
    { patches: [], status: "live" });
  assert.equal((await set(true)).effective.codex_ccui_enabled.value, true);
  assert.equal(parseCodexToml(fs.readFileSync(config, "utf8")).mcp_servers.ccui.enabled, true);
  assert.equal(readUserSettings({ home, env }).codex_visualize_enabled, true);
});

test("CCUI preserves an unrelated MCP server with the same name", async t => {
  const { home, env, control } = fixture(t);
  const config = path.join(home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const original = '[mcp_servers.ccui]\ncommand = "another-server"\n';
  fs.writeFileSync(config, original);
  assert.deepEqual(control.snapshot().effective.codex_ccui_enabled, { value: false, state: "conflict" });
  await assert.rejects(control.action({ action: "preference", key: "codex_ccui_enabled", value: true }),
    { code: "ccdx_ccui_config_conflict" });
  assert.equal(fs.readFileSync(config, "utf8"), original);
});

test("settings diagnostics expose process-local state and preserve the same-origin boundary", async t => {
  const f = fixture(t), calls = [];let state = { state: "off" };
  const control = createServiceControl({ home: f.home, env: {}, providerRuntime: { snapshot: () => ({}), errorCaptureSnapshot: () => state,
    captureUpstreamError(input) { calls.push(input);return state = { state: "armed" }; } } });
  const options = { dashboardOptions: { serviceControl: control, env: {}, home: f.home } }, body = { action: "error_capture", operation: "arm", source: "api_work", model: "model" };
  const headers = { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1", origin: "http://127.0.0.1:2026" };
  assert.equal(control.snapshot().error_capture.state, "off");
  assert.equal((await invokeAdapter(options, { url: "/_ccdx/ui/settings", headers: { ...headers, origin: "https://evil.invalid" }, body })).status, 403);
  assert.equal(calls.length, 0);
  const result = await invokeAdapter(options, { url: "/_ccdx/ui/settings", headers, body });
  assert.equal(result.status, 200);assert.equal(JSON.parse(result.text).error_capture.state, "armed");assert.equal(calls.length, 1);
  await assert.rejects(control.action({ ...body, prompt: "not accepted" }));assert.equal(calls.length, 1);
});

test("generic preferences cannot activate masking before the model preparation transaction", async t => {
  const f = fixture(t), { settingsPreferencesSnapshot } = await import("../src/settings-preferences.mjs");
  await assert.rejects(f.control.action({ action: "preferences", values: { privacy_enabled: true }, revision: settingsPreferencesSnapshot({ home: f.home, env: {} }).revision }), { code: "ccdx_settings_privacy_action_required" });
  assert.equal(settingsPreferencesSnapshot({ home: f.home, env: {} }).values.privacy_enabled, false);
});

test("damaged saved settings cannot reopen paused optional capabilities", async t => {
  const f = fixture(t);await f.control.action({ action: "preference", key: "image_enabled", value: false });
  const { servicePreferences, userSettingsPath } = await import("../src/user-settings.mjs");
  fs.writeFileSync(userSettingsPath(f), "invalid json");
  assert.throws(() => servicePreferences(f), /Invalid ccdx settings/);
  assert.throws(() => f.control.snapshot(), /Invalid ccdx settings/);
});
test("animation effective state describes the actual terminal output mode", t => {
  const f = fixture(t);
  assert.equal(f.control.snapshot().effective.terminal_animation_enabled.value, false);
  assert.equal(f.control.snapshot().effective.terminal_animation_enabled.state, "terminal_unavailable");
});

test("terminal palette saves atomically and applies independently of animation", async t => {
  const f = fixture(t);
  await f.control.action({ action:"animation",theme:"twin" });
  const data=await f.control.action({action:"color_theme",theme:"klein"});
  assert.equal(data.color_theme,"klein");assert.equal(data.theme,"twin");
  assert.equal(f.themes.at(-1).color_theme,"klein");
  await assert.rejects(f.control.action({action:"color_theme",theme:"unknown"}));
  await assert.rejects(f.control.action({action:"color_theme",theme:"green",extra:true}));
  assert.equal(f.control.snapshot().color_theme,"klein");
});

test("queued UI changes preserve concurrent CLI preferences and recover after a refused action", async t => {
  const f = fixture(t);let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const applied = [];
  const control = createServiceControl({ home: f.home, env: {}, readImages: () => null, readPrediction: () => null,
    terminal: { apply: value => applied.push(value) }, providerRuntime: { snapshot: () => ({}), async action() { entered();await gate; } } });
  const provider = control.action({ action: "provider", operation: "on" });await started;
  const refused = assert.rejects(control.action({ action: "color_theme", theme: "unknown" }));
  const color = control.action({ action: "color_theme", theme: "pink" });
  const paused = control.action({ action: "preference", key: "image_enabled", value: false });
  writeServicePreference("open_webui", false, { home: f.home, env: {} });
  assert.equal(readUserSettings({ home: f.home, env: {} }).terminal_color_theme, undefined);
  release();await Promise.all([provider, refused, color, paused]);
  const saved = readUserSettings({ home: f.home, env: {} });
  assert.equal(saved.terminal_color_theme, "pink");assert.equal(saved.open_webui, false);assert.equal(saved.image_enabled, false);
  assert.equal(applied[0].color_theme, "pink");
});

test("image host evidence is accepted while a restart operation is waiting", async t => {
  const f = fixture(t);let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const control = createServiceControl({ home: f.home, env: {}, readImages: () => false, readPrediction: () => ({ enabled: false }),
    imageHostControl: async () => { entered();await gate;return { status: "opened_new_chat_required" }; } });
  const restart = control.action({ action: "image", operation: "restart", confirmed: true });await started;
  const evidence = await control.action({ action: "image", operation: "report", evidence: { id: "11111111-1111-1111-1111-111111111111", pid: process.pid, event: "connected" } });
  assert.equal(evidence.features.image.runtime.connected, true);
  release();assert.equal((await restart).last_operation.result.status, "opened_new_chat_required");
});

test("version refresh is acknowledged without waiting for inspection or other settings actions", async t => {
  const f = fixture(t);let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const versions = { snapshot: () => ({ checked_at: null, codex: [], claude: [] }), refresh: async () => { entered();await gate; } };
  const control = createServiceControl({ home: f.home, env: {}, clientVersions: versions, readImages: () => false, readPrediction: () => ({ enabled: false }) });
  const result = await control.action({ action: "client_versions" });assert.equal(result.scheduled, true);await started;
  assert.equal((await control.action({ action: "preference", key: "open_webui", value: false })).saved.open_webui, false);
  assert.deepEqual(control.snapshot().client_versions, versions.snapshot());
  await assert.rejects(control.action({ action: "client_versions", extra: true }), /Unknown/);release();
});

test("shared Codex restart forwards explicit intent and accepts host evidence while waiting", async t => {
  const f = fixture(t);let entered, release, received;
  const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const control = createServiceControl({ home: f.home, env: {}, readImages: () => false, readPrediction: () => ({ enabled: false }),
    codexLaunchControl: async (operation, options) => { received = { operation, intent: options.intent, confirmed: options.confirmed };
      entered();await gate;return { status: "opened_new_chat_required" }; } });
  const restart = control.action({ action: "codex_app", operation: "restart", intent: "prediction", confirmed: true });await started;
  const evidence = await control.action({ action: "image", operation: "report", evidence: { id: "11111111-1111-1111-1111-111111111111", pid: process.pid, event: "connected" } });
  assert.equal(evidence.features.image.runtime.connected, true);
  release();assert.equal((await restart).last_operation.result.status, "opened_new_chat_required");
  assert.deepEqual(received, { operation: "restart", intent: "prediction", confirmed: true });
  await assert.rejects(control.action({ action: "codex_app", operation: "restart", intent: "prediction", confirmed: true, extra: true }), /Unknown/);
});

test('nightly updates default off, require a boolean and do not enable other service features', async t => {
 const f=fixture(t);assert.equal(f.control.snapshot().nightly_update.enabled,false);
 await f.control.action({action:'preference',key:'image_enabled',value:false});
 const enabled=await f.control.action({action:'nightly_update',enabled:true});assert.equal(enabled.nightly_update.enabled,true);assert.equal(enabled.nightly_update.effect,'next_start');
 assert.equal(enabled.saved.image_enabled,false);await assert.rejects(f.control.action({action:'nightly_update',enabled:'true'}));
 await f.control.action({action:'nightly_update',enabled:false});assert.equal(f.control.snapshot().nightly_update.enabled,false);
});
