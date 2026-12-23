import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { parseCliArgs, cliHelp } from "../src/cli-options.mjs";
import { MANAGED_COMMANDS } from "../src/cli-command-spec.mjs";
import { runManagementCommand, formatManagement } from "../src/cli-management.mjs";
import { projectTerminalState, retainedRequests } from "../src/terminal-state.mjs";
import { userSettingsPath, readUserSettings } from "../src/user-settings.mjs";
import { settingsPreferencesSnapshot, settingsBackupPath } from "../src/settings-preferences.mjs";
import { deploymentModelId } from "../src/model-capabilities.mjs";

test("usage command exposes source, model and date filters and rejects combining them with run totals",async()=>{
  const flags=parseCliArgs(["usage","--provider","google","--model","gemini-test","--days","7","--time-zone","Asia/Shanghai","--format","json"]).flags;
  assert.equal(flags.provider,"google");assert.equal(flags.days,"7");assert.equal(flags.time_zone,"Asia/Shanghai");
  const f=fixture();await assert.rejects(f.run(["usage","--scope","run","--model","gemini-test"]),/require --scope all/);
  assert.match(cliHelp("ccdx","usage"),/--from/);
});

test("Antigravity lists models once while model files retain base-ID and effort-alias selection",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-grouped-models-")),file=path.join(dir,"models.json");t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const variants=["low","medium","high"].map(effort=>({id:"ccdx-copilot-gemini-4-carbon-"+effort,model:"gemini-4-carbon",name:"Gemini 4 Carbon · Copilot ("+effort+")",effort,selected:true}));
  const state={models:variants,model_groups:[{id:"gemini-4-carbon",name:"Gemini 4 Carbon",context_window:1000000,efforts:variants}]};
  const f=fixture();f.options.request=async input=>{f.calls.push(input);return state};
  const listed=await f.run(["app","antigravity","models","--format","plain"]);
  assert.equal((listed.match(/Gemini 4 Carbon/g)||[]).length,1);assert.match(listed,/low ✓/);assert.doesNotMatch(listed,/ccdx-copilot-/);
  assert.equal(JSON.parse(await f.run(["app","antigravity","models","--format","json"])).length,3,"Existing JSON route aliases remain available");
  fs.writeFileSync(file,JSON.stringify({models:["gemini-4-carbon"]}));
  const all=await f.run(["app","antigravity","models","--edit","--file",file,"--preview"]);
  for(const item of variants)assert.ok(all.includes(item.id));
  fs.writeFileSync(file,JSON.stringify({models:[variants[2].id]}));
  const subset=await f.run(["app","antigravity","models","--edit","--file",file,"--preview"]);
  assert.ok(subset.includes(variants[2].id));assert.ok(!subset.includes(variants[0].id));assert.ok(f.calls.every(call=>!call.body));
  fs.writeFileSync(file,JSON.stringify({models:["gemini-4-carbon"],default_model:"gemini-4-carbon"}));
  await f.run(["app","antigravity","models","--edit","--file",file,"--yes"]);
  assert.deepEqual(f.calls.at(-1),{path:"gemini",body:{action:"models",models:variants.map(v=>v.id),default_model:variants[1].id}});
});

test("Antigravity recovery lists codes and requires unique selection before writing", async () => {
  const f = fixture(), first = "12345678" + "a".repeat(56), second = "12345678" + "b".repeat(56);
  const rows = [{ id: first, state: "upstream", at: 10 }, { id: second, state: "tool", at: Date.now(), interrupted: false }];
  f.options.request = async input => {
    f.calls.push(input);
    return { recoveries: rows };
  };
  const args = ["app", "antigravity", "recover", "--format", "json"];
  const listed = JSON.parse(await f.run(args));
  assert.deepEqual(listed.map(({code,id})=>({code,id})), [{ code: "12345678", id: first }]);
  await assert.rejects(f.run([...args, "--id", "12345678", "--yes"]), /ambiguous/);
  assert.equal(JSON.parse(await f.run([...args, "--id", first, "--preview"])).performed, false);
  assert.ok(f.calls.every(call => !call.body));
  rows.pop();
  const result = JSON.parse(await f.run([...args, "--id", "12345678", "--yes"]));
  assert.equal(result.state, "ready");
  assert.deepEqual(f.calls.at(-1), { path: "gemini", body: { action: "recover", recovery_id: first, confirmed: true } });
});

test("Antigravity recovery supports --dismiss and --prune-stale with preview, confirmation, and flag validation", async () => {
  const f = fixture();
  const staleId = "deadbeef" + "a".repeat(56);
  const freshId = "cafebabe" + "b".repeat(56);
  let rows = [
    { id: staleId, state: "tool", at: 100, interrupted: true, stale: true },
    { id: freshId, state: "upstream", at: Date.now(), interrupted: true, stale: false },
  ];
  let staleCount = 1;
  f.options.request = async input => {
    f.calls.push(input);
    if (input.body?.action === "dismiss-recovery") {
      rows = rows.filter(r => r.id !== input.body.recovery_id);
      return { recoveries: rows, stale_recoveries: staleCount, last_operation: { status: "recovery_dismissed" } };
    }
    if (input.body?.action === "dismiss-stale-recoveries") {
      const dismissed = staleCount;
      rows = rows.filter(r => !r.stale);
      staleCount = 0;
      return { recoveries: rows, stale_recoveries: 0, last_operation: { status: "stale_recoveries_dismissed", dismissed } };
    }
    return { recoveries: rows, stale_recoveries: staleCount };
  };

  // Invalid flag combinations fail fast before any HTTP call.
  await assert.rejects(f.run(["app", "antigravity", "recover", "--dismiss"]), /Provide --id with --dismiss/);
  await assert.rejects(f.run(["app", "antigravity", "recover", "--dismiss", "--prune-stale"]), /Choose either --dismiss --id or --prune-stale/);
  await assert.rejects(f.run(["app", "antigravity", "recover", "--prune-stale", "--id", "deadbeef"]), /Do not combine --id with --prune-stale/);
  assert.equal(f.calls.length, 0);

  // Listing exposes stale boolean and uses the fast summary path without stale_count=1.
  const listed = JSON.parse(await f.run(["app", "antigravity", "recover", "--format", "json"]));
  assert.equal(listed.find(r => r.id === staleId)?.stale, true);
  assert.equal(listed.find(r => r.id === freshId)?.stale, false);
  assert.deepEqual(f.calls.at(-1), { path: "gemini?scope=summary" });

  // --prune-stale --preview requests stale_count=1 and performs no write.
  const previewPrune = JSON.parse(await f.run(["app", "antigravity", "recover", "--prune-stale", "--preview", "--format", "json"]));
  assert.deepEqual(previewPrune, { action: "dismiss-stale-recoveries", stale_count: 1, performed: false });
  assert.deepEqual(f.calls.at(-1), { path: "gemini?scope=summary&stale_count=1" });
  assert.ok(f.calls.every(call => !call.body));

  // --prune-stale --yes dispatches dismiss-stale-recoveries and reports remaining rows.
  const pruned = JSON.parse(await f.run(["app", "antigravity", "recover", "--prune-stale", "--yes", "--format", "json"]));
  assert.deepEqual(pruned, { dismissed: 1, remaining: 1, state: "dismissed" });
  assert.deepEqual(f.calls.at(-2), { path: "gemini?scope=summary&stale_count=1" });
  assert.deepEqual(f.calls.at(-1), { path: "gemini", body: { action: "dismiss-stale-recoveries", confirmed: true } });

  // Second --prune-stale with 0 stale recoveries makes no POST.
  const callsBeforeNoop = f.calls.length;
  const noop = JSON.parse(await f.run(["app", "antigravity", "recover", "--prune-stale", "--yes", "--format", "json"]));
  assert.deepEqual(noop, { dismissed: 0, state: "unchanged" });
  assert.equal(f.calls.length, callsBeforeNoop + 1);
  assert.deepEqual(f.calls.at(-1), { path: "gemini?scope=summary&stale_count=1" });

  // --dismiss --id --preview makes no POST; --yes dispatches dismiss-recovery.
  const previewDismiss = JSON.parse(await f.run(["app", "antigravity", "recover", "--dismiss", "--id", "cafebabe", "--preview", "--format", "json"]));
  assert.deepEqual(previewDismiss, { id: freshId, state: "upstream", action: "dismiss", performed: false });
  const dismissed = JSON.parse(await f.run(["app", "antigravity", "recover", "--dismiss", "--id", "cafebabe", "--yes", "--format", "json"]));
  assert.deepEqual(dismissed, { code: "cafebabe", state: "dismissed" });
  assert.deepEqual(f.calls.at(-1), { path: "gemini", body: { action: "dismiss-recovery", recovery_id: freshId, confirmed: true } });

  // Talking to an older service without stale metadata or returning null fails cleanly instead of reporting 0 stale.
  f.options.request = async () => ({ recoveries: [{ id: staleId, state: "upstream", at: 100 }] });
  await assert.rejects(f.run(["app", "antigravity", "recover", "--prune-stale", "--yes"]), /needs the updated running service/);
  f.options.request = async () => ({ recoveries: [{ id: staleId, state: "upstream", at: 100, stale: true }], stale_recoveries: null });
  await assert.rejects(f.run(["app", "antigravity", "recover", "--prune-stale", "--yes"]), /needs the updated running service/);
});

const graph = () => ({ source: "connections", management_version: 1,
  providers: [{ id: "github", name: "GitHub Copilot", enabled: true, builtin: true }, { id: "m365", name: "Microsoft 365", enabled: true, builtin: true },
    { id: "api_work", name: "Work API", enabled: false, builtin: false, base_url: "https://example.test/v1", endpoints: { responses: "https://example.test/v1/responses", messages: "https://example.test/v1/messages" }, models: [], auth_header: "bearer", key_saved: true }],
  source_impacts: Object.fromEntries(["github", "m365", "api_work"].map(id => [id, { revision: id + "-revision", clients: [] }])),
  clients: ["codex", "claude_app", "claude_code"].map(id => ({ id, enabled: true, allowed: ["github", "m365"], source: id === "codex" ? "github" : null,
    setup: "configured", revision: id + "-revision", model_plan: { models: [], unavailable: [], available: [], default_model: null } })) });
function fixture() {
  const state = graph(), calls = [], output = [];
  const data = { version: "1.2.33", uptime_ms: 1000, model_activity: { active: 0 }, runtime_usage: { records: 2, input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
    providers: { connections: state, claude: { requests: { performance: { active_requests: [], recent_requests: [] } } } },
    stream_performance: { active_requests: [], recent_requests: [{ request_id: "old-request", application: "codex_app", provider: "github", model: "model", outcome: "completed" }] },
    requests: { by_route: Object.fromEntries(["responses", "responses_compact", "messages"].map(route => [route, { active: 0, total: route === "responses" ? 1 : 0 }])) } };
  const options = { output: { isTTY: false, columns: 100, write: value => output.push(value) }, input: Readable.from([]), version: "1.2.33",
    readStatus: async () => ({ data, baseUrl: "http://127.0.0.1:2026" }),
    request: async input => {
      calls.push(structuredClone(input));
      if (input.path === "providers") return { providers: [{ id: "github", auth: { state: "saved" }, models: { source: "cache", count: 15 } }] };
      if (input.path === "settings") return { effective: { image_enabled: { configured: true, value: true } } };
      if (input.body?.operation === "source_catalog") return { source: input.body.id, evidence: "cached", access_checked: false, models: [{ id: "all-family-model" }] };
      if (input.body?.operation === "preview_client") return { ...structuredClone(state), preview: { saved: false, models: [] } };
      return structuredClone(state);
    } };
  const run = args => runManagementCommand(parseCliArgs(args), options);
  return { state, data, calls, output, options, run };
}
test("source discovery previews locally and applies one explicitly without importing foreign credentials or grants", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-discovery-"));t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, ".config/magpie");fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "providers.json"), original = JSON.stringify({ providers: [{ name: "Discovered", responses: "https://discovered.test/v1", key: "foreign-private-value" }] });fs.writeFileSync(file, original);
  const f = fixture();Object.assign(f.options, { home: root, env: {} });
  const preview = JSON.parse(await f.run(["source", "import", "--from", "magpie", "--format", "json"]));
  assert.equal(preview.saved, false);assert.equal(preview.drafts.length, 1);assert.equal(f.calls.length, 0);assert.doesNotMatch(JSON.stringify(preview), /foreign-private-value/);
  await assert.rejects(f.run(["source", "import", "--from", "magpie", "--file", file]), /Use --file/);
  await assert.rejects(f.run(["source", "import", "--from", "unknown"]), /Choose --from/);
  f.options.input = Readable.from(["new-private-input"]);
  f.options.request = async input => { f.calls.push(structuredClone(input));if (input.body?.operation === "save_api") f.state.providers.push({ id: "api_imported", ...input.body.config });return structuredClone(f.state); };
  const applied = await f.run(["source", "import", "--from", "magpie", "--select", "1", "--apply", "--key-stdin", "--yes"]);
  const saved = f.calls.find(call => call.body?.operation === "save_api").body;assert.deepEqual(saved.allowed, []);assert.equal(saved.key, "new-private-input");
  assert.equal(saved.config.endpoints.responses, "https://discovered.test/v1/responses");assert.doesNotMatch(applied + f.output.join(""), /foreign-private-value|new-private-input/);assert.equal(fs.readFileSync(file, "utf8"), original);
});
test("desktop checks and previews are read-only; confirmed reopen binds the inspected process", async () => {
  const f = fixture(), state = { status: "running", connection: "pending", pid: 321, started: "2026-11-17T00:00:00Z" };
  f.options.request = async input => { f.calls.push(input);return input.body ? { last_operation: { result: { status: "opened" } } } : { applications: { claude_app: state } }; };
  assert.equal(JSON.parse(await f.run(["app", "claude-app", "check", "--format", "json"])).connection, "pending");
  await f.run(["app", "claude-app", "open", "--preview"]);assert.ok(f.calls.every(call => !call.body));
  await f.run(["app", "claude-app", "restart", "--yes"]);
  assert.deepEqual(f.calls.at(-1).body, { action: "application", id: "claude_app", operation: "restart", confirmed: true, expected_pid: 321, expected_started: state.started });
});
test("source concurrency supports read, preview, interactive ceiling and strict validation", async () => {
  const f = fixture();f.state.providers[0].concurrency = { mode: "auto", maximum: null };
  assert.equal(JSON.parse(await f.run(["source", "github", "limits", "--format", "json"])).mode, "auto");
  await f.run(["source", "github", "limits", "--max", "3", "--preview"]);assert.ok(f.calls.every(call => !call.body));
  for (const value of ["0", "129", "1.5", "NaN"]) await assert.rejects(f.run(["source", "github", "limits", "--max", value, "--yes"]), /1 to 128/);
  f.options.prompt = async () => "4";await f.run(["source", "github", "limits", "--edit", "--yes"]);
  assert.deepEqual(f.calls.at(-1).body, { operation: "source_limits", id: "github", maximum: 4, impact_revision: "github-revision" });
  await f.run(["source", "github", "limits", "--max", "auto", "--yes"]);assert.equal(f.calls.at(-1).body.maximum, null);
});
test("tool observations are read-only and keep unknown service support explicit", async () => {
  const f = fixture();await assert.rejects(f.run(["requests", "tools"]), /updated running service/);
  f.data.stream_performance.tool_activity = { items: [{ id: "one", name: "read_file", state: "waiting" }, { id: "two", name: "run_command", state: "returned" }] };
  assert.equal(JSON.parse(await f.run(["requests", "tools", "--format", "json"])).length, 2);
  assert.deepEqual(JSON.parse(await f.run(["requests", "tools", "--active", "--format", "json"])).map(row => row.id), ["one"]);
  assert.equal(f.calls.length, 0);assert.match(cliHelp("ccdx", "requests"), /tools/);
});

test("Claude App model editing preserves or selects source-declared fallback reasoning", async () => {
  for (const [answer,expected] of [["", "high"], ["xhigh", "xhigh"], ["follow-app", undefined]]) {
    const f=fixture(),client=f.state.clients.find(item=>item.id==="claude_app");
    client.deployments=[{source:"m365",model:"sparse-reasoner",reasoning_effort:"high"}];
    client.model_plan={models:[{source:"m365",id:"sparse-reasoner"}],available:[{source:"m365",id:"sparse-reasoner",effort_control:"gateway",capability:{values:{reasoning_efforts:["low","high","xhigh"]}}}],unavailable:[]};
    const answers=["","",answer];f.options.prompt=async()=>answers.shift()??"";
    await f.run(["app","claude-app","models","--edit","--yes"]);
    const write=f.calls.find(call=>call.body?.operation==="client");
    assert.equal(write.body.deployments[0].reasoning_effort,expected);assert.equal(answers.length,0);
  }
});
test("Claude App interactive model editing excludes missing defaults and preserves unavailable reasoning settings", async () => {
  const f = fixture(), client = f.state.clients.find(item => item.id === "claude_app");
  client.allowed = ["github"];
  client.source = "github";
  client.deployments = [{ source: "github", model: "avocet", reasoning_effort: "high" }];
  client.default_model = deploymentModelId("github", "avocet");
  client.model_plan = {
    models: [],
    default_model: deploymentModelId("github", "avocet"),
    available: [{ source: "github", id: "mai-code-2.1", effort_control: "native", capability: { values: { reasoning_efforts: ["low", "medium", "high", "xhigh", "max"] } } }],
    unavailable: [{ source: "github", id: "avocet", route_id: deploymentModelId("github", "avocet"), reason: "model_missing" }],
  };
  const prompts = [];
  const answers = ["1,2", ""];
  f.options.prompt = async question => { prompts.push(question); return answers.shift() ?? ""; };
  await f.run(["app", "claude-app", "models", "--edit", "--yes"]);
  const write = f.calls.find(call => call.body?.operation === "client");
  assert.deepEqual(write.body.deployments, [
    { source: "github", model: "mai-code-2.1" },
    { source: "github", model: "avocet", reasoning_effort: "high" },
  ]);
  assert.equal(write.body.default_model, deploymentModelId("github", "mai-code-2.1"));
  assert.equal(answers.length, 0);
  assert.ok(prompts.some(q => q.includes("Default model number [1]")));
  assert.ok(!prompts.some(q => q.includes("omits effort")));
});
test("compression commands share the running preference without sending model requests", async () => {
  const f = fixture();let enabled = true;f.options.request = async input => { f.calls.push(input);if (input.body) enabled = input.body.value;return { compaction: { enabled, active_recoveries: 0 } }; };
  assert.equal(JSON.parse(await f.run(["compact", "status", "--format", "json"])).enabled, true);
  await f.run(["compact", "disable", "--preview"]);assert.ok(f.calls.every(call => !call.body));
  await f.run(["compact", "disable", "--yes"]);assert.deepEqual(f.calls.at(-1).body, { action: "preference", key: "context_compaction_enabled", value: false });
  assert.equal(parseCliArgs(["compact"]).command, "help");assert.equal(parseCliArgs(["usage", "--purpose", "compaction"]).flags.purpose, "compaction");
});
test("one-shot upstream diagnostics use the running service and validate writes before IO", async () => {
  const f = fixture();f.options.request = async input => { f.calls.push(input);return { error_capture: { state: input.body ? "armed" : "off" } }; };
  assert.equal(JSON.parse(await f.run(["requests", "diagnose", "--format", "json"])).state, "off");
  f.calls.length = 0;
  for (const args of [["--source", "api_work"], ["--cancel", "--model", "model"]]) await assert.rejects(f.run(["requests", "diagnose", ...args]));
  await f.run(["requests", "diagnose", "--source", "api_work", "--model", "model", "--preview"]);
  assert.equal(f.calls.length, 0);
  await f.run(["requests", "diagnose", "--source", "api_work", "--model", "model", "--yes"]);
  assert.deepEqual(f.calls.at(-1), { path: "settings", body: { action: "error_capture", operation: "arm", source: "api_work", model: "model" } });
  await f.run(["requests", "diagnose", "--cancel", "--yes"]);
  assert.deepEqual(f.calls.at(-1).body, { action: "error_capture", operation: "cancel" });
});
test("app list uses observed Gemini state without inspecting the native App",async()=>{
  const f=fixture();
  let rows=JSON.parse(await f.run(["app","list","--format","json"]));
  assert.equal(rows.find(row=>row.id==="antigravity").setup,"Not checked");
  f.data.gemini={enabled:true,activity:{active:0}};
  rows=JSON.parse(await f.run(["app","list","--format","json"]));
  assert.equal(rows.filter(row=>row.id==="antigravity").length,1);assert.equal(rows.find(row=>row.id==="antigravity").setup,"Configured");
  assert.equal(f.calls.some(call=>call.path==="gemini"),false);
});
test("privacy commands and the existing running preference alias use the WebUI preparation transaction", async t => {
  const f = fixture(), home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-privacy-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  f.options.home = home;f.options.env = {};
  const original = f.options.request;
  f.options.request = async input => {
    if (input.path !== "privacy") return original(input);
    f.calls.push(input);return { revision: "privacy-revision", enabled: false, state: input.body ? "downloading" : "not_downloaded", action_pending: Boolean(input.body) };
  };
  const result = JSON.parse(await f.run(["config", "privacy", "enable", "--yes", "--format", "json"]));
  assert.equal(result.enabled, false);assert.equal(result.action_pending, true);
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.body), [{ action: "enable", revision: "privacy-revision" }]);
  f.calls.length = 0;
  await f.run(["config", "set", "privacy_enabled", "true", "--yes"]);
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.body), [{ action: "enable", revision: "privacy-revision" }]);
  assert.equal(readUserSettings({ home, env: {} }).privacy_enabled, undefined);
  f.calls.length = 0;
  await f.run(["config", "set", "privacy_mode", "strict", "--yes"]);
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.body), [{ action: "mode", mode: "strict", revision: "privacy-revision" }]);
  f.calls.length = 0;await f.run(["config", "privacy", "remove", "--preview"]);assert.equal(f.calls.length, 0);
  const legacyPreview = JSON.parse(await f.run(["config", "privacy", "clear-legacy-cache", "--preview", "--format", "json"]));
  assert.equal(f.calls.length, 0);
  assert.equal(legacyPreview.operation, "clear-legacy-cache");
  assert.match(legacyPreview.effect, /1\.6\.16/);
  await f.run(["config", "privacy", "clear-legacy-cache", "--yes", "--format", "json"]);
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.body), [{ action: "clear_legacy_cache", revision: "privacy-revision", confirm_legacy: true }]);
});
test("canonical routes and deep help share one public grammar", () => {
  for (const spec of MANAGED_COMMANDS) {
    const args = spec.path.map(token => ({ "<source>": "api_work", "<app>": "codex", "<request>": "request-1", "<key>": "open_webui", "<value>": "false" }[token] || token));
    assert.ok(parseCliArgs(args).command, args.join(" "));
    assert.match(cliHelp("ccdx", args.slice(0, -1).join(" ") || args[0]), /Usage|Compatibility|Usage:/);
  }
  assert.throws(() => parseCliArgs(["source", "github"]));
  assert.throws(() => parseCliArgs(["models"]));
  assert.equal(parseCliArgs(["source", "github", "reauth", "--login", "user"]).expectedLogin, "user");
  assert.equal(parseCliArgs(["app", "codex", "prediction", "setup"]).action, "on");
  assert.equal(parseCliArgs(["config", "limits", "--decoded", "256"]).limitMib, 256);
  assert.match(cliHelp("ccdx", "app codex prediction"), /setup|repair/);
  assert.doesNotMatch(cliHelp("ccdx", "source github"), /github (?:edit|remove)/);
});
test("canonical feature help retains the existing integration safety and data-loss boundaries", () => {
  assert.match(cliHelp("ccdx", "app codex prediction setup"), /decrypted locally/);
  assert.match(cliHelp("ccdx", "app codex prediction setup"), /Codex to be closed/);
  assert.match(cliHelp("ccdx", "app codex image select"), /existing GitHub account/);
  assert.match(cliHelp("ccdx", "doctor cache"), /break chat continuation/);
  assert.match(cliHelp("ccdx", "update"), /entire dependency tree/);
});
test("unknown actions, malformed client IDs, duplicate flags and nonnumeric bounds fail before IO", () => {
  for (const args of [["app", "wrong", "status"], ["source", "github", "unknown"], ["requests", "--limit", "101"], ["requests", "--active", "--failed"],
    ["status", "--format", "xml"], ["app", "codex", "models", "--file", "x"], ["source", "m365", "access", "--apps", "codex"], ["source", "github", "status", "--format", "json", "--format", "json"]]) assert.throws(() => parseCliArgs(args), undefined, args.join(" "));
});
test("read-only client/source/status/request commands do not start a service or send writes", async () => {
  const f = fixture();
  for (const args of [["source", "list", "--format", "json"], ["source", "github", "status", "--format", "json"], ["app", "list", "--format", "json"], ["app", "codex", "status", "--format", "json"],
    ["app", "codex", "models", "--format", "json"], ["requests", "--format", "json"], ["requests", "show", "old-request", "--format", "json"], ["status", "--format", "json"], ["usage", "--scope", "run", "--format", "json"]]) {
    const text = await f.run(args);assert.doesNotThrow(() => JSON.parse(text), args.join(" "));assert.doesNotMatch(text, /\x1b/);
  }
  assert.ok(f.calls.every(call => !call.body));
  const catalog = JSON.parse(await f.run(["source", "m365", "models", "--format", "json"]));
  assert.equal(catalog.models[0].id, "all-family-model");assert.equal(catalog.access_checked, false);
  assert.deepEqual(f.calls.filter(call => call.body).map(call => call.body.operation), ["source_catalog"]);
  await assert.rejects(f.run(["requests", "show", "missing"]), /not retained/i);
});
test("configuration evidence never becomes App liveness; features remain scoped to Codex", async () => {
  const f = fixture();
  const codex = JSON.parse(await f.run(["app", "codex", "status", "--details", "--format", "json"]));
  assert.ok(codex.features);assert.match(codex.app_adoption, /Gateway request observed/);assert.match(codex.chatgpt_sign_in, /not inferred/);
  const claude = JSON.parse(await f.run(["app", "claude-app", "status", "--details", "--format", "json"]));
  assert.equal(claude.access, "Paused");assert.equal(claude.features, undefined);
  const source = JSON.parse(await f.run(["source", "github", "status", "--format", "json"]));
  assert.equal(source.credentials.state, "saved");assert.match(source.access, /Not inferred/);
});
test("new client writes fail closed against an older running service; sync preview never writes", async () => {
  const f = fixture();delete f.state.management_version;
  await f.run(["app", "codex", "sync", "--preview"]);assert.ok(f.calls.every(call => !call.body));
  await assert.rejects(f.run(["app", "codex", "disable", "--yes"]), /updated running service/);
  assert.ok(f.calls.every(call => !call.body));
});
test("disabling a client retains unavailable selections and sends the current revision", async () => {
  const f = fixture();Object.assign(f.state.clients[0], { deployments: [{ source: "github", model: "missing" }], default_model: "missing-route" });
  await f.run(["app", "codex", "disable", "--yes"]);
  const write = f.calls.find(call => call.body?.operation === "client_state").body;
  assert.equal(write.enabled, false);assert.equal(write.client_revision, "codex-revision");assert.equal(write.deployments, undefined);
});
test("shared source access previews grants without silently choosing client models", async () => {
  const f = fixture();
  await f.run(["source", "m365", "access", "--edit", "--apps", "claude-app", "--yes"]);
  const write = f.calls.find(call => call.body).body;
  assert.deepEqual(write, { operation: "source_access", id: "m365", allowed: ["claude_app"], impact_revision: "m365-revision" });
  f.state.source_impacts.m365.clients = [{ id: "codex", needs_replacement: true }];
  await assert.rejects(f.run(["source", "m365", "disable", "--yes"]), /explicit --replacements/);
});
test("CLI reset/restore reuses a service-only backup and retains routes, keys and feature access", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-settings-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} }, file = userSettingsPath(options);fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ terminal_color_theme: "pink", image_enabled: false, prediction_enabled: false, custom: "untouched" }));
  const f = fixture();Object.assign(f.options, options, { readStatus: async () => { throw Error("adapter is not running"); } });
  await f.run(["config", "reset", "--yes"]);
  assert.ok(settingsPreferencesSnapshot({ ...options, backupScope: "service" }).backup);assert.equal(fs.existsSync(settingsBackupPath(options)), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(settingsBackupPath({ ...options, backupScope: "service" }))), "scope"), false);
  assert.equal(readUserSettings(options).terminal_color_theme, "green");assert.equal(readUserSettings(options).image_enabled, false);
  await f.run(["config", "restore", "--yes"]);assert.equal(readUserSettings(options).terminal_color_theme, "pink");assert.equal(readUserSettings(options).custom, "untouched");
  await assert.rejects(f.run(["config", "set", "terminal_color_theme", "invalid", "--yes"]));
  assert.equal(readUserSettings(options).terminal_color_theme, "pink");
});
test("API metadata cannot contain a key, while bounded private stdin never enters output", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-api-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "api.json"), config = { name: "New API", base_url: "https://example.test/v1", endpoints: { messages: "https://example.test/v1/messages" }, auth_header: "bearer", models: [] };
  fs.writeFileSync(file, JSON.stringify({ config: { ...config, key: "DO-NOT-PRINT" }, allowed: [] }));
  const f = fixture();await assert.rejects(f.run(["source", "add", "--file", file, "--preview"]), /privately|private input/);assert.doesNotMatch(f.output.join(""), /DO-NOT-PRINT/);
  fs.writeFileSync(file, JSON.stringify({ config, allowed: [] }));f.options.input = Readable.from(["PRIVATE-STDIN-KEY\n"]);
  const base = f.options.request;
  f.options.request = async input => { if (input.body?.operation === "save_api") { const next = structuredClone(f.state);next.providers.push({ ...config, id: "api_new", builtin: false });f.calls.push(structuredClone(input));return next; }return base(input); };
  const result = await f.run(["source", "add", "--file", file, "--key-stdin", "--yes"]);
  assert.equal(f.calls.find(call => call.body?.operation === "save_api").body.key, "PRIVATE-STDIN-KEY");
  assert.doesNotMatch(result + f.output.join(""), /PRIVATE-STDIN-KEY/);
});
test("request diagnostics retain cancellation and incomplete outcomes when HTTP errors exist", () => {
  const data = { stream_performance: { recent_requests: [{ request_id: "cancelled", outcome: "cancelled" }, { request_id: "partial", outcome: "incomplete" }] },
    http_errors: { recent: [{ request_id: "cancelled", code: "client_aborted" }, { request_id: "partial", http_status: 502 }] } };
  const rows = retainedRequests(data);assert.equal(rows.find(row => row.request_id === "cancelled").state, "cancelled");assert.equal(rows.find(row => row.request_id === "partial").state, "incomplete");
});
test("new client model editing warns before removing an observed memory dependency without guessing its name", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-memory-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "models.json");fs.writeFileSync(file, JSON.stringify({ deployments: [{ source: "github", model: "other" }], default_model: "other" }));
  for (const observed of ["observed-memory-id", "qualified-memory-route"]) {
    const f = fixture();Object.assign(f.state.clients[0], { memory_model: { model: observed }, deployments: [{ source: "github", model: "observed-memory-id" }] });
    f.state.clients[0].model_plan.models = [{ source: "github", id: "observed-memory-id", route_id: "qualified-memory-route" }];
    await f.run(["app", "codex", "models", "--edit", "--file", file, "--yes"]);
    assert.match(f.output.join(""), /memory writing may fail/);
  }
});
test("an explicit empty model file clears the old default and keeps pause separate from credentials", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-empty-models-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "models.json");fs.writeFileSync(file, JSON.stringify({ deployments: [] }));
  const f = fixture();Object.assign(f.state.clients[0], { deployments: [{ source: "github", model: "previous" }], default_model: "old-route" });
  await f.run(["app", "codex", "models", "--edit", "--file", file, "--yes"]);
  assert.equal(f.calls.find(call => call.body?.operation === "client").body.default_model, null);
  fs.writeFileSync(file, JSON.stringify({ auto_sync: false }));await assert.rejects(f.run(["app", "codex", "models", "--edit", "--file", file, "--yes"]), /explicit deployments/);
});
test("noninteractive same-origin API metadata edits keep the saved key without requesting secret input", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-cli-api-edit-"));t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "api.json");fs.writeFileSync(file, JSON.stringify({ config: { name: "Work API", base_url: "https://example.test/v1", endpoints: { responses: "https://example.test/v1/responses", messages: "https://example.test/v1/messages" }, auth_header: "bearer", models: [] }, allowed: [] }));
  const f = fixture();await f.run(["source", "api_work", "edit", "--file", file, "--yes"]);
  assert.equal(f.calls.find(call => call.body?.operation === "save_api").body.key, undefined);
});
test("model activity excludes transport-only MCP work, keeps unknown clients and stale identities", () => {
  const f = fixture();f.data.requests.by_route.image_mcp = { active: 3, total: 99 };
  assert.equal(projectTerminalState(f.data).activity, 0);
  f.data.model_activity.active = 2;f.data.requests.by_route.responses.active = 2;
  f.data.stream_performance.active_requests = [{ request_id: "one", route: "responses", application: "api" }, { request_id: "two", route: "responses", application: "codex_app" }];
  const view = projectTerminalState(f.data);assert.equal(view.clients.find(row => row.id === "codex").active, 1);assert.equal(view.clients.find(row => row.id === "other").active, 1);
  assert.equal(retainedRequests(f.data).find(row => row.request_id === "one").active, true);
  f.data.model_activity.active = null;assert.equal(projectTerminalState(f.data).activity, null);
});

test("plain diagnostic keys cannot inject terminal controls or forged lines", () => {
  const key = "model\x1b[2J\nFORGED";
  const value = { models: { [key]: { records: 1 } } };
  const plain = formatManagement(value, { format: "plain" });
  assert.doesNotMatch(plain, /\x1b|^FORGED/m);
  assert.match(plain, /Records: 1/);
  const json = formatManagement(value, { format: "json" });
  assert.doesNotMatch(json, /\x1b/);
  assert.deepEqual(Object.keys(JSON.parse(json).models), [key]);
});

test("GitHub access can grant Antigravity through the existing integration API without a sign-in prompt",async()=>{
  const f=fixture(),original=f.options.request;
  f.options.request=async input=>{if(input.path.startsWith("gemini")){f.calls.push(input);return {enabled:false}}return original(input)};
  await f.run(["source","github","access","--edit","--apps","codex,antigravity","--yes"]);
  assert.deepEqual(f.calls.find(call=>call.body?.operation==="source_access").body.allowed,["codex"]);
  assert.deepEqual(f.calls.find(call=>call.body?.action==="enable").body,{action:"enable",accept_background_copilot:true});
  f.calls.length=0;await f.run(["source","github","access","--edit","--apps","antigravity","--preview"]);
  assert.equal(f.calls.some(call=>call.body),false);
  assert.equal(parseCliArgs(["app","antigravity","models","--edit","--yes"]).path[1],"antigravity");
});
