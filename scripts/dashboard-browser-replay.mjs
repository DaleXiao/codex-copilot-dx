// Real browser engines against an isolated local, synthetic dashboard.
// Playwright is supplied by the test environment, not a CCDX runtime dependency.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { createServiceControl } from "../src/service-control.mjs";
import { createApplicationControl } from "../src/application-control.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import { summarizeUsage } from "../src/usage-store.mjs";
import { statusSummary } from "../src/status-summary.mjs";
import { createActivityEvents, createChangeSignal } from "../src/activity-events.mjs";
import { writePredictionSettings } from "../src/native-prediction-profile.mjs";
import { handlePredictionOperation } from "../src/prediction-operations.mjs";
import { controlPrediction } from "../src/prediction-control.mjs";
import { requestApplication } from "../src/request-application.mjs";

const args = process.argv.slice(2);
const options = new Map();
for (let index = 0; index < args.length; index += 2) options.set(args[index], args[index + 1]);
assert.ok(path.isAbsolute(options.get("--playwright") || ""), "Supply --playwright /absolute/path/to/playwright/index.js");
const module = await import(pathToFileURL(options.get("--playwright")).href);
const playwright = module.default || module;
const output = options.get("--output");
if (output) await fs.mkdir(output, { recursive: true });
process.env.CCDX_DISABLE_USAGE = "1";
globalThis.fetch = async () => { throw Error("Real provider calls are forbidden"); };
let models = 0, summaries = 0;
let updateReads = 0, updateState = "checked", latestVersion = "1.2.4";
const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-dashboard-replay-"));
writePredictionSettings({ version: 1, enabled: true }, { home, env: {} });
let predictionActive = true, codexSource = "github", m365Enabled = true;
const accountChoices = ["a", "b"].map(letter => ({ id: letter.repeat(64), login: `${letter}@example.test`, tenant: `company-${letter}` }));
let companyAccount = accountChoices[0], accountChecks = 0, accountChanges = 0, refuseAccountChange = false;
let proxyFailure = false;
let modelActivity = 2, fixtureRevision = 0;
let extraRequests = [];
let flowRequests = [];
let contextReads = 0;
let contextLimit = 1000;
const contextFixture = () => ({ source: "run_context", sessions: [{ id: "0-session-1", application: "codex_app", provider: "github", model: "gpt-test", concurrent: false,
  points: [100, 200, 120].map((input, index) => ({ at: `2026-10-29T11:00:0${index}Z`, order: index * 10, finished: index * 10 + 1,
    input_tokens: input, context_window_tokens: contextLimit, cached_input_tokens: 60, request_id: `context-${index}`, outcome: "completed" })),
  compactions: [{ at: "2026-10-29T11:00:00Z", order: 0, elapsed_ms: 1000, outcome: "completed" },
    { at: "2026-10-29T11:00:02Z", order: 20, elapsed_ms: 2400, outcome: "completed" }] }],
  unassigned: [{ id: "0-request-2", application: "claude_app", provider: "m365", model: "external-test", input_tokens: 50, context_window_tokens: null, cached_input_tokens: null, at: "2026-10-29T10:00:00Z" }] });
const concurrentFlow = () => [
  { request_id: "flow-codex", application: requestApplication({ originator: "Codex Desktop" }), provider: "github", model: "gpt-test", first_output_ms: 100, upstream_attempts: 1, elapsed_ms: 1200 },
  { request_id: "flow-code", application: "claude_code", provider: "m365", model: "claude-test", first_output_ms: 200, upstream_attempts: 1, elapsed_ms: 1000 },
  { request_id: "flow-app", application: "claude_app", provider: "m365", model: "claude-other", first_output_ms: null, upstream_attempts: 2, elapsed_ms: 900 },
];
const brandedFlow = () => [...concurrentFlow(), {
  request_id: "flow-antigravity", application: "gemini_app", provider: "google", model: "gemini-test",
  first_output_ms: null, upstream_attempts: 1, elapsed_ms: 850,
}];
async function assertRequestAppIcons(page, width, palette) {
  const views = [
    ["#flow-apps .flow-app-icon, #flow-apps .flow-node-content:not(:has(.flow-app-icon))", width <= 460 ? "24px" : width <= 760 ? "26px" : "32px"],
    ["#context-body .recent-request-app", "20px"],
  ];
  for (const [selector, size] of views) {
    const marks = await page.locator(selector).evaluateAll(async nodes => {
      const readMark = async node => {
        const style = getComputedStyle(node, "::before");
        const brand = node.dataset.requestApp;
        if (!brand) return { plain: style.content === "none" };
        const image = new Image();
        image.src = style.backgroundImage.slice(4, -1).replace(/^["']|["']$/g, "");
        await image.decode();
        return { brand, width: style.width, height: style.height, radius: style.borderRadius, filter: style.filter };
      };
      return Promise.all(nodes.map(readMark));
    });
    assert.ok(marks.some(mark => mark.plain), "Other app labels keep their original appearance");
    assert.deepEqual(marks.filter(mark => mark.brand).sort((a, b) => a.brand.localeCompare(b.brand)),
      ["antigravity", "claude", "codex"].map(brand => ({
        brand, width: size, height: size, radius: "50%", filter: palette === "mono" ? "grayscale(1)" : "none",
      })));
  }
}
let signin = null, rejectIdentity = true;
const accountTools = {
  snapshot: () => structuredClone(signin), dispose() {},
  async check() { signin.online = { checked: true, ok: false, reason: rejectIdentity ? "github_token_invalid" : "copilot_access_denied", http_status: rejectIdentity ? 401 : 403,
    stages: { identity: rejectIdentity ? "invalid" : "passed", access: rejectIdentity ? "not_checked" : "unavailable", models: "not_checked" } };signin.checked_at = new Date().toISOString();return this.snapshot(); },
  async start() { signin.operation = { id: "synthetic-operation", state: "authorizing", user_code: "ABCD-EFGH", verification_uri: "https://github.com/login/device", expires_at: new Date(Date.now() + 900000).toISOString() };return this.snapshot(); },
  async cancel() { signin.operation = { id: "synthetic-operation", state: "cancelled", reason: "auth_cancelled" };return this.snapshot(); },
  async logout() { signin.saved = false;signin.online = null;return this.snapshot(); },
};
const localTools = {
  snapshot: () => ({ source: "local_tools" }),
  async check() { return { source: "local_tools", checked_at: new Date().toISOString(), checks: [
    { id: "codex-config", kind: "warn", message: "openai_base_url differs from CCDX" },
    { id: "provider", kind: "err", message: "Provider check rejected the request" },
  ] }; },
  preview: () => ({ revision: "synthetic-revision", managed_keys: ["openai_base_url"], backup: "config.toml.ccdx-doctor.bak", checks: [{ message: "Update CCDX-managed address" }] }),
  repair: () => ({ status: "verified", changed: true, local: { checked_at: new Date().toISOString(), checks: [{ id: "codex-config", kind: "ok", message: "Codex configuration checked" }] } }),
  network: () => ({ summary: "Proxy rules retained. TLS verification required." }),
  report: () => ({ source: "local_tools", checks: [], account: "[hidden]" }),
};
const networkDiagnostic = { source: "system", stage: "proxy_config", cause_code: "proxy_bypass_invalid" };
const clientVersions = { snapshot: () => ({ antigravity:[{name:"Gemini.app",version:"1.141.3.1394",build:"1394",changed_at:null}], checked_at: "2026-11-07T04:00:00.000Z",
  codex: [{ name: "ChatGPT.app", version: "26.1103.32239", build: "25471", cli_version: "0.167.0-alpha.3.2", changed_at: null }],
  claude: [{ name: "Claude.app", version: "4.23119.0", build: "101", previous: { version: "4.23118.0" }, changed_at: "2026-11-07T04:00:00.000Z" }] }),
  refresh: async () => {} };
let m365Preference = { model: "gpt-source", auto_review_model: "gpt-source", auto_review_effort: "low" };
let manualUpdates = 0;const imageActions = [], codexActions = [];let imageApp = { status: "stopped" }, codexPending = false;
let geminiAppState="stopped";
let geminiConfigurationReads=0;
const serviceControl = createServiceControl({ home, env: {}, clientVersions,
  applicationControlFactory: values => createApplicationControl({ ...values, platform: "darwin",
    inspect: async () => ({ apps: {
      codex: { ...imageApp, app: "/Applications/Codex.app" },
      claude_app: { status: "stopped", app: "/Applications/Claude.app" },
      antigravity: { status: geminiAppState, version: "synthetic", app: "/Applications/Gemini.app" },
    }, processes: [] }),
    configuration: id => {
      if (id === "antigravity") geminiConfigurationReads++;
      return { state: "configured", revision: "synthetic" };
    }, connections: async () => [],
    control: async () => { throw Error("Native application control is forbidden"); },
    exec: async () => { throw Error("Native application launch is forbidden"); },
    inspectGemini: async () => { throw Error("Native application inspection is forbidden"); },
  }),
  imageHostControl: async (operation, options) => {
    imageActions.push(operation);
    if (operation === "check") return { status: "checked", app: { ...imageApp }, connection: { state: "verified", scope: "node_loopback", app_path: "unconfirmed" } };
    if (operation === "repair") return { status: "prepared", app: { ...imageApp } };
    throw new Error("Unexpected image operation");
  },
  codexLaunchControl: async (operation, options) => {
    codexActions.push({ operation, intent: options.intent, confirmed: options.confirmed });
    if (operation === "check") return { status: "checked", app: { ...imageApp } };
    if (operation === "open") { imageApp = { status: "running", host: "unconfirmed", needs_restart: true };return { status: "opened_new_chat_required", app: { status: "unknown" } }; }
    if (operation === "restart") {
      assert.equal(options.confirmed, true);imageApp = { status: "running", host: "connected", tool_registration: "observed", needs_restart: false };
      writePredictionSettings({ version: 1, enabled: true, displayPending: codexPending }, { home, env: {} });
      return codexPending ? { status: "opened_with_pending", prediction_pending: true, app: { status: "unknown" } }
        : { status: "opened_new_chat_required", app: { status: "unknown" } };
    }
    if (operation === "focus") return { status: "focused", app: { ...imageApp } };
    throw new Error("Unexpected Codex operation");
  },
  manualUpdate: () => { manualUpdates++;return { status: "queued" }; },
  predictionControl: (operation, opts) => controlPrediction(operation, { ...opts, nativeOperation: handlePredictionOperation, platform: "darwin", exec: () => { throw Object.assign(Error("closed"), { status: 1 }); } }),
  readImages: () => ({}), readPrediction: () => ({ enabled: true }),
  clientIntegration: { snapshot: () => ({ prediction: { configured: true, bridge: "running", active: predictionActive } }), setPredictionActive(value) { predictionActive = value; }, start: async () => null, fix: async () => {} },
  providerRuntime: { snapshot: () => ({ codex_provider: codexSource, github: { preference: { model: "gpt-6.1-sol", reasoningEffort: "low" } }, m365: { preference: m365Preference, state: m365Enabled ? "ready" : "disabled", enabled: m365Enabled, account: { ...companyAccount, selection_source: "manual" } } }),
    async action(input) {
      if (input.action === "switch") { codexSource = input.provider;if (input.provider === "m365") m365Preference = { ...m365Preference, model: input.model, ...(input.auto_review_model ? { auto_review_model: input.auto_review_model, auto_review_effort: input.auto_review_effort } : {}) }; }
      else if (input.action === "auto-review") m365Preference = { ...m365Preference, auto_review_model: input.model, auto_review_effort: input.effort };
      else if (input.action === "account") {
        accountChanges++;
        if (refuseAccountChange) throw Object.assign(Error("Model access denied"), { code: "m365_llm_permission_unavailable", statusCode: 403 });
        companyAccount = accountChoices.find(value => value.id === input.account_id);
      }
      else m365Enabled = input.action === "on";
    } },
});
const records = Array.from({ length: 10 }, (_, index) => ({ ts: new Date(Date.now() - index * 86400000).toISOString(),
  provider: index % 2 ? "m365" : "github", model: index % 2 ? "claude-opus-5.5" : "gpt-6.1-sol",
  usage: { input_tokens: 100 * (index + 1), cached_input_tokens: 50, output_tokens: 20, total_tokens: 120 + 100 * index } }));
const providerState = () => [
  { id: "github", name: "GitHub Copilot", selection: { codex: true, models_required: false }, enabled: true, state: "ready", clients: [{ id: "codex", name: "Codex App", selected: codexSource === "github", state: "configured" }] },
  { id: "m365", name: "Microsoft 365", selection: { codex: true, models_required: true }, enabled: true,
    state: proxyFailure ? "unavailable" : "ready", ...(proxyFailure ? { reason: "m365_proxy_settings_unsupported", network_diagnostic: networkDiagnostic } : {}), auth: { state: "authorized", account: "synthetic@example.test" },
    clients: [{ id: "codex", name: "Codex App", selected: codexSource === "m365", state: "ready" },
      { id: "claude_app", name: "Claude App", state: "configured", gateway: "running" },
      { id: "claude_code", name: "Claude Code", state: "preserved", gateway: "running" }], requests: { completed: 3, incomplete: 1, failed: 2 } },
  { id: "third", name: "Third source", enabled: false, state: "disabled", clients: [] },
];
const geminiBase=()=>({data:["gemini-4-carbon","gemini-4-argon"].map((id,index)=>({id,supported_endpoints:["/chat/completions"],capabilities:{supports:{reasoning_effort:["low","medium","high"]},limits:{max_context_window_tokens:index?1050000:1000000}}}))});
const geminiRegistry={models:geminiBase()};let geminiExpand=false,geminiRefreshFailure=false,geminiRefreshes=0;
const handler = createAdapterHandler({ env:{},
  codexModelRegistry:geminiRegistry,
  antigravityOptions:{googleFetch:async()=>Response.json({models:{native:{model:"NATIVE"}},defaultAgentModelId:"native"}),inspect:async()=>({status:geminiAppState,version:"synthetic",pids:[],app:"/Applications/Gemini.app"})},
  dashboardOptions: { home, env: {}, serviceControl, accountTools, localTools,
  updateStatusFn: async () => { updateReads++;return { source: "release_status", status: updateState,
    current: { version: "1.2.3", published_at: "2026-10-19T02:36:27Z" }, latest: { version: latestVersion, published_at: "2026-10-19T10:00:00Z" },
    update_available: updateState === "checked" && latestVersion !== "1.2.3", checked_at: "2026-10-19T10:00:00Z" }; },
  providerStateFn: providerState,
  providerAccountsFn: async () => { accountChecks++;return { accounts: accountChoices.map(value => ({ ...value, selected: value.id === companyAccount.id })) }; },
  providerCatalogFn: async ({ provider }) => {
    if (provider === "github") return null;
    if (provider === "third") throw Object.assign(Error("Unavailable"), { code: "m365_disabled", statusCode: 503 });
    if (proxyFailure) throw Object.assign(Error("Bearer NEVER_EXPOSE"), { code: "m365_proxy_settings_unsupported", statusCode: 502, network_diagnostic: { ...networkDiagnostic, raw: "NEVER_EXPOSE" } });
    return { source: "catalog", checkedAt: new Date().toISOString(), advertised: 3, upstreamHost: "Microsoft 365",
      catalogRead: { source: "network", checked_at: new Date().toISOString(), total: 3, claude: 1, gpt: 2, filtered: 0, http_status: 200,
        http_revalidation_requested: true, request_id: "synthetic-catalog-request" }, models: [
      { id: "claude-opus-5.5", vendor: "Anthropic", endpoints: ["messages"], clients: ["claude_app", "claude_code"], reasoning_efforts: ["low", "high"], selectable: true,
        client_visibility: [{ client: "codex", reason: "protocol_unsupported" }] },
          { id: "gpt-source", vendor: "OpenAI", endpoints: ["responses"], clients: ["codex"], reasoning_efforts: ["low"], auto_review_efforts: ["low"], selectable: true },
      { id: "gpt-second", vendor: "OpenAI", endpoints: ["responses"], clients: ["codex"], reasoning_efforts: ["low"], auto_review_efforts: ["low"], selectable: true },
    ] };
  },
  liveModelsFn: async () => {
    models++;geminiRefreshes++;
    if (geminiRefreshFailure) throw Error("Synthetic catalog unavailable");
    if (geminiExpand) geminiRegistry.models = { data: [...geminiBase().data, {
      id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", supported_endpoints: ["/chat/completions"],
      capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] }, limits: { max_context_window_tokens: 1048576 } },
    }] };
    return { models: [{ id: "gpt-6.1-sol", vendor: "OpenAI", endpoints: ["responses"], clients: ["codex"], auto_review_efforts: ["low", "high"], preview: false }], advertised: 1, upstreamHost: "synthetic.local" }; },
  authStatusFn: () => ({ profiles: { codex: { configured: true, valid: true, login: "synthetic_user" } } }),
  usageSummaryFn: async options => { summaries++; const selected = records.filter(record => (!options?.provider || record.provider === options.provider) && (!options?.recordFilter || options.recordFilter(record)));
    for (const record of selected) options?.onRecord?.(record, summarizeUsage([record])); return summarizeUsage(selected, { provider: options?.provider }); },
} });
function dashboardSnapshot() {
  return { ok: true, name: "codex-copilot-dx", version: "synthetic", instance_id: "dashboard-replay", activity_revision: fixtureRevision, pid: 1, uptime_ms: 1000,
      requests: { total: 1, active: 0 }, model_activity: { active: modelActivity }, models: { models: 1, source: "synthetic" },
      image_generation: { succeeded: 0, active: 0, failed: 0, delivery_failures: 0 },
      stream_performance: { active_requests: flowRequests, active_total: flowRequests.length, recent_requests: [...extraRequests, { at: "2026-10-21T05:51:08Z", request_id: "synthetic-recent", provider: "github", model: "gpt-test", outcome: "completed",
        context: { payload_bytes: 1048576, images: 0, input_tokens: 150, context_window_tokens: 1000, source_queue_ms: 20, body_queue: { wait_ms: 108247, outcome: "admitted", reason: "body_budget", length_known: false, requested_bytes: 33554432, active_bytes: 211918, limit_bytes: 33554432 } } },
        { request_id: "synthetic-unknown", model: "<script>not-html</script>", outcome: "failed", http_status: 409, context: {} }], by_route: { responses: {
        ttft_ms: { avg: 1250, samples: 3, p50: 1400, p95: 2000, percentiles_estimated: true }, output_tokens_per_second: { avg: 123.4, samples: 2, unit: "token/s" },
      } } },
      response_failures: { recent:[{provider:"m365",code:"synthetic_error",model:"gpt-test",retried:false}] },
      http_errors: { by_category: { inference: 1, capability: 2, protocol: 2, route: 3, other: 0 },
        history: { total: 2, groups: [{ application: "codex_app", model: "gpt-test", phase: "upstream", count: 2,
          last: { at: "2026-10-26T01:29:00Z", request_id: "history-replay" } }] },
        capability_recent: ["upstream_http", "capability_cache"].map((origin, i) => ({ at: `2026-10-26T01:29:0${i}Z`, request_id: `count-${i}`, route: "messages_count_tokens", provider: "github", model: "count-replay", code: "ccdx_api_count_tokens_unavailable", http_status: 404, origin, upstream_attempts: i ? 0 : 1 })),
        route_recent: [{ at: "2026-10-26T01:29:00Z", request_id: "path-replay", route: "not_found", code: "http_404", http_status: 404, target: "/.well-known/oauth-authorization-server" }] },
      providers: { codex_provider: "github", m365: { state: "ready", account: { login: "synthetic@example.test" }, models: { claude: 10, gpt: 5 },
        claude: { base_url: `http://127.0.0.1:${server.address().port}/anthropic`, gateway: "running", requests: { completed: 3, incomplete: 1, failed: 2 }, clients: { code: "configured", app: "configured" } } } },
      runtime_usage: { records: 4, input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, cache_hit_rate: 0.2, cache_hit_rate_partial: false },
      process: { rss_bytes: 123456, heap_used_bytes: 34567 },
      response_history: { bytes: 0, maxBytes: 67108864 }, client_integrations: { prediction: { configured: false, bridge: "stopped" } } };
}
const fixtureChanges = createChangeSignal();
const fixtureEvents = createActivityEvents({ sources: [fixtureChanges], snapshot: () => ({ ...dashboardSnapshot(), scope: "activity" }) });
const server = http.createServer((req, res) => {
  if (req.url === "/_ccdx/activity") { fixtureEvents.serve(req, res);return; }
  if (req.url === "/_ccdx/ui/context") { contextReads++;res.writeHead(200, { "content-type": "application/json" });res.end(JSON.stringify(contextFixture()));return; }
  if (req.url.startsWith("/_ccdx/ui/animation")) {
    res.writeHead(200, { "content-type": "application/json" });
    const frames = !req.url.includes("frames=0");
    res.end(JSON.stringify({ theme: serviceControl.snapshot().theme, source: "settings", disabled_by_environment: false,
      themes: ["comet", "twin"].map(id => ({ id, label: id === "comet" ? "Comet" : "Twin", default: id === "comet",
        ...(frames ? { frames: [{ ansi: "[●··]", delay_ms: 100 }], loop_pause_ms: 100 } : {}) })) }));
    return;
  }
  if (req.url.split("?")[0] === "/_ccdx/status") {
    res.writeHead(200, { "content-type": "application/json" });
    fixtureRevision++;const snapshot = dashboardSnapshot();fixtureChanges.changed();
    res.end(JSON.stringify(req.url.includes("scope=summary") ? { ...statusSummary(snapshot), activity_revision: snapshot.activity_revision } : snapshot));
    return;
  }
  handler(req, res);
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const results = [];
try {
  for (const engine of (options.get("--engines") || "chromium,webkit").split(",")) {
    const browser = await playwright[engine].launch({ headless: true, ...(options.get("--channel") ? { channel: options.get("--channel") } : {}), ...(options.get("--executable") ? { executablePath: options.get("--executable") } : {}) });
    try {
      for (const language of (options.get("--languages") || "en,zh").split(","))
        for (const theme of (options.get("--themes") || "dark,light").split(","))
          for (const width of (options.get("--widths") || "420,1280").split(",").map(Number))
            for (const palette of (options.get("--palettes") || "green,klein,pink,mono").split(",")) {
        const caseName = JSON.stringify({ engine, language, theme, palette, width });
        console.log(`Browser case: ${caseName}`);
        const startedAt = performance.now();
        let phase = "first-paint";
        const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "no-preference" });
        // Node's clock remains live when page.clock virtualizes browser timers.
        const watchdog = setTimeout(() => {
          console.error(`Browser case exceeded 120 seconds: ${caseName}`);
          void page.close().catch(() => {});
        }, 120000);
        watchdog.unref();
        page.setDefaultTimeout(15000);
        const errors = [];
        const machineLoads = [];
        const loaderLoads = [];
        const connectionLoads = [];
        page.on("request", request => {
          const url = new URL(request.url());
          if (url.pathname === "/tool-activity-machines.js") machineLoads.push(url);
          if (url.pathname === "/tool-activity-loader.js") loaderLoads.push(url);
          if (url.pathname === "/connections.js") connectionLoads.push(url);
        });
        page.on("pageerror", error => { errors.push(error.message);console.error("Page error:", error.stack || error.message); });
        page.on("response", response => { if (/\.(?:js|css)$/.test(new URL(response.url()).pathname) && response.status() >= 400) errors.push(`Asset ${response.status()}: ${response.url()}`); });
        try {
        signin = { source: "account_tools", configured: true, saved: true, login: "synthetic_user", store: "legacy", online: null, checked_at: null, operation: null };
        await page.addInitScript(({ language, theme, palette }) => { localStorage.setItem("ccdx.dashboard.palette", palette); localStorage.setItem("ccdx.dashboard.language", language); localStorage.setItem("ccdx.dashboard.theme", theme); }, { language, theme, palette });
        await page.addInitScript(() => {
          window.clipboardWrites = [];window.clipboardBlocked = false;window.clipboardStartedCode = null;
          window.ClipboardItem = class { constructor(data) { this.data = data; } };
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
            async write(items) { window.clipboardStartedCode = document.getElementById("github-user-code")?.textContent;
              if (window.clipboardBlocked) throw Error("Synthetic clipboard denial");
              window.clipboardWrites.push(await (await items[0].data["text/plain"]).text()); },
            async writeText(text) { if (window.clipboardBlocked) throw Error("Synthetic clipboard denial");window.clipboardWrites.push(text); },
          } });
          window.atomMotions = [];window.chartMotions = [];
          const animate = Element.prototype.animate;
          Element.prototype.animate = function(frames, options) {
            if (this.id === "status-icon") window.atomMotions.push({ frames, options });
            if (this.matches(".bar-stack, .daily-curve")) window.chartMotions.push({ frames, options });
            return animate.call(this, frames, options);
          };
        });
        await page.clock.install();
        codexSource = "m365";m365Enabled = true;companyAccount = accountChoices[0];accountChecks = 0;accountChanges = 0;refuseAccountChange = false;
        proxyFailure = false;
        geminiAppState="stopped";modelActivity = 2;
        geminiRegistry.models=geminiBase();geminiExpand=false;geminiRefreshFailure=false;
        extraRequests = [];
        flowRequests = [];
        updateReads = 0;updateState = "checked";latestVersion = "1.2.4";
        m365Preference = { model: "gpt-source", auto_review_model: "gpt-source", auto_review_effort: "low" };
        await serviceControl.action({ action: "preferences", revision: serviceControl.snapshot().preferences.revision, values: { terminal_animation: "comet", terminal_color_theme: "green", open_webui: true, nightly_updates: false, auto_save_settings: true } });
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.locator("#page-title").waitFor();
        const fonts = await page.locator("#page-title").evaluate(node => getComputedStyle(node).fontFamily);
        assert.match(fonts, /^Geist,/);
        const geistLoaded = await page.evaluate(async () => (await document.fonts.load('400 13px Geist', 'CCDX')).some(font => font.status === "loaded"));
        assert.equal(geistLoaded, true);
        assert.match(fonts, /Microsoft YaHei UI/);assert.match(fonts, /PingFang SC/);
        if (engine === "chromium" && process.platform === "win32" && language === "zh") {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("DOM.enable");await cdp.send("CSS.enable");
          const { root } = await cdp.send("DOM.getDocument");
          const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#page-title" });
          const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
          assert.ok(fonts.some(font => /Microsoft YaHei/i.test(font.familyName) && font.glyphCount > 0), `Chinese uses a Windows sans-serif face: ${JSON.stringify(fonts)}`);
          await cdp.detach();
        }
        if (palette === "mono") {
          const colors = await page.locator("body").evaluate(node => {
            const css = getComputedStyle(node);return { page: css.backgroundColor, text: css.color, accent: css.getPropertyValue("--accent").trim() };
          });
          assert.equal(colors.page, theme === "light" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)");
          assert.equal(colors.text, theme === "light" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)");
        }
        await page.waitForFunction(() => document.getElementById("provider-clients").rows.length === 4);
        assert.equal(await page.evaluate(() => atomMotions.length), 1);
        assert.equal(await page.evaluate(() => atomMotions[0].options.duration), 450);
        assert.equal(await page.locator(".sidebar-brand #status-icon").count(), 1);
        assert.equal(await page.locator("h1 #status-icon").count(), 0);
        assert.equal(await page.locator(".sidebar nav a .nav-icon").count(), 9);
        assert.equal(await page.locator(".sidebar nav a .nav-icon").evaluateAll(icons => icons.every(icon => {
          const bounds = icon.getBoundingClientRect();
          return bounds.width === 18 && bounds.height === 18;
        })), true);
        assert.equal(await page.locator('[data-route="gemini"] .nav-icon').count(), 1);
        assert.equal(await page.locator('[data-view="gemini"]').count(), 1);
        assert.equal(await page.locator("#open-animation").count(), 0);
        assert.match(await page.locator("#source-summary").innerText(), /3/);
        assert.equal(await page.locator("#source-detail span").count(), 3);
        assert.match(await page.locator("#source-detail").innerText(), /GitHub Copilot.*Microsoft 365.*Third source/s);
        assert.doesNotMatch(await page.locator("#source-detail").innerText(), /→|Codex|Claude/);
        assert.equal(await page.locator("#provider-clients tr").count(), 4, "Each app has one row rather than one per source");
        assert.match(await page.locator("#provider-clients tr").first().innerText(), /Codex App.*Microsoft 365/s);
        const assertAutoRefreshCentered = async () => {
          const geometry = await page.evaluate(() => {
            const button = document.getElementById("auto-refresh").getBoundingClientRect();
            const textRange = document.createRange();textRange.selectNodeContents(document.getElementById("auto-refresh-label"));
            const text = textRange.getBoundingClientRect();
            return { x: text.x + text.width / 2 - button.x - button.width / 2,
              y: text.y + text.height / 2 - button.y - button.height / 2 };
          });
          assert.ok(Math.abs(geometry.x) <= 2 && Math.abs(geometry.y) <= 2,
            `Auto refresh text must be centered, not just its span: ${JSON.stringify(geometry)}`);
        };
        const brandIcon = await page.locator(".sidebar-brand #status-icon").boundingBox();
        const brandText = await page.locator(".sidebar-brand .brand-name").boundingBox();
        const sidebarToggle = page.locator("#sidebar-toggle");
        const toggleBox = await sidebarToggle.boundingBox();
        assert.ok(toggleBox && toggleBox.x > brandText.x + brandText.width &&
          Math.abs(toggleBox.y + toggleBox.height / 2 - brandText.y - brandText.height / 2) <= 1, "Toggle sits to the right of the centered wordmark");
        assert.equal(machineLoads.length, 0, "Overview does not request the tool animation renderer");
        assert.equal(connectionLoads.length, 0, "Overview does not request the connection editor");
        assert.ok(brandIcon && brandText && Math.abs(brandIcon.y + brandIcon.height / 2 - brandText.y - brandText.height / 2) <= 1,
          "Sidebar brand icon and text must share a vertical center at every viewport");
        if (output && language === "zh" && palette === "mono") await page.locator(".sidebar-brand").screenshot({ path: path.join(output, `${engine}-${width}-${theme}-brand.png`) });
        for (const selector of ["#refresh", "#auto-refresh"]) assert.equal((await page.locator(selector).boundingBox()).height, 32, "Compact desktop controls retain their target height");
        await assertAutoRefreshCentered();
        assert.ok(brandIcon && brandIcon.width >= 40 && brandIcon.height >= 40 && brandIcon.x >= 0 && brandIcon.x + brandIcon.width <= width);
        await page.locator("#refresh").click();
        await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.evaluate(() => atomMotions.length), 2);
        await page.locator(".sidebar-brand #status-icon").click();
        assert.equal(await page.evaluate(() => atomMotions.length), 3, "Clicking the logo plays one rotation");
        assert.equal(await page.evaluate(() => location.hash), "#overview", "Logo navigation stays intact");
        await page.waitForFunction(() => document.activeElement?.id === "main-content");
        await page.locator(".sidebar-brand").focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => atomMotions.length === 4);
        assert.equal(await page.evaluate(() => atomMotions.length), 4, "Keyboard activation also plays the logo motion");
        await page.evaluate(() => { for (let index = 0; index < 10; index++) document.querySelector(".sidebar-brand").click(); });
        assert.equal(await page.locator("#status-icon").evaluate(node => node.getAnimations().length), 1, "Rapid clicks replace the current rotation");
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        assert.equal(await page.locator("html").getAttribute("lang"), language === "zh" ? "zh-CN" : "en");
        const nav = async route => { await page.locator(`[data-route="${route}"]`).click();await page.locator(`[data-view="${route}"]`).waitFor({ state: "visible" }); };
        // HTTP diagnostics and SSE are independent. Wait for the actual synthetic
        // activity revision instead of assuming an HTTP response delivered its push.
        const refreshStatus = async () => {
          const result = await page.evaluate(async () => {
            const key = statusResourceKey();await dashboardRefresh.state(key).pending;
            const data = await dashboardRefresh.refresh(key, { force: true });
            return { revision: data.activity_revision, push: dashboardRefresh.automatic && document.visibilityState === "visible" };
          });
          if (result.push) await page.waitForFunction(revision => liveActivity.current?.activity_revision >= revision, result.revision);
        };
        // Long/short modules, status labels and scrolling must not resize the shared shell.
        const layout = await page.locator(".topbar").boundingBox();
        const titleTop = (await page.locator(".intro").boundingBox()).y;
        const languageStyle = await page.locator("#language-toggle").evaluate(node => ({ whiteSpace: getComputedStyle(node).whiteSpace, shrink: getComputedStyle(node).flexShrink, width: node.getBoundingClientRect().width,
          lines: (() => { const range = document.createRange();range.selectNodeContents(node);return range.getClientRects().length; })() }));
        assert.equal(languageStyle.whiteSpace, "nowrap");assert.equal(languageStyle.shrink, "0");assert.ok(languageStyle.width >= 40);assert.equal(languageStyle.lines, 1, "中文 / EN stays on one line");
        const automaticWidth = (await page.locator("#auto-refresh").boundingBox()).width;
        assert.ok(automaticWidth <= (language === "zh" ? 125 : 160), "Auto refresh uses localized content width");
        await page.locator("#auto-refresh").click();
        assert.equal((await page.locator("#auto-refresh").boundingBox()).width, automaticWidth, "On/off does not change button width");
        await assertAutoRefreshCentered();
        await page.locator("#auto-refresh").click();await assertAutoRefreshCentered();
        for (const route of ["codex", "claude", "usage", "requests", "checks", "overview"]) {
          phase = "navigation:" + route;
          await nav(route);
          const header = await page.locator(".topbar").boundingBox();
          assert.equal(header.height, layout.height, `Header height is stable in ${route}`);
          assert.equal(header.x, layout.x, `Header x is stable in ${route}`);
          assert.equal((await page.locator(".intro").boundingBox()).y, titleTop, `Title y is stable in ${route}`);
          assert.equal(await page.evaluate(() => scrollY), 0, `Navigation returns ${route} to the top`);
        }
        await page.evaluate(() => window.scrollTo(0, 200));
        const beforeRefreshScroll = await page.evaluate(() => scrollY);
        await refreshStatus();
        assert.equal(await page.evaluate(() => scrollY), beforeRefreshScroll, "Status refresh preserves scroll");
        assert.equal((await page.locator(".topbar").boundingBox()).y, Math.max(0, layout.y - beforeRefreshScroll), "Header sticks after reaching the viewport top");
        await nav("overview");
        await page.waitForFunction(() => document.getElementById("model-activity").dataset.state === "active").catch(async error => {
          console.error("Activity diagnostics", { errors, state: await page.locator("#model-activity").getAttribute("data-state"), api: await page.evaluate(() => typeof globalThis.ccdxDashboardActivity), snapshot: await page.evaluate(async () => (await (await fetch("/_ccdx/status")).json()).model_activity) });
          throw error;
        });
        assert.equal(await page.locator("#model-activity .activity-dots i").count(), 5);
        assert.equal(await page.locator(".activity-lamp").evaluate(node => getComputedStyle(node).width), "4px");
        assert.equal(await page.locator(".activity-lamp").evaluate(node => getComputedStyle(node, "::before").content), "none");
        const overviewTop = (await page.locator('[data-view="overview"] .overview').boundingBox()).y;
        if (output && language === "zh" && width === 1280 && palette === "pink") await page.screenshot({ path: path.join(output, `${engine}-pink-${theme}-overview-active.png`), fullPage: true });
        modelActivity = 0;await page.locator("#refresh").click();
        await page.waitForFunction(() => document.getElementById("model-activity").dataset.state === "idle");
        assert.equal((await page.locator('[data-view="overview"] .overview').boundingBox()).y, overviewTop);
        assert.equal(await page.locator(".activity-lamp").evaluate(node => getComputedStyle(node, "::before").animationName), "activity-breathe");
        await page.route("**/_ccdx/status*", route => route.fulfill({ status: 503, contentType: "application/json", body: '{}' }));
        await page.locator("#refresh").click();
        await page.waitForFunction(() => document.getElementById("connection").classList.contains("bad"));
        assert.equal(await page.locator("#model-activity").getAttribute("data-state"), "idle", "A failed diagnostic read does not invalidate healthy SSE activity");
        await page.unroute("**/_ccdx/status*");await page.locator("#refresh").click();
        await page.waitForFunction(() => document.getElementById("model-activity").dataset.state === "idle");
        assert.match(await page.locator("#runtime-usage").innerText(), /100/);
        assert.equal(await page.locator("#runtime-cache-hit").innerText(), "20.0%");
        assert.equal(await page.locator('[data-view]:visible').count(), 1);
        await nav("codex");
        const startup=await page.locator("#codex-auto-launch-row").evaluate(row=>{
          const label=row.querySelector("label"), toggle=row.querySelector("input"), hint=row.querySelector(".hint");
          const labelBox=label.firstElementChild.getBoundingClientRect(), toggleBox=toggle.getBoundingClientRect(), hintBox=hint.getBoundingClientRect();
          return { gap:toggleBox.left-labelBox.right, noteGap:hintBox.left-toggleBox.right,
            wrapped:hintBox.top>=label.getBoundingClientRect().bottom, hintSize:parseFloat(getComputedStyle(hint).fontSize),
            labelSize:parseFloat(getComputedStyle(label).fontSize), description:toggle.getAttribute("aria-describedby") };
        });
        assert.ok(startup.gap>=0&&startup.gap<18,"Codex startup label stays close to its switch");
        assert.ok(startup.wrapped||startup.noteGap>=0&&startup.noteGap<18,"Codex startup note stays with its switch");
        assert.ok(startup.hintSize<startup.labelSize);
        assert.equal(startup.description,"codex-auto-launch-note");
        await page.locator("#codex-performance > summary").click();
        assert.match(await page.locator("#ttft").innerText(), /1250\.0 ms/);
        assert.match(await page.locator("#tpot").innerText(), /123\.4 token\/s/);
        imageApp = { status: "stopped" };await page.locator("#additional-capabilities > summary").click();
        await page.locator("#setting-image_enabled").waitFor({ state: "visible" });
        await page.waitForFunction(() => !document.getElementById("setting-image_enabled").disabled);
        await page.waitForFunction(() => /File delivery failed|文件交付失败/i.test(document.getElementById("image-detail").textContent));
        const imageMetric = await page.locator("#image-detail").evaluate(node => {
          const range = document.createRange();range.selectNodeContents(node);
          return { text: node.textContent, lines: range.getClientRects().length, overflow: document.documentElement.scrollWidth > innerWidth };
        });
        assert.doesNotMatch(imageMetric.text, /\n/);assert.equal(imageMetric.overflow, false);
        if (width >= 1280) assert.equal(imageMetric.lines, 1, "Image delivery metrics stay on one line when there is room");
        await page.waitForFunction(() => document.getElementById("image-open").getAttribute("data-i18n") === "image_open" && !document.getElementById("image-check").disabled);
        const imageBefore = await page.locator("#setting-image_enabled").isChecked();
        await page.locator("#setting-image_enabled").setChecked(!imageBefore);
        await page.waitForFunction(value => !document.getElementById("setting-image_enabled").disabled && document.getElementById("setting-image_enabled").checked === value, !imageBefore);
        await page.locator("#setting-image_enabled").setChecked(imageBefore);
        await page.waitForFunction(() => !document.getElementById("setting-image_enabled").disabled);
        for (const operation of ["check", "repair"]) {
          await page.locator("#image-" + operation).click();
          await page.waitForFunction(operation => !document.getElementById("image-" + operation).disabled && document.getElementById("image-action-note").dataset.operation === operation, operation);
          assert.equal(imageActions.at(-1), operation);
          assert.equal(await page.locator("#image-action-note").isVisible(), true);
        }
        await page.locator("#image-open").click();
        await page.waitForFunction(() => document.getElementById("image-action-note").dataset.operation === "open" && !document.getElementById("image-open").disabled);
        assert.equal(codexActions.at(-1).operation, "open");assert.equal(codexActions.at(-1).intent, "image");
        await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("image-open").getAttribute("data-i18n") === "image_restart" && !document.getElementById("image-open").disabled);
        assert.equal(await page.locator("#image-restart-warning").isVisible(), true);
        await page.locator("#image-open").click();
        await page.waitForFunction(() => document.getElementById("image-action-note").dataset.operation === "restart" && !document.getElementById("image-open").disabled);
        assert.deepEqual(codexActions.at(-1), { operation: "restart", intent: "image", confirmed: true });
        await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("image-open").getAttribute("data-i18n") === "image_focus" && !document.getElementById("image-open").disabled);
        assert.equal(await page.locator("#image-restart-warning").isVisible(), false);
        await page.locator("#image-open").click();
        await page.waitForFunction(() => document.getElementById("image-action-note").dataset.operation === "focus" && !document.getElementById("image-open").disabled);
        assert.equal(codexActions.at(-1).operation, "focus");
        writePredictionSettings({ version: 1, enabled: true, displayPending: true }, { home, env: {} });
        imageApp = { status: "running", host: "connected", tool_registration: "observed", needs_restart: true };
        await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("prediction-open").getAttribute("data-i18n") === "image_restart" && !document.getElementById("prediction-open").disabled);
        const predictionRepair = page.locator("#prediction-settings > .tool-details");
        await predictionRepair.evaluate(node => { node.open = false; });
        assert.equal(await page.locator("#prediction-open").isVisible(), false);
        assert.equal(await page.locator("#prediction-restart-warning").isVisible(), false);
        assert.equal(await page.locator("#prediction-continue").isVisible(), true);
        await predictionRepair.evaluate(node => { node.open = true; });
        assert.equal(await page.locator("#prediction-restart-warning").isVisible(), true);
        await page.locator("#prediction-open").click();
        await page.waitForFunction(() => document.getElementById("prediction-open-note").dataset.operation === "restart" && !document.getElementById("prediction-open").disabled);
        assert.deepEqual(codexActions.at(-1), { operation: "restart", intent: "prediction", confirmed: true });
        codexPending = true;imageApp = { status: "running", host: "connected", needs_restart: true };
        await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("prediction-open").getAttribute("data-i18n") === "image_restart" && !document.getElementById("prediction-open").disabled);
        await page.locator("#prediction-open").click();
        await page.waitForFunction(() => document.getElementById("prediction-open-note").getAttribute("data-i18n") === "codex_action_prediction_pending");
        assert.match(await page.locator("#prediction-open-note").innerText(), /still need repair|仍需修复/);
        imageApp = { status: "running", host: "connected", needs_restart: true };
        await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("prediction-open").getAttribute("data-i18n") === "image_restart" && !document.getElementById("prediction-open").disabled);
        await page.route("**/_ccdx/ui/settings", route => route.request().method() === "POST" && route.request().postDataJSON()?.action === "codex_app"
          ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "synthetic restart refused" }) }) : route.continue());
        await page.locator("#prediction-open").click();
        await page.waitForFunction(() => document.getElementById("prediction-open-note").textContent.includes("synthetic restart refused"));
        assert.equal(await page.locator("#prediction-open-note").isVisible(), true);
        assert.doesNotMatch(await page.locator("#prediction-action-note").textContent(), /synthetic restart refused/);
        await page.unroute("**/_ccdx/ui/settings");
        codexPending = false;writePredictionSettings({ version: 1, enabled: true, displayPending: false }, { home, env: {} });
        imageApp = { status: "unsupported" };await page.locator("#image-check").click();
        await page.waitForFunction(() => document.getElementById("prediction-open").getAttribute("data-i18n") === "prediction_open" && !document.getElementById("prediction-open").disabled);
        await page.locator("#prediction-open").click();
        await page.waitForFunction(() => document.getElementById("prediction-open-note").textContent.includes("Prediction bridge is unavailable"));
        assert.equal(await page.locator("#prediction-open-note").isVisible(), true);
        if (output && width === 1280 && language === "zh") { await page.evaluate(() => window.scrollTo(0, 0));await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-codex.png`), fullPage: true }); }
        await nav("claude");
        assert.match(await page.locator("#claude-route").textContent(), /\/anthropic/);
        assert.equal(await page.locator("#claude-clients tr").count(), 2);
        await nav("models");await page.locator("#model-provider-m365").click();
        await page.locator("#m365-source-access").waitFor({ state: "visible" });
        assert.equal(codexSource, "m365", "Opening source management does not switch routing");
        await nav("codex");
        await page.waitForFunction(() => document.getElementById("source-provider").value === "m365" && document.getElementById("source-model").value === "gpt-source");
        assert.equal(await page.locator("#source-review").inputValue(), "gpt-source");
        assert.equal(await page.locator("#legacy-source-controls").isHidden(), true, "Source selection moved to application model bindings");
        for (const selector of ["#source-review", "#source-review-effort", "#save-review"]) assert.equal((await page.locator(selector).boundingBox()).height, 32);
        if (width <= 640) {
          const navPadding = await page.locator('.sidebar nav a').evaluateAll(links => links.map(link => getComputedStyle(link).paddingLeft));
          assert.equal(new Set(navPadding).size, 1, "Narrow app links use the same inset as other navigation");
        } else {
          const childIndent = await page.locator('[data-route="codex"]').evaluate(node => parseFloat(getComputedStyle(node).paddingLeft));
          assert.ok(childIndent > 12, "Desktop navigation retains the app group indent");
        }
        await page.locator("#source-review").selectOption("gpt-second");
        await page.evaluate(() => dashboardRefresh.refresh("auth", { force: true }));await page.locator("#refresh").click();
        await page.waitForFunction(() => !document.getElementById("refresh").disabled && !document.getElementById("save-review").disabled);
        assert.equal(await page.locator("#source-review").inputValue(), "gpt-second", "Refresh keeps the unsaved review choice");
        await page.locator("#save-review").click();await page.waitForFunction(() => !document.getElementById("save-review").disabled);
        assert.equal(m365Preference.auto_review_model, "gpt-second");
        await page.route("**/_ccdx/ui/settings", route => route.request().method() === "POST" && route.request().postDataJSON()?.action === "prediction"
          ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "synthetic prediction save refused" }) }) : route.continue());
        const predictionBefore = await page.locator("#setting-prediction_enabled").isChecked();
        await page.locator("#setting-prediction_enabled").click();
        await page.waitForFunction(() => document.getElementById("prediction-action-note").textContent.includes("synthetic prediction save refused"));
        assert.equal(await page.locator("#setting-prediction_enabled").isChecked(), predictionBefore, "A failed save restores the confirmed switch");
        assert.equal(await page.locator("#prediction-open-note").evaluate(node => node.hidden), true, "Settings refresh clears the previous restart result");
        for (const id of ["source-control-note", "m365-control-note", "review-control-note", "effect-history", "settings-note"]) {
          assert.doesNotMatch(await page.locator(`#${id}`).textContent(), /synthetic prediction save refused/, "Save errors stay beside the affected control");
        }
        await page.unroute("**/_ccdx/ui/settings");
        await nav("models");
        await page.locator("#model-provider-github").click();
        await page.waitForFunction(() => document.getElementById("github-account-name").textContent === "synthetic_user");
        assert.equal(await page.locator("#m365-source-access").isVisible(), false);
        assert.equal(await page.locator("#github-signin").isVisible(), false, "Saved sign-in alone does not recommend reauth");
        rejectIdentity = false;await page.locator("#github-check").click();
        await page.waitForFunction(() => document.getElementById("github-check-code").textContent === "copilot_access_denied");
        assert.equal(await page.locator("#github-signin").isVisible(), false, "Copilot denial does not recommend reauth");
        rejectIdentity = true;
        await page.locator("#github-check").click();
        await page.waitForFunction(() => document.getElementById("github-check-code").textContent === "github_token_invalid");
        assert.equal(await page.locator("#github-account-state .state-warning .state-icon").count(), 1);
        assert.equal(await page.locator("#connection .state-ok .state-icon").count(), 1);
        assert.equal(await page.locator("#connection .state-icon circle").count(), 1);
        await page.locator("#github-signin").click();
        await page.waitForFunction(() => !document.getElementById("github-login-flow").hidden);
        assert.equal(await page.locator("#github-user-code").innerText(), "ABCD-EFGH");
        await page.waitForFunction(() => window.clipboardWrites.length === 1);
        assert.deepEqual(await page.evaluate(() => window.clipboardWrites), ["ABCD-EFGH"]);
        assert.equal(await page.evaluate(() => window.clipboardStartedCode), "—", "Clipboard preparation starts in the login click before the code arrives");
        assert.equal(await page.locator("#github-copy-code svg").count(), 1);
        await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.evaluate(() => window.clipboardWrites.length), 1, "Polling or rendering does not overwrite the clipboard repeatedly");
        await page.evaluate(() => { window.clipboardBlocked = true; });await page.locator("#github-copy-code").click();
        await page.waitForFunction(() => document.getElementById("github-copy-state").textContent.includes(document.documentElement.lang === "zh-CN" ? "手动" : "manually"));
        await page.evaluate(() => { window.clipboardBlocked = false; });await page.locator("#github-copy-code").click();
        await page.waitForFunction(() => window.clipboardWrites.length === 2);
        await page.locator("#github-authorize").evaluate(node => node.addEventListener("click", event => event.preventDefault()));
        await page.locator("#github-authorize").click();assert.equal(await page.evaluate(() => window.clipboardWrites.length), 2);
        if (output && language === "zh" && width === 1280) await page.locator("#github-account").screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-device-code.png`) });
        await page.locator("#github-cancel").click();
        await page.waitForFunction(() => document.getElementById("github-login-flow").hidden);
        assert.match(await page.locator("#github-account-note").innerText(), language === "zh" ? /取消.*保留/ : /cancelled.*kept/);
        if (output && language === "zh" && width === 1280) await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-signin.png`), fullPage: true });
        await page.locator("#account-authorization > summary").click();
        assert.equal(await page.locator("#provider-auth tr").count(), 3);
        assert.equal(await page.locator("#provider-auth tr:visible").count(), 1);
        assert.doesNotMatch(await page.locator("#provider-auth").innerText(), /synthetic@example.test/);
        assert.equal(await page.locator("#model-providers [role=tab]").count(), 2);
        assert.equal(await page.locator("#connection-disabled-source-list [role=tab]").count(), 1);
        assert.equal(await page.locator("#model-provider-github svg.source-icon").count(), 1);
        assert.equal(accountChecks, 0, "Opening the page never enumerates accounts or acquires tokens");
        await page.locator("#model-provider-m365").click();
        await page.waitForFunction(() => !document.getElementById("m365-source-access").hidden);
        await page.locator("#source-models-tab").click();
        await page.waitForFunction(() => document.getElementById("models-note").textContent.includes("GPT 2"));
        assert.match(await page.locator("#models-note").innerText(), /Claude 1/);
        assert.equal(await page.locator("#model-check-details").isVisible(), true);
        await page.locator("#model-check-details > summary").click();assert.match(await page.locator("#model-check-fields").innerText(), /synthetic-catalog-request/);
        assert.doesNotMatch(await page.locator("#model-check-fields").innerText(), /NEVER_EXPOSE/);
        await page.locator("#model-check-details > summary").click();
        await page.locator("#source-connection-tab").click();
        assert.equal(await page.locator("#github-account").isVisible(), false);
        assert.equal(await page.locator("#provider-auth tr:visible").count(), 1);
        assert.ok((await page.locator("#provider-auth").innerText()).includes(providerState().find(provider => provider.id === "m365").auth.account));
        assert.equal(await page.locator("#m365-enabled").count(), 0, "Source lifecycle has one entry point");
        await page.locator("#m365-account-name").evaluate(node => { node.dataset.original = node.textContent;node.textContent = "long.company.account.with.several.parts@a-long-company-domain.example.test"; });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Company account names wrap within narrow layouts");
        await page.locator("#m365-account-name").evaluate(node => { node.textContent = node.dataset.original; });
        await page.locator("#m365-accounts-refresh").click();
        await page.waitForFunction(() => !document.getElementById("m365-account-form").hidden && !document.getElementById("m365-accounts-refresh").disabled);
        assert.equal(accountChecks, 1);assert.equal(accountChanges, 0);
        await page.locator("#m365-account-choice").selectOption(accountChoices[1].id);
        for (const selector of ["#m365-account-choice", "#m365-account-apply"]) assert.equal((await page.locator(selector).boundingBox()).height, 32);
        refuseAccountChange = true;page.once("dialog", dialog => dialog.accept());
        await page.locator("#m365-account-apply").click();
        await page.waitForFunction(() => !document.getElementById("m365-account-apply").disabled);
        assert.equal(companyAccount.id, accountChoices[0].id);assert.equal(accountChanges, 1);
        assert.match(await page.locator("#m365-account-note").innerText(), language === "zh" ? /账号未更换/ : /Account not changed/);
        refuseAccountChange = false;page.once("dialog", dialog => dialog.accept());
        await page.locator("#m365-account-apply").click();
        await page.waitForFunction(() => document.getElementById("m365-account-current").textContent.includes("b@example.test") && !document.getElementById("m365-account-apply").disabled);
        assert.equal(accountChanges, 2);assert.equal(accountChecks, 1);
        if (output && language === "zh" && width === 1280) await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-accounts.png`), fullPage: true });
        await page.locator("#model-provider-m365").click();
        await page.locator("#source-models-tab").click();
        await page.waitForFunction(() => {
          const state = dashboardRefresh.state("models");
          return state.value?.provider === "m365" && !state.pending
            && document.getElementById("live-models-body").textContent.includes("claude-opus-5.5");
        });
        const modelSummary = page.locator("#live-models-body .model-detail-toggle").first();
        await modelSummary.scrollIntoViewIfNeeded();
        const modelSummaryBefore = await modelSummary.boundingBox();
        const catalogScrollBefore = await modelSummary.evaluate(el => ({ page: scrollX, table: el.closest(".table-wrap").scrollLeft }));
        await modelSummary.press("Enter");
        assert.equal(await modelSummary.getAttribute("aria-expanded"), "true");
        const modelDetails = page.locator("#" + await modelSummary.getAttribute("aria-controls"));
        assert.equal(await modelDetails.locator("td").getAttribute("colspan"), "3");
        const [modelWidth, tableWidth] = await modelDetails.evaluate(row => [row.getBoundingClientRect().width, row.closest("table").getBoundingClientRect().width]);
        assert(Math.abs(modelWidth - tableWidth) <= 1, "Model details span the table");
        const modelSummaryAfter = await modelSummary.boundingBox();
        assert(Math.abs(modelSummaryBefore.x - modelSummaryAfter.x) <= 1, "Model details expand without moving the summary horizontally");
        assert.deepEqual(await modelSummary.evaluate(el => ({ page: scrollX, table: el.closest(".table-wrap").scrollLeft })), catalogScrollBefore);
        assert.match(await page.locator("#live-models-body").innerText(), /low.*high/);
        assert.equal(await page.locator('#live-models-body [data-i18n="visibility_protocol_unsupported"]').count(), 1);
        assert.equal(await page.locator('#failure-kind option[value="discovery"]').count(), 1);
        const contrast = await page.locator("#live-models-body td").first().evaluate(node => {
          const luminance = color => { const rgb = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => { value /= 255;return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; });return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722; };
          const text = luminance(getComputedStyle(node).color), surface = luminance(getComputedStyle(node.closest(".panel")).backgroundColor);
          return (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
        });
        assert.ok(contrast >= 4.5, `Model names must remain readable (${contrast})`);
        assert.equal(await page.locator("#model-providers [aria-selected=true] svg.source-icon").count(), 1);
        assert.equal(await page.locator("#model-providers [aria-selected=true]").evaluate(node => {
          const style = getComputedStyle(node);
          return style.borderInlineStart === style.borderInlineEnd && style.boxShadow === "none";
        }), true, "Source selection uses an even outline without a side accent");
        proxyFailure = true;await page.locator("#refresh-models").click();
        await page.waitForFunction(() => document.getElementById("model-check-fields").textContent.includes("proxy_bypass_invalid"));
        await page.locator("#model-check-details > summary").click();
        assert.match(await page.locator("#live-models-body").innerText(), /claude-opus-5.5/, "Failed checks retain the previous catalog");
        assert.match(await page.locator("#model-check-fields").innerText(), language === "zh" ? /代理例外规则无效/ : /Invalid proxy exception rule/);
        assert.doesNotMatch(await page.locator("#model-check-fields").innerText(), /NEVER_EXPOSE/);
        await page.locator("#refresh").click();
        await page.waitForFunction(() => document.getElementById("provider-auth").textContent.includes(document.documentElement.lang === "zh-CN" ? "代理例外规则无效" : "Invalid proxy exception rule"));
        assert.match(await page.locator("#provider-auth tr").nth(1).locator("td").nth(3).getAttribute("title"), /proxy_bypass_invalid.*m365_proxy_settings_unsupported/);
        await page.locator("#language-toggle").click();
        await page.waitForFunction(expected => document.documentElement.lang === expected, language === "zh" ? "en" : "zh-CN");
        assert.match(await page.locator("#provider-auth").textContent(), language === "zh" ? /Invalid proxy exception rule/ : /代理例外规则无效/);
        assert.match(await page.locator("#model-check-fields").innerText(), language === "zh" ? /Interpret proxy rules/ : /解析代理规则/);
        assert.match(await page.locator("#models-note").innerText(), language === "zh" ? /Showing the list from/ : /当前显示/);
        assert.doesNotMatch(await page.locator("#models-note").innerText(), /m365_proxy_settings_unsupported/);
        await page.locator("#language-toggle").click();
        await page.waitForFunction(expected => document.documentElement.lang === expected, language === "zh" ? "zh-CN" : "en");
        if (output && language === "zh" && width === 1280) await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-network-diagnostic.png`), fullPage: true });
        proxyFailure = false;await page.locator("#refresh").click();
        // A force read joins existing work. Drain any old synthetic refusal
        // before requiring a new receipt from the changed fixture.
        await page.evaluate(async () => { await Promise.all(["models", "auth"].map(async key => { await dashboardRefresh.state(key).pending;await dashboardRefresh.refresh(key, { force: true }); })); });
        await page.waitForFunction(() => document.getElementById("model-check-fields").textContent.includes("synthetic-catalog-request") && !document.getElementById("refresh").disabled);
        await page.waitForFunction(() => !/代理例外规则无效|Invalid proxy exception rule/.test(document.getElementById("provider-auth").textContent));
        assert.doesNotMatch(await page.locator("#provider-auth").textContent(), /代理例外规则无效|Invalid proxy exception rule/);
        await page.locator("#model-provider-third").click();
        await page.locator("#source-disabled-catalog").waitFor({ state: "visible" });
        assert.doesNotMatch(await page.locator("#live-models-body").innerText(), /claude-opus/);
        await page.locator("#model-provider-github").click();
        await page.waitForFunction(() => document.getElementById("live-models-body").textContent.includes("gpt-6.1-sol"));
        const icon = decodeURIComponent(await page.locator("#favicon").getAttribute("href"));
        assert.equal((icon.match(/<ellipse /g) || []).length, 3);
        const iconColors = { green: ["#a6f5a8", "#176b3a"], klein: ["#789aff", "#002fa7"], pink: ["#f3a8c8", "#a83e68"], mono: ["#ffffff", "#000000"], paper: ["#e4ceb0", "#4c493e"], geist: ["#ededed", "#171717"] };
        assert.ok(icon.includes(iconColors[palette][theme === "dark" ? 0 : 1]));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "No whole-page horizontal overflow");
        await nav("checks");
        const desktopErrors = page.locator("#http-error-breakdown"), narrowErrors = page.locator(".http-error-grid");
        assert.equal(await desktopErrors.isVisible(), width > 620);
        assert.equal(await narrowErrors.isVisible(), width <= 620);
        if (width <= 620) assert.equal(await narrowErrors.locator(":scope > div").evaluateAll(cells => new Set(cells.map(cell => cell.getBoundingClientRect().top)).size), 2);
        else assert.equal(await desktopErrors.locator("thead tr th").count(), 5);
        const entries = page.locator('[data-view="checks"] .account-entry');
        assert.equal(await entries.count(), 2);
        const entryBoxes = await entries.evaluateAll(nodes => nodes.map(node => { const rect = node.getBoundingClientRect();return { height: rect.height, y: rect.y, decoration: getComputedStyle(node).textDecorationLine }; }));
        assert.equal(entryBoxes[0].height, 32);assert.equal(entryBoxes[1].height, 32);assert.equal(entryBoxes[0].y, entryBoxes[1].y);assert.equal(entryBoxes[1].decoration, "none");
        await entries.nth(1).click();await page.waitForFunction(() => !document.getElementById("m365-source-access").hidden);
        assert.equal(accountChecks, 1, "Navigation does not silently enumerate accounts");
        await nav("checks");await page.locator("#check-account-link").click();await page.waitForFunction(() => !document.getElementById("github-account").hidden);
        await nav("checks");await page.locator("#check-local").click();
        await page.waitForFunction(() => document.getElementById("client-version-codex").textContent.includes("26.1103.32239"));
        assert.match(await page.locator("#client-version-codex").innerText(), /0\.167\.0-alpha\.3\.2/);
        assert.match(await page.locator("#client-version-antigravity").innerText(), /1\.141\.3\.1394/);
        assert.match(await page.locator("#client-version-claude").innerText(), language === "zh" ? /已更新，接入待确认/ : /updated; access unverified/);
        await page.waitForFunction(() => document.getElementById("checks-body").children.length > 0);
        assert.equal(await page.locator("#checks-body .state-warning .state-icon").count(), 1);
        assert.equal(await page.locator("#checks-body .state-failed .state-icon").count(), 1);
        assert.equal(await page.locator("#checks-body .state-failed > span").innerText(), language === "zh" ? "检查失败" : "Check failed");
        const checkToggle = page.locator("#checks-body .failure-toggle").first();
        await checkToggle.focus();await page.keyboard.press("Enter");
        const checkDetails = page.locator("#" + await checkToggle.getAttribute("aria-controls"));
        await checkDetails.waitFor();
        assert.equal(await checkDetails.locator("td").evaluate(cell => cell.colSpan), 3);
        assert.ok(await checkDetails.locator("td").evaluate(cell => cell.getBoundingClientRect().width >= cell.closest("table").getBoundingClientRect().width - 2));
        assert.equal(await checkToggle.getAttribute("aria-expanded"), "true");
        await page.keyboard.press("Space");
        assert.equal(await checkDetails.isVisible(), false);
        assert.equal(await page.locator("#checks-body .state-icon").evaluateAll(icons => icons.every(icon => {
          const bounds = icon.getBoundingClientRect();
          return bounds.width === 16 && bounds.height === 16 && icon.querySelectorAll("circle").length === 1;
        })), true);
        await page.locator("#preview-config-repair").click();
        await page.waitForFunction(() => !document.getElementById("config-repair-preview").hidden);
        assert.match(await page.locator("#config-repair-fields").innerText(), /openai_base_url.*config.toml.ccdx-doctor.bak/s);
        await page.locator("#apply-config-repair").click();
        await page.waitForFunction(() => document.getElementById("config-repair-preview").hidden);
        assert.match(await page.locator("#checks-note").innerText(), language === "zh" ? /已修复/ : /repaired/);
        assert.equal(await page.locator("#checks-body .state-warning").count(), 0, "Repair results replace stale pre-repair warnings");
        assert.equal(await page.locator("#checks-body .state-ok .state-icon").count(), 1);
        if (output && language === "zh" && width === 1280) await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-checks.png`), fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Checks stay within the viewport");
        await nav("requests");
        phase = "requests";
        await page.waitForFunction(() => typeof globalThis.ccdxToolMachines === "function");
        assert.equal(machineLoads.length, 1);
        assert.equal(machineLoads[0].searchParams.get("v"), await page.locator('script[src^="/dashboard.js"]').evaluate(node => new URL(node.src).searchParams.get("v")));
        assert.equal(loaderLoads.length, 0, "The loader is not requested with the default style");
        const toolSize = () => page.evaluate(() => ["#tool-canvas", ".tool-content"].map(selector => {
          const {width,height}=document.querySelector(selector).getBoundingClientRect();
          return {width,height};
        }));
        const defaultToolSize=await toolSize();
        await page.locator("#tool-style").selectOption("loader");
        await page.waitForFunction(() => typeof globalThis.ccdxToolLoader === "function" && document.getElementById("tool-stage").dataset.style==="loader");
        assert.equal(loaderLoads.length, 1);
        assert.equal(loaderLoads[0].searchParams.get("v"), machineLoads[0].searchParams.get("v"));
        assert.deepEqual(await toolSize(),defaultToolSize,"Wheel loader keeps the canvas and activity column dimensions");
        await page.locator("#tool-style").selectOption("production");
        flowRequests = concurrentFlow().slice(0, 1);await refreshStatus();
        assert.equal(await page.locator("#flow-state .state-progress .state-icon circle").count(), 1, "Active requests use circled ellipsis");
        const singlePaths = await page.locator("#flow-wires path").evaluateAll(nodes => nodes.map(node => node.getAttribute("d")));
        assert.equal(singlePaths.length, 2);assert.ok(singlePaths.every(d => new Set(d.match(/-?[\d.]+/g).filter((_, i) => i % 2).map(Number)).size === 1), "A single route is straight");
        assert.equal(await page.locator("#flow-network .flow-count:visible").count(), 0);
        assert.match(await page.locator("#flow-apps").innerText(), /Codex App/);
        assert.equal(await page.locator("#flow-hub small").count(), 0, "Total is not repeated under the logo");
        assert.equal(await page.locator(".flow-halo-turn").evaluate(node => getComputedStyle(node).animationPlayState), "running");
        assert.equal(await page.locator(".flow-logo").evaluate(node => getComputedStyle(node).animationName), "none");
        const motionPositions = () => page.evaluate(() => ["flow-hub", "tool-canvas"].map(id =>
          document.getElementById(id).getBoundingClientRect().top + scrollY));
        const motionStart = await motionPositions();
        if (await page.locator("#flow-active").getAttribute("open") === null) await page.locator("#flow-active > summary").click();
        await page.locator("#flow-active-body tr").first().waitFor({ state: "visible" });
        assert.deepEqual(await motionPositions(), motionStart, "Opening request rows does not move either motion area");
        await page.evaluate(() => { window.keptFlowRow = document.querySelector("#flow-active-body tr"); });
        flowRequests[0].elapsed_ms += 1000;await refreshStatus();
        if (width === 1280) {
          await page.waitForTimeout(60);
          await page.evaluate(() => { window.keptFlowPaths = [...document.querySelectorAll("#flow-wires path")]; });
          const savedOutput = flowRequests[0].first_output_ms;
          flowRequests[0].first_output_ms = savedOutput === null ? 2 : null;await refreshStatus();
          assert.equal(await page.evaluate(() => keptFlowPaths.every((node, i) => node === document.querySelectorAll("#flow-wires path")[i])), true, "Phase-only changes keep SVG paths");
          flowRequests[0].first_output_ms = savedOutput;await refreshStatus();
        }
        assert.equal(await page.evaluate(() => keptFlowRow === document.querySelector("#flow-active-body tr")), true, "Elapsed time updates keep the original row");

        flowRequests.push({ ...flowRequests[0], request_id: "shared-second", first_output_ms: null });
        await refreshStatus();
        assert.ok((await page.locator("#flow-wires path").evaluateAll(nodes => nodes.map(node => node.getAttribute("d")))).every(d => new Set(d.match(/-?[\d.]+/g).filter((_, i) => i % 2).map(Number)).size === 1), "Shared concurrent route stays straight");
        assert.equal(await page.locator("#flow-network .flow-count:visible").count(), 2);
        assert.match(await page.locator("#flow-models .flow-count").innerText(), language === "zh" ? /2 个请求/ : /2 requests/);
        const compactRows = await page.locator("#flow-network .flow-node").evaluateAll(nodes => nodes.map(node => {
          const apps = Boolean(node.closest("#flow-apps"));
          const near = (a, b) => Math.abs(a - b) < .1;
          const center = box => box.top + box.height / 2;
          const rect = selector => node.querySelector(selector)?.getBoundingClientRect();
          const row = node.getBoundingClientRect(), content = rect(".flow-node-content"), text = rect(".flow-node-text");
          const title = rect(".flow-choice"), note = rect(".flow-note"), count = rect(".flow-count");
          const icon = rect(".flow-app-icon"), source = rect(".flow-source");
          const alignment = apps ? "right" : "left";
          const countGap = apps ? text.left - count.right : count.left - text.right;
          return {
            anchored: near(apps ? row.right : row.left, apps ? content.right : content.left),
            centered: near(center(row), center(text)) && (!icon || near(center(text), center(icon))),
            aligned: [title, note, source].filter(Boolean).every(box => near(box[alignment], text[alignment])),
            compact: innerWidth <= 460 ? content.width <= row.width : content.width < row.width,
            countNear: apps && innerWidth <= 460 ? near(count.right, text.right) && near(count.top, text.bottom) : countGap >= 0 && countGap <= 8.1,
            noteSize: getComputedStyle(node.querySelector(".flow-note")).fontSize,
          };
        }));
        assert.deepEqual(compactRows, Array.from({ length: 2 }, () => ({
          anchored: true, centered: true, aligned: true, compact: true, countNear: true, noteSize: "10px",
        })));
        if (output && language === "zh") await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-${width}-shared-flow.png`), fullPage: true });
        flowRequests = concurrentFlow();await refreshStatus();
        assert.equal(await page.locator("#request-flow").getAttribute("data-state"), "active");
        assert.equal(await page.locator("#flow-apps .flow-node").count(), 3);
        assert.equal(await page.locator("#flow-models .flow-node").count(), 3);
        assert.ok((await motionPositions())[1] > motionStart[1], "More nodes grow the panel instead of scrolling");
        const gaps = await page.locator("#flow-models .flow-node").evaluateAll(nodes => nodes.slice(1).map((node, i) =>
          node.querySelector(".flow-source").getBoundingClientRect().top - nodes[i].querySelector(".flow-note").getBoundingClientRect().bottom));
        assert.ok(gaps.every(gap => gap >= 16), "A model status is visually separated from the next model source");
        // A shared right edge keeps application paths and their bends aligned.
        const appEdges = await page.locator("#flow-apps .flow-node").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().right));
        assert.ok(Math.max(...appEdges) - Math.min(...appEdges) < 1, "Every app uses the same right edge");
        const notes = await page.locator("#flow-apps .flow-node-text").evaluateAll(nodes => nodes.map(node => ({
          title: node.querySelector(".flow-choice").getBoundingClientRect().right,
          note: node.querySelector(".flow-note").getBoundingClientRect().right,
          align: getComputedStyle(node).textAlign,
        })));
        assert.ok(notes.every(node => node.align === "right" && Math.abs(node.title - node.note) < .1), "Each application status aligns to its name");
        const starts = await page.locator("#flow-models .flow-choice").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left));
        assert.ok(Math.max(...starts) - Math.min(...starts) < 1, "Every model uses the same left edge");
        assert.equal(await page.locator("#flow-wires circle").count(), 0, "Flow uses dashed paths instead of moving dots");
        assert.equal(await page.locator("#flow-wires .flow-streaming").count(), 4);
        assert.equal(await page.locator("#flow-active-wires .flow-streaming").count(), 4);
        assert.equal(await page.locator("#flow-active-wires").isVisible(), true);
        await page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await page.locator("#flow-active-wires .flow-streaming").evaluateAll(nodes => nodes.every(node => getComputedStyle(node).animationName === "none")), true);
        await page.emulateMedia({ reducedMotion: "no-preference" });
        assert.equal(await page.locator("#flow-active-wires .flow-streaming").evaluateAll(nodes => nodes.every(node => getComputedStyle(node).animationName === "flow-dash")), true);
        assert.equal(await page.locator("#flow-wires .flow-split").evaluateAll(nodes => nodes.every(node => getComputedStyle(node).animationName === "none" && getComputedStyle(node).visibility === "hidden")), true);
        assert.equal(await page.locator("#flow-wires .flow-waiting").count(), 2);
        assert.ok((await page.locator("#flow-wires path").evaluateAll(nodes => nodes.map(node => node.getAttribute("d")))).some(d => d.includes("C")), "Connections have rounded turns");
        const assertBalancedWires = () => page.evaluate(() => {
          const network = document.getElementById("flow-network").getBoundingClientRect();
          const hub = document.getElementById("flow-hub").getBoundingClientRect();
          const centerX = hub.left + hub.width / 2 - network.left;
          const centerY = hub.top + hub.height / 2 - network.top;
          const apps = [...document.querySelectorAll("#flow-apps .flow-node")];
          const models = [...document.querySelectorAll("#flow-models .flow-node")];
          const paths = [...document.querySelectorAll("#flow-wires path")].map(node => {
            const values = node.getAttribute("d").match(/-?[\d.]+/g).map(Number);
            return Array.from({ length: 4 }, (_, index) => values.slice(index * 2, index * 2 + 2));
          });
          const left = paths.slice(0, apps.length), right = paths.slice(apps.length).map(points => points.reverse());
          const near = (a, b) => Math.abs(a - b) < .1;
          const centered = (nodes, curves, side) => curves.length === nodes.length && curves.every((curve, index) => {
            const box = nodes[index].getBoundingClientRect();
            const opposing = curves[curves.length - 1 - index];
            return near(curve[0][0], (side === "left" ? box.right : box.left) - network.left)
              && near(curve[0][1], box.top + box.height / 2 - network.top)
              && curve.every(([x, y], i) => near(x, opposing[i][0]) && near(y + opposing[i][1], 2 * centerY));
          });
          const mirror = left.length !== right.length || left.every((curve, index) =>
            curve.every(([x, y], i) => near(x + right[index][i][0], 2 * centerX) && near(y, right[index][i][1])));
          const middleStraight = left.length !== 3 || right.length !== 3
            || [left[1], right[1]].every(curve => curve.every(([, y]) => near(y, centerY)));
          const viewport = document.querySelector(".flow-viewport");
          return centered(apps, left, "left") && centered(models, right, "right") && mirror && middleStraight
            && viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight;
        }).then(result => assert.equal(result, true, "Live paths attach at node midpoints, mirror across both axes, and fit without scrollbars"));
        await assertBalancedWires();
        const asymmetric = concurrentFlow().map(request => ({ ...request, application: "codex_app" }));
        flowRequests = asymmetric;await refreshStatus();
        assert.equal(await page.locator("#flow-apps .flow-node").count(), 1);
        assert.equal(await page.locator("#flow-models .flow-node").count(), 3);
        await assertBalancedWires();
        flowRequests = asymmetric.map((request, i) => ({ ...request, application: concurrentFlow()[i].application, model: "mai-code-2-flash", provider: "github" }));
        await refreshStatus();
        assert.equal(await page.locator("#flow-apps .flow-node").count(), 3);
        assert.equal(await page.locator("#flow-models .flow-node").count(), 1);
        await assertBalancedWires();
        flowRequests = concurrentFlow();await refreshStatus();
        flowRequests.push({ ...flowRequests[0], request_id: "multi-app-count" });await refreshStatus();
        const countedEdges = await page.locator("#flow-apps .flow-node").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().right));
        assert.ok(Math.max(...countedEdges) - Math.min(...countedEdges) < 1, "Mixed singleton and counted apps retain fixed anchors");
        flowRequests = concurrentFlow();await refreshStatus();
        await page.locator("#flow-apps .flow-choice").first().click();
        assert.equal(await page.locator("#flow-active-body tr").count(), 1);
        const selectedName = page.locator('.flow-choice[aria-pressed="true"]');
        assert.equal(await selectedName.locator(".flow-count").count(), 0);
        assert.equal(await page.locator("#flow-apps .flow-count:visible").count(), 0, "Known singleton counts are hidden");
        assert.match(await page.locator("#flow-state").innerText(), /3/);
        await page.locator("#flow-clear").click();
        assert.equal(await page.locator("#flow-active-body tr").count(), 3);
        assert.match(await page.locator("#flow-active-body").innerText(), language === "zh" ? /正在重试/ : /Retrying/);
        assert.equal(await page.locator("#flow-active-body tr").last().locator("td").first().evaluate(node => getComputedStyle(node).borderBottomWidth), "0px");
        flowRequests = brandedFlow();
        extraRequests = flowRequests.map(row => ({ ...row, at: "2026-10-21T06:51:08Z", outcome: "completed", context: {} }));
        await refreshStatus();
        await assertRequestAppIcons(page, width, palette);
        await assertBalancedWires();
        const tallFlow = flowRequests.concat([
          { ...flowRequests[0], request_id: "flow-cli", application: "codex_cli", model: "long-model-".repeat(12) },
          { ...flowRequests[0], request_id: "flow-api", application: "api", model: "other-model" },
        ]);
        flowRequests = tallFlow;await refreshStatus();
        assert.equal(await page.locator("#flow-apps .flow-node").count(), 6);
        assert.equal(await page.locator("#flow-models .flow-node").count(), 6);
        await assertBalancedWires();
        flowRequests = concurrentFlow();extraRequests = [];await refreshStatus();
        // A status refresh can replace this table between locator resolution and evaluation.
        await page.waitForFunction(() => {
          const node = document.querySelector("#source-requests .tool-details");
          return node?.isConnected && getComputedStyle(node).borderTopWidth === "0px";
        });
        assert.equal(await page.locator("#main-content").evaluate(node => getComputedStyle(node).outlineStyle), "none");
        if (output && language === "zh") await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-${width}-flow.png`), fullPage: true });
        await page.locator("#auto-refresh").click();
        await page.clock.fastForward(6001);
        assert.equal(await page.locator("#request-flow").getAttribute("data-state"), "unknown");
        assert.equal(await page.locator(".flow-streaming").count(), 0, "Stale snapshots stop activity");
        await page.locator("#auto-refresh").click();
        flowRequests = [];await refreshStatus();
        assert.equal(await page.locator("#request-flow").getAttribute("data-state"), "idle");
        assert.equal(await page.locator("#flow-state").evaluate(node => getComputedStyle(node, "::before").animationName), "flow-breathe");
        assert.equal(await page.locator(".flow-halo-turn").evaluate(node => getComputedStyle(node).animationPlayState), "paused");

        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Flow remains inside the viewport");
        assert.equal(await page.locator("#request-context").getAttribute("open"), "");
        assert.equal(await page.locator("#context-body > tr:not(.request-detail-row)").count(), 2);
        assert.equal(await page.locator("#context-body script").count(), 0);
        assert.match(await page.locator("#context-body").innerText(), /<script>not-html<\/script>/);
        await page.locator("#request-run-failed").click();
        assert.equal(await page.locator("#request-outcome-filter").inputValue(), "failed");
        assert.equal(await page.locator("#context-body .request-disclosure").count(), 1);
        await page.locator("#request-outcome-filter").selectOption("");
        assert.equal(await page.locator("#context-body .request-disclosure").count(), 2);
        const failedRow = page.locator("#context-body > tr").filter({ has: page.locator('[data-request-key="synthetic-unknown"]') });
        const failureLabel = failedRow.locator(".state-failed [data-i18n=request_http_failure]");
        assert.equal(await failureLabel.innerText(), language === "zh" ? "请求失败" : "Request failed");
        assert.equal(await failureLabel.evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
        const failedDetailsButton = failedRow.locator(".request-disclosure");
        const failedDetails = page.locator("#context-body .request-detail-row").filter({ hasText: "synthetic-unknown" });
        const closedChevron = await failedDetailsButton.evaluate(node => getComputedStyle(node, "::before").transform);
        assert.equal(closedChevron, "none");
        assert.equal(await failedDetailsButton.innerText(), language === "zh" ? "详情" : "Details");
        await failedDetailsButton.press("Enter");
        assert.equal(await failedDetails.isVisible(), true);
        assert.equal(await failedDetails.locator("dd.request-error-code").innerText(), "409");
        assert.equal(await failedDetails.locator('[data-i18n="http_2xx_model_completed"]').isVisible(), true);
        await page.clock.fastForward(250);
        assert.notEqual(await failedDetailsButton.evaluate(node => getComputedStyle(node, "::before").transform), closedChevron);
        await failedDetailsButton.press("Space");
        assert.equal(await failedDetails.isVisible(), false);
        const trigger = page.locator('#context-body .request-disclosure[data-request-key="synthetic-recent"]');
        const metadata = page.locator("#context-body .request-detail-row").filter({ hasText: "synthetic-recent" });
        const assertRequestRowCentered = () => trigger.evaluate(button => {
          const row = button.closest("tr");
          const middle = bounds => bounds.top + bounds.height / 2;
          const center = middle(row.getBoundingClientRect());
          return Array.from(row.cells).filter(cell => cell.getClientRects().length > 0).map(cell => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const bounds = cell.querySelector(".state-label, .request-disclosure")?.getBoundingClientRect() ?? range.getBoundingClientRect();
            return Number((middle(bounds) - center).toFixed(2));
          });
        }).then(offsets => {
          assert.ok(offsets.every(offset => Math.abs(offset) <= 2), `Recent request row content should be vertically centered: ${offsets.join(", ")} CSS px`);
        });
        await assertRequestRowCentered();
        await trigger.scrollIntoViewIfNeeded();
        const metadataBefore = await trigger.boundingBox();
        const requestColumnsBefore = await page.locator("#context-body").evaluate(body => [...body.closest("table").tHead.rows[0].cells].map(cell => ({ x: cell.getBoundingClientRect().x, width: cell.getBoundingClientRect().width })));
        await trigger.click();
        await page.clock.fastForward(250);
        const metadataAfter = await trigger.boundingBox();
        assert(Math.abs(metadataBefore.x - metadataAfter.x) <= 1, "Request metadata expands without moving the trigger horizontally");
        assert.deepEqual(await page.locator("#context-body").evaluate(body => [...body.closest("table").tHead.rows[0].cells].map(cell => ({ x: cell.getBoundingClientRect().x, width: cell.getBoundingClientRect().width }))), requestColumnsBefore, "Opening request metadata must not redistribute table columns");
        assert.equal(await metadata.isVisible(), true);
        await assertRequestRowCentered();
        assert.equal(await metadata.locator("td").evaluate(cell => cell.colSpan), 5);
        assert.match(await metadata.innerText(), /1\.00 MiB.*0.*1,000.*15\.0%/s);
        const queueDetail = await metadata.innerText();
        assert.match(queueDetail, language === "zh" ? /本机排队记录.*108,247 ms.*已放行.*请求长度未知.*占用.*来源排队.*20 ms/s : /Local queue history.*108,247 ms.*Admitted.*Unknown body length.*in use.*Source queue.*20 ms/s);
        await refreshStatus();
        assert.equal(await trigger.getAttribute("aria-expanded"), "true", "Unchanged reads keep request details open");
        const currentSummary = trigger;
        const readingTop = await currentSummary.evaluate(node => {
          node.scrollIntoView({ block: "center" });node.focus({ preventScroll: true });return node.getBoundingClientRect().top;
        });
        extraRequests = [{ at: "2026-10-21T06:51:08Z", request_id: "synthetic-new", provider: "github", model: "gpt-new", outcome: "completed", context: {} }];
        await refreshStatus();
        assert.equal(await trigger.getAttribute("aria-expanded"), "true", "A new request keeps retained request details open");
        const readingAfter = await currentSummary.evaluate(node => ({ focused: node === document.activeElement, top: node.getBoundingClientRect().top }));
        assert.equal(readingAfter.focused, true, "New requests keep keyboard focus on the retained disclosure");
        assert.ok(Math.abs(readingAfter.top - readingTop) <= 2, "New requests keep open details at the reader's viewport position");
        assert.equal(await page.locator("#recent-failures").isVisible(), true);
        await page.locator("#failures .failure-toggle").click();
        assert.equal(await page.locator("#failures .failure-detail-row:visible > td").evaluate(cell => cell.colSpan), 4);
        assert.match(await page.locator("#failures").innerText(), /m365/);
        await page.locator("#failure-kind").selectOption("capability");
        assert.equal(await page.locator("#failures .failure-toggle").count(), 1);
        assert.match(await page.locator("#failures").innerText(), language === "zh" ? /共 2 次/ : /2 occurrences/);
        await page.locator("#failure-kind").selectOption("connection");
        assert.equal(await page.locator("#failures .failure-toggle").count(), 1);
        await page.locator("#failures .failure-toggle").click();
        assert.match(await page.locator("#failures").innerText(), /oauth-authorization-server/);
        await page.locator("#failure-kind").selectOption("issues");
        await page.locator("#language-toggle").click();
        assert.equal(await page.locator("#failures .failure-toggle").count(), 1);
        await page.locator("#language-toggle").click();
        assert.equal(await page.locator("#model-usage").isVisible(), false);
        await nav("usage");
        const beforeContext = contextReads;
        assert.equal(await page.locator("#usage-tokens-pane").isVisible(), true);
        await page.locator("#usage-context-tab").click();
        await page.waitForFunction(() => document.getElementById("context-latest-input").textContent === "120");
        assert.equal(contextReads, beforeContext + 1);
        assert.equal(await page.locator("#context-sessions tr").count(), 2);
        assert.equal(await page.locator("#context-history-chart svg").count(), 1);
        assert.equal(await page.locator("#context-share").textContent(), "12.0%");
        assert.equal(await page.locator("#context-reuse").textContent(), "50.0%");
        const pointTips = await page.locator("#context-history-chart .context-point title").allTextContents();
        assert.equal(pointTips.length, 3);assert.match(pointTips[0], /60\.0%/);assert.match(pointTips[1], /30\.0%/);assert.match(pointTips[2], /50\.0%/);
        assert.match(await page.locator("#context-compactions").textContent(), /2.4 s/);
        assert.equal(await page.locator("#context-history-chart .context-compact").count(), 2);
        assert.equal(await page.locator("#context-history-chart").evaluate(host => {
          const unit = host.querySelector(".context-unit").getBoundingClientRect();
          return [...host.querySelectorAll(".context-compact-label")].every(marker => marker.getBoundingClientRect().top >= unit.bottom);
        }), true, "The axis unit and compaction labels occupy separate rows");
        for(const limit of [1050000,20000000]){
          contextLimit=limit;await page.locator("#refresh").click();
          await page.waitForFunction(value=>document.getElementById("context-window").textContent===value.toLocaleString(),limit);
          const bounds=await page.locator("#context-history-chart svg").evaluate(svg=>({width:svg.viewBox.baseVal.width,labels:[...svg.querySelectorAll("text")].map(text=>{const box=text.getBBox();return {left:box.x,right:box.x+box.width}})}));
          assert.ok(bounds.labels.every(label=>label.left>=0&&label.right<=bounds.width),"All context labels fit, including million-token limits");
        }
        contextLimit=1000;await page.locator("#refresh").click();await page.waitForFunction(()=>document.getElementById("context-window").textContent==="1,000");
        if (output && language === "zh" && width === 1280) await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-context.png`), fullPage: true });
        await page.locator("#context-sessions button").last().click();
        assert.equal(await page.locator("#context-share").textContent(), "—");
        assert.equal(await page.locator("#context-reuse").textContent(), "—");
        assert.equal(await page.locator("#context-history-chart svg").count(), 0, "Unidentified requests do not create conversation curves");
        await page.route("**/_ccdx/ui/context", route => route.fulfill({ status: 503, body: '{}' }));
        await page.locator("#refresh").click();
        await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.locator("#context-sessions tr").count(), 2, "Failed reads retain observed metadata");
        await page.unroute("**/_ccdx/ui/context");
        await page.locator("#usage-tokens-tab").click();
        assert.equal(await page.locator("#usage-tokens-pane").isVisible(), true);
        await page.locator("#usage-analytics > summary").click();
        await page.waitForFunction(() => document.querySelectorAll(".calendar-day").length === 365);
        const calendarCell = await page.locator(".calendar-day").first().evaluate(element => {
          const style = getComputedStyle(element);
          return [style.width, style.height, style.borderRadius];
        });
        assert.deepEqual(calendarCell, ["12px", "12px", "2px"], "Use compact rounded squares for the usage calendar");
        await page.waitForFunction(() => !document.getElementById("refresh-usage").disabled);
        await page.locator("#usage-provider").selectOption("m365");
        await page.waitForFunction(() => !document.getElementById("refresh-usage").disabled && !document.getElementById("usage-body").textContent.includes("gpt-6.1-sol"));
        assert.match(await page.locator("#usage-body").innerText(), /claude-opus-5\.5/);
        await page.locator("#usage-provider").selectOption("");
        await page.waitForFunction(() => !document.getElementById("refresh-usage").disabled && document.getElementById("usage-body").textContent.includes("gpt-6.1-sol"));
        await page.locator("#analytics-model").selectOption("m365 / claude-opus-5.5");
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled&&document.querySelector("#usage-body .total-row td:nth-child(2)")?.textContent==="5");
        assert.equal(await page.locator("#usage-body").innerText().then(text=>text.includes("gpt-6.1-sol")),false,"Model filter applies to the usage table");
        await page.locator("#analytics-range").selectOption("7");
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled&&document.querySelectorAll(".calendar-day").length===7);
        assert.equal(await page.locator("#usage-body .total-row td").nth(1).innerText(),"3");
        assert.equal(await page.locator('.calendar-day:not([data-level="0"]):not(:disabled)').count(),3,"Calendar and table use the same model/time filter");
        await page.locator("#analytics-model").selectOption("");
        await page.locator("#analytics-range").selectOption("all");
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled&&document.querySelectorAll(".calendar-day").length===365);
        assert.equal(await page.locator("#analytics-view").inputValue(), "bars");
        await page.locator("#daily-bars").scrollIntoViewIfNeeded();
        await page.waitForFunction(() => chartMotions.some(motion => motion.frames[0].transform === "scaleY(0)"));
        assert.ok(await page.locator("#daily-bars").evaluate(chart => {
          const within = chart.getBoundingClientRect();
          const bars = [...chart.querySelectorAll(".bar-input")].filter(bar => parseFloat(bar.style.height) > 0);
          return bars.length > 0 && bars.every(bar => {
            const box = bar.getBoundingClientRect();
            return box.width > 0 && box.left >= within.left - 1 && box.right <= within.right + 1;
          });
        }), "Usage bars remain visible in the full-year view");
        assert.equal(await page.locator(".calendar-scroll").evaluate(node => node.scrollHeight - node.clientHeight), 0, "The calendar does not scroll vertically");
        const readsBeforeView = summaries;
        await page.locator("#analytics-view").selectOption("line");
        await page.waitForFunction(() => document.querySelectorAll("#daily-bars .daily-curve").length === 2);
        await page.waitForFunction(() => chartMotions.some(motion => motion.frames[0].strokeDashoffset === 1 && motion.options.duration === 600));
        const boxes = await page.locator("#daily-bars .daily-curve").evaluateAll(paths => paths.map(path => { const box = path.getBBox();return { min: box.y, max: box.y + box.height }; }));
        assert.ok(boxes.every(box => box.min >= 3 && box.max <= 129), "Curves stay inside the data range and plot");
        await page.locator("#daily-bars .daily-bar:not(:disabled)").last().click();
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled);
        const selectedDay = await page.locator("#usage-state").innerText();
        assert.match(selectedDay, /^\d{4}-\d{2}-\d{2}$/);
        await page.locator("#analytics-view").selectOption("bars");
        assert.equal(await page.locator("#usage-state").innerText(), selectedDay);
        await page.locator("#analytics-view").selectOption("line");
        assert.equal(await page.locator("#usage-state").innerText(), selectedDay);
        assert.equal(summaries, readsBeforeView + 1, "A selected day updates the shared usage query; chart and language switches remain local");
        await page.locator("#clear-usage-day").click();
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled);
        const rangeDays = await page.locator('.calendar-day:not([data-level="0"]):not(:disabled)').evaluateAll(days => days.map(day => day.dataset.date).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)));
        const [from, to] = rangeDays.slice(-2);
        assert.ok(from < to);
        await page.locator("#usage-range-form").evaluate(form => { form.closest("details").open = true; });
        const dateControls = await page.locator('#usage-range-form input[type="date"]').evaluateAll(inputs => inputs.map(input => {
          const date = getComputedStyle(input), select = getComputedStyle(document.getElementById("analytics-range"));
          return date.borderTopStyle === "solid" && date.borderTopWidth === "1px"
            && date.borderTopColor === date.borderBottomColor && date.borderTopColor === select.borderTopColor
            && date.backgroundColor === select.backgroundColor && date.color === select.color && date.height === select.height;
        }));
        assert.deepEqual(dateControls, [true, true], "Native date fields share the dashboard's themed control surface and border");
        await page.locator("#usage-range-from").fill(from);
        await page.locator("#usage-range-to").fill(to);
        const rangeRoute = "**/_ccdx/ui/usage*";
        const selectedRange = url => {
          const query = new URL(url).searchParams;
          return query.get("from") === from && query.get("to") === to && query.has("time_zone");
        };
        await page.route(rangeRoute, async route => {
          if (!selectedRange(route.request().url())) return route.continue();
          const response = await route.fetch();
          const data = await response.json();
          const rows = Array.from({ length: 10 }, (_, index) => ({ ...data.rows[0], model: "fixture-model-" + index, requests: 1, total_tokens: 100 }));
          return route.fulfill({ json: { ...data, rows, model_count: 11, total: { ...data.total, requests: 11, total_tokens: 1100 } } });
        });
        const rangeResult = page.waitForResponse(response => {
          return selectedRange(response.url());
        });
        await page.locator("#usage-range-form button").click();
        assert.ok((await rangeResult).ok());
        await page.locator("#usage-range-details li").first().waitFor();
        assert.match(await page.locator("#usage-state").innerText(), new RegExp(`${from}.*${to}`));
        const other = page.locator("#usage-range-details details");
        const readsBeforeOther = summaries;
        const otherSummary = other.locator("summary");
        assert.match(await otherSummary.innerText(), /300/);
        await otherSummary.press("Enter");
        await other.locator("ul > li").last().waitFor();
        assert.equal(await other.locator("li").count(), 3);
        assert.equal(summaries, readsBeforeOther, "Expanding other usage models does not read usage again");
        await page.unroute(rangeRoute);
        await page.locator("#clear-usage-day").click();
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled);
        if (output && language === "zh") { await page.clock.fastForward(700);await page.locator("#usage-analytics").screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-${width}-curves.png`) }); }
        await page.locator("#analytics-range").selectOption("90");
        await page.waitForFunction(()=>!document.getElementById("refresh-usage").disabled&&document.querySelectorAll(".calendar-day").length===90);
        await page.evaluate(() => { window.savedCalendar = document.querySelector(".calendar-day"); window.savedModelRow = document.querySelector("#live-models-body tr"); });
        assert.equal(updateReads, 0, "Other views do not check releases");
        await nav("system");
        assert.equal(await page.locator("#daily-bars .daily-curve").evaluateAll(paths => paths.every(path => path.getAnimations().length === 0)), true, "Leaving Usage cancels chart motion");
        await page.waitForFunction(() => document.getElementById("update-latest-version").textContent === "v1.2.4" && !document.getElementById("check-updates").disabled);
        assert.equal(await page.locator("#update-current-version").innerText(), "v1.2.3");
        assert.match(await page.locator("#update-current-date").innerText(), /2026-10-19/);
        assert.equal(await page.locator(".terminal-animation-toggle").evaluate(node => getComputedStyle(node).borderBottomWidth), "0px");
        assert.equal(await page.locator("#animation-settings").evaluate(node => getComputedStyle(node).borderTopWidth), "0px");
        await page.locator("#update-advanced").evaluate(node => { node.open = true; });
        await page.locator(".update-install > summary").click();
        assert.match(await page.locator("#install-command").innerText(), /v1\.2\.4\/install\.sh/);
        const selectedPlatform = await page.locator('[data-install-platform="macos"]').evaluate(node => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor }));
        const otherPlatform = await page.locator('[data-install-platform="windows"]').evaluate(node => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor }));
        assert.notEqual(selectedPlatform.background, otherPlatform.background, "Selected platform must have an actual visible fill");
        assert.equal(await page.locator('[data-install-platform="macos"] svg').count(), 0, "Selection does not displace centered text with an icon");
        await page.locator("#nightly-update").waitFor({ state: "visible" });
        await page.waitForFunction(() => !document.getElementById("nightly-update").disabled);
        assert.equal(await page.locator("#nightly-update").isChecked(), false);
        assert.match(await page.locator("#nightly-risk").innerText(), language === "zh" ? /重启.*会话/ : /restart.*conversation/);
        const settlePreferences = async () => { await page.clock.runFor(400);await page.waitForFunction(() => !ccdxSettingsPreferences.busy); };
        await page.locator("#nightly-update").click();
        await page.locator("#preferences-dialog-confirm").click();await settlePreferences();
        await page.waitForFunction(() => !document.getElementById("nightly-update").disabled);
        assert.equal(await page.locator("#nightly-rules").isVisible(), true);
        assert.match(await page.locator("#nightly-state").innerText(), language === "zh" ? /下次启动/ : /next time/);
        await page.locator("#nightly-update").uncheck();await settlePreferences();
        await page.waitForFunction(() => !document.getElementById("nightly-update").disabled);
        assert.equal(await page.locator("#nightly-rules").isVisible(), false);
        const themeSelect = page.locator("#web-color-theme");
        await themeSelect.focus();
        const supportsPicker = await themeSelect.evaluate(node => {
          const enabled = CSS.supports("appearance", "base-select") && CSS.supports("selector(select::picker(select))");
          const style = getComputedStyle(node);
          return { enabled, radius: style.borderRadius, appearance: style.appearance, alignment: style.alignItems };
        });
        assert.equal(supportsPicker.radius, "8px", "A focused select keeps its soft corners");
        assert.equal(supportsPicker.appearance, supportsPicker.enabled ? "base-select" : "none");
        if (supportsPicker.enabled) {
          assert.equal(supportsPicker.alignment, "center", "The selected label and arrow are vertically centered");
          const savedPalette = await themeSelect.inputValue();
          await themeSelect.click();
          await page.locator("#web-color-theme:open").waitFor();
          assert.deepEqual(await themeSelect.evaluate(node => ({
            menu: getComputedStyle(node, "::picker(select)").borderRadius,
            row: getComputedStyle(node.selectedOptions[0]).borderRadius,
          })), { menu: "12px", row: "7px" });
          await page.keyboard.press("Escape");
          await page.locator("#web-color-theme:open").waitFor({ state: "hidden" });
          assert.equal(await themeSelect.inputValue(), savedPalette);
        }
        assert.equal(await page.locator("#privacy-settings").evaluate(node => getComputedStyle(node).borderRadius), "14px");
        assert.equal(await page.locator("#action-confirm").evaluate(node => getComputedStyle(node).borderRadius), "18px");
        const fontSelect = page.locator("#web-font");
        assert.equal(await fontSelect.inputValue(), "geist");
        for (const [value, family] of [["mono", /^ui-monospace/], ["system", /^system-ui/], ["inter", /^Inter,/], ["geist", /^Geist,/]]) {
          await fontSelect.selectOption(value);
          const appearance = await page.evaluate(() => ({
            font: getComputedStyle(document.documentElement).fontFamily,
            palette: document.documentElement.dataset.palette,
            persistedFont: localStorage.getItem("ccdx.dashboard.font"),
          }));
          assert.match(appearance.font, family);
          assert.equal(appearance.palette, palette);
          assert.equal(appearance.persistedFont, value);
        }
        await page.locator('[data-install-platform="windows"]').click();
        assert.match(await page.locator("#install-command").innerText(), /v1\.2\.4\/install\.ps1/);
        assert.doesNotMatch(await page.locator("#install-command").innerText(), /Bypass|allow-remote|ExecutionPolicy/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Full Windows command wraps within the page");
        latestVersion = "1.2.3";await page.locator("#check-updates").click();
        await page.waitForFunction(() => !document.getElementById("check-updates").disabled && document.getElementById("update-latest-row").hidden);
        assert.match(await page.locator("#update-state").innerText(), language === "zh" ? /已是最新/ : /up to date/);
        updateState = "unavailable";await page.locator("#check-updates").click();
        await page.waitForFunction(() => !document.getElementById("check-updates").disabled && document.getElementById("update-state").textContent.includes(document.documentElement.lang === "zh-CN" ? "最新版本未知" : "Latest version unknown"));
        assert.equal(await page.locator("#update-command-row").isVisible(), true);
        updateState = "checked";latestVersion = "1.2.4";
        await page.locator("#check-updates").click();await page.waitForFunction(() => !document.getElementById("check-updates").disabled);
        await page.locator("#update-advanced").evaluate(node => { node.open = true; });
        await page.locator(".update-install > summary").click();
        await page.waitForFunction(() => !document.getElementById("terminal-color-theme").disabled);
        assert.equal(await page.locator("#web-color-theme").inputValue(), palette);
        const terminalPalette = ({ green: "orange", mono: "mono", pink: "pink", klein: "klein", paper: "mono", geist: "mono" })[palette];
        await page.locator("#terminal-color-theme").selectOption(terminalPalette);await settlePreferences();
        await page.waitForFunction(() => !document.getElementById("terminal-color-theme").disabled);
        assert.equal(await page.locator("html").getAttribute("data-palette"), palette);
        assert.equal(await page.locator("#terminal-color-sample").getAttribute("data-terminal-palette"), terminalPalette);
        await page.locator("#web-color-theme").selectOption(palette === "green" ? "klein" : "green");await settlePreferences();
        assert.equal(await page.locator("#terminal-color-theme").inputValue(), terminalPalette);
        await page.locator("#web-color-theme").selectOption(palette);await settlePreferences();
        await page.route("**/_ccdx/ui/settings", async route => {
          if (route.request().method() === "POST") return route.fulfill({status:409,contentType:"application/json",body:JSON.stringify({error:"synthetic save refused"})});
          return route.continue();
        });
        await page.locator("#terminal-color-theme").selectOption("green");await settlePreferences();
        assert.equal(await page.locator("#preferences-retry").isVisible(), true);
        assert.equal(await page.locator("#terminal-color-theme").inputValue(), "green", "Failed preferences retain the draft");
        assert.equal(serviceControl.snapshot().color_theme, terminalPalette);
        await page.unroute("**/_ccdx/ui/settings");
        await page.locator("#preferences-retry").click();await settlePreferences();
        assert.equal(serviceControl.snapshot().color_theme, "green");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.locator("#animation-settings > summary").click();
        await page.waitForFunction(() => document.querySelectorAll(".theme-option").length === 2);
        await page.locator(".theme-option").nth(1).click();
        await page.locator("#refresh").click();
        await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.locator(".theme-option").nth(1).getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator("#save-animation").isHidden(), true);
        await settlePreferences();assert.equal(serviceControl.snapshot().theme, "twin");
        await page.waitForFunction(() => !document.getElementById("setting-open_webui").disabled);
        const openBefore = await page.locator("#setting-open_webui").isChecked();
        await page.locator("#setting-open_webui").setChecked(!openBefore);await settlePreferences();
        await page.waitForFunction(() => !document.getElementById("setting-open_webui").disabled);
        assert.match(await page.locator("#effect-open_webui").innerText(), language === "zh" ? /重启 CCDX 后生效/ : /Next CCDX start/);
        await page.locator("#setting-open_webui").setChecked(openBefore);await settlePreferences();
        await page.waitForFunction(() => !document.getElementById("setting-open_webui").disabled);
        const previousPreferences = serviceControl.snapshot().preferences.values;
        const protectedSettings = { image: serviceControl.snapshot().saved.image_enabled, prediction: serviceControl.snapshot().saved.prediction_enabled, source: codexSource };
        assert.equal(await page.locator("#preferences-auto").isChecked(), true);
        assert.equal(await page.locator("#privacy-settings").evaluate(node => node.previousElementSibling.id), "version-updates");
        assert.equal(await page.locator("#settings-preferences").evaluate(node => node.previousElementSibling.id), "request-limits");
        const barkPanel = page.locator("#bark-notifications");
        assert.equal(await page.locator("#web-appearance-note").count(), 1);
        assert.equal(await barkPanel.evaluate(node => node.open), false);
        assert.equal(await page.locator("#bark-settings").isVisible(), false);
        const barkTitle = barkPanel.locator("summary");
        await barkTitle.press("Enter");
        assert.equal(await page.locator("#bark-heading img").count(), 0);
        assert.equal(await page.locator("#bark-enabled").isChecked(), false);
        const barkSessionName = page.locator("#bark-include-session-name");
        assert.equal(await barkSessionName.isChecked(), false);
        assert.equal(await page.locator("#bark-minutes").inputValue(), "30");
        assert.equal(await page.locator("#bark-url").getAttribute("type"), "password");
        const supportedBark = await page.locator("#bark-sources").innerText();
        for (const app of [/Codex/, /Claude/, /Antigravity/]) assert.match(supportedBark, app);
        const barkGeometry = await page.locator("#bark-settings").evaluate(form => {
          const password = form.elements.url.getBoundingClientRect(), title = form.elements.title.getBoundingClientRect();
          const toggle = form.elements.enabled.getBoundingClientRect();
          const text = form.querySelector(".bark-toggle span").getBoundingClientRect();
          return { fieldsAligned: Math.abs(password.left - title.left) <= 1, switchGap: text.left - toggle.right, fits: password.right <= innerWidth };
        });
        assert.equal(barkGeometry.fieldsAligned && barkGeometry.fits && barkGeometry.switchGap <= 20, true);
        const barkMinutes = page.locator("#bark-minutes");
        const barkLongTasks = page.locator('#bark-settings input[value="threshold"]');
        const barkEveryCompletion = page.locator('#bark-settings input[value="all"]');
        assert.equal(await barkLongTasks.isChecked(), true);
        for (const [minutes, minimum] of [[45, 45], [0, 45], [30, 30]]) {
          await barkSessionName.setChecked(minutes !== 30);
          if (minutes === 0) await barkLongTasks.press("ArrowLeft");
          else if (await barkEveryCompletion.isChecked()) {
            await barkEveryCompletion.press("ArrowRight");
            assert.equal(await barkMinutes.inputValue(), "45");
          }
          assert.equal(await barkMinutes.isVisible(), minutes > 0);
          if (minutes > 0) await barkMinutes.fill(String(minutes));
          const savedBark = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/settings") && response.request().method() === "POST");
          await page.locator("#bark-settings button[type=submit]").click();
          const saved = await savedBark;
          assert.equal(saved.ok(), true);
          await page.waitForFunction(() => /Saved|已保存/i.test(document.getElementById("bark-status").textContent));
          assert.equal(serviceControl.snapshot().bark.minutes, minutes);
          assert.equal(serviceControl.snapshot().bark.minimum_minutes, minimum);
          assert.equal(serviceControl.snapshot().bark.enabled, false);
          assert.equal(serviceControl.snapshot().bark.include_session_name, minutes !== 30);
        }
        await barkTitle.press("Enter");
        await page.locator("#bark-settings").waitFor({ state: "hidden" });
        const autoSave = page.locator("#preferences-auto");
        assert.equal(await autoSave.isChecked(), true);
        const savedAutoMode = page.waitForResponse(response => {
          const request = response.request();
          if (!response.url().endsWith("/_ccdx/ui/settings") || request.method() !== "POST") return false;
          const body = request.postDataJSON();
          return body?.action === "preferences" && body.values?.auto_save_settings === false;
        });
        await autoSave.click();
        assert.equal((await savedAutoMode).ok(), true);
        await settlePreferences();
        assert.equal(await autoSave.isChecked(), false);
        assert.equal(serviceControl.snapshot().preferences.values.auto_save_settings, false);
        await page.locator("#terminal-color-theme").selectOption("pink");
        await page.locator("#setting-open_webui").setChecked(!previousPreferences.open_webui);
        await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.locator("#terminal-color-theme").inputValue(), "pink", "Polling retains manual drafts");
        assert.equal(serviceControl.snapshot().color_theme, previousPreferences.terminal_color_theme, "Manual changes are not persisted early");
        await page.locator("#preferences-save").click();await settlePreferences();
        assert.equal(serviceControl.snapshot().color_theme, "pink");
        const savedBeforeReset = serviceControl.snapshot().preferences.values;
        await page.locator("#preferences-reset").click();await page.locator("#preferences-dialog").waitFor({state:"visible"});
        assert.match(await page.locator("#preferences-dialog-scope").innerText(), language === "zh" ? /账号与密钥/ : /Accounts and keys/);
        await page.locator("#preferences-dialog-confirm").click();await settlePreferences();
        assert.equal(serviceControl.snapshot().preferences.values.terminal_color_theme, "green");
        assert.equal(serviceControl.snapshot().preferences.values.terminal_animation, "comet");
        assert.equal(await page.locator("html").getAttribute("data-palette"), "green");
        assert.equal(await page.locator("#preferences-backup").isVisible(), true);
        assert.deepEqual({image:serviceControl.snapshot().saved.image_enabled,prediction:serviceControl.snapshot().saved.prediction_enabled,source:codexSource}, protectedSettings);
        await page.locator("#preferences-restore").click();await page.locator("#preferences-dialog-confirm").click();await settlePreferences();
        assert.deepEqual(serviceControl.snapshot().preferences.values, savedBeforeReset);
        assert.equal(await page.locator("html").getAttribute("data-palette"), palette);
        await page.locator("#terminal-color-theme").selectOption(previousPreferences.terminal_color_theme);
        await page.locator("#setting-open_webui").setChecked(previousPreferences.open_webui);
        await page.locator("#preferences-auto").click();
        await page.locator("#preferences-dialog").waitFor({state:"visible"});
        await page.locator("#preferences-dialog-confirm").click();await settlePreferences();
        assert.equal(serviceControl.snapshot().preferences.values.auto_save_settings, true);
        if (language === "en" && theme === "light" && width === 1280 && palette === "green") {
          const beforeBlockedBackup = serviceControl.snapshot().preferences.values;
          await page.evaluate(() => { window.realPreferenceStorage = Storage.prototype.setItem;Storage.prototype.setItem = function(key, value) { if (key === "ccdx.dashboard.preferences-backup") throw Error("storage fixture denied");return window.realPreferenceStorage.call(this, key, value); }; });
          await page.locator("#preferences-reset").click();await page.locator("#preferences-dialog-confirm").click();
          await page.waitForFunction(() => document.getElementById("preferences-error").textContent.includes("backup"));
          assert.deepEqual(serviceControl.snapshot().preferences.values, beforeBlockedBackup, "A browser backup failure makes no server reset");
          await page.evaluate(() => { Storage.prototype.setItem = window.realPreferenceStorage; });
          await page.locator("#terminal-color-theme").selectOption("pink");await settlePreferences();
          await page.locator("#terminal-color-theme").selectOption(previousPreferences.terminal_color_theme);await settlePreferences();
          let releaseRead, readStarted, intercepted = false;
          const staleGate = new Promise(resolve => { releaseRead = resolve; }), staleStarted = new Promise(resolve => { readStarted = resolve; });
          await page.route("**/_ccdx/ui/settings", async route => {
            if (route.request().method() === "GET" && !intercepted) {
              intercepted = true;const stale = serviceControl.snapshot();stale.terminal = { ...stale.terminal, last_notice: "stale-read-applied" };readStarted();await staleGate;return route.fulfill({json:stale});
            }
            return route.continue();
          });
          await page.locator("#refresh").click();await staleStarted;
          await page.locator("#setting-open_webui").setChecked(!previousPreferences.open_webui);await settlePreferences();
          releaseRead();await page.waitForFunction(() => document.getElementById("process-notice").textContent === "stale-read-applied");
          assert.equal(await page.locator("#setting-open_webui").isChecked(), !previousPreferences.open_webui, "A late read cannot undo a saved preference");
          await page.unroute("**/_ccdx/ui/settings");
          await page.locator("#setting-open_webui").setChecked(previousPreferences.open_webui);await settlePreferences();
        }
        assert.equal(await page.evaluate(() => window.savedCalendar === document.querySelector(".calendar-day") && window.savedModelRow === document.querySelector("#live-models-body tr")), true);
        assert.equal(await page.locator("#analytics-range").inputValue(), "90");
        if (output && language === "zh") { await page.evaluate(() => window.scrollTo(0, 0));await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-${width}-settings.png`), fullPage: true }); }
        const before = models;
        await page.clock.fastForward(1800000);
        assert.equal(models, before, "A hidden catalog is not polled");
        const motionCount = await page.evaluate(() => atomMotions.length);
        await page.locator("#auto-refresh").click();
        await page.clock.fastForward(1800000);
        assert.equal(models, before);
        assert.equal(await page.evaluate(() => atomMotions.length), motionCount);
        await page.emulateMedia({ reducedMotion: "reduce" });
        const chartMotionCount = await page.evaluate(() => chartMotions.length);
        await page.locator(".sidebar-brand #status-icon").click();
        assert.equal(await page.evaluate(() => atomMotions.length), motionCount, "Reduced motion also suppresses logo click rotations");
        await nav("usage");
        await page.locator("#analytics-view").selectOption("bars");
        await page.locator("#analytics-view").selectOption("line");
        assert.equal(await page.evaluate(() => chartMotions.length), chartMotionCount, "Reduced motion keeps both charts static");
        await page.locator("#refresh").click();
        await page.waitForFunction(() => !document.getElementById("refresh").disabled);
        assert.equal(await page.evaluate(() => atomMotions.length), motionCount, "Reduced motion suppresses new atom rotations");
        await nav("overview");
        assert.equal(await page.locator(".activity-lamp").evaluate(node => getComputedStyle(node, "::before").animationName), "none", "Reduced motion keeps the idle halo static");
        geminiAppState="stopped";modelActivity = 2;await page.locator("#refresh").click();
        await page.waitForFunction(() => document.getElementById("model-activity").dataset.state === "active");
        assert.equal(await page.locator(".activity-dots i").first().evaluate(node => getComputedStyle(node).animationName), "none");
        assert.equal(await page.locator(".activity-dots i").first().evaluate(node => getComputedStyle(node).opacity), "1");
        await page.clock.fastForward(6001);
        assert.equal(await page.locator("#model-activity").getAttribute("data-state"), "unknown", "Manual snapshots expire without extra network work");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        if (palette === "green" && language === "en" && theme === "light" && width === 1280) {
          const brokenUsage = await fs.readFile(new URL("../src/dashboard/usage.js", import.meta.url), "utf8");
          await page.route("**/usage.js*", async route => {
            const response=await route.fetch({headers:{...route.request().headers(),"if-none-match":"\"fault-injection\""}}),body=await response.text();
            assert.ok(body.includes(brokenUsage),"The fault must reach the actual delivered usage module");
            await route.fulfill({status:200,contentType:"text/javascript",body:body.replace(brokenUsage,brokenUsage+"\nwindow.workingUsageCreate=ccdxDashboardUsage.create;ccdxDashboardUsage.create=()=>{throw Error('synthetic optional-view failure')};")});
          });
          await page.reload();await nav("usage");
          if (await page.locator("#usage-analytics").getAttribute("open") === null) await page.locator("#usage-analytics > summary").click();
          await page.locator("#usage-analytics .view-error").waitFor();
          await nav("system");await page.waitForFunction(() => !document.getElementById("nightly-update").disabled);
          assert.equal(await page.locator("#nightly-update").isVisible(), true, "Optional chart failure does not break settings");
          await page.evaluate(() => { ccdxDashboardUsage.create = window.workingUsageCreate; });
          await nav("usage");await page.locator("#usage-analytics .view-error button").click();
          await page.locator("#usage-analytics .view-error").waitFor({ state: "hidden" });
        }
        if (palette === "green" && theme === "light") {
          await nav("codex");
          await page.locator("#fix-prediction").evaluate(node => { for (let current = node; current; current = current.parentElement) if (current.tagName === "DETAILS") current.open = true; });
          const actions = await page.evaluate(() => ["fix-prediction", "prediction-setup", "prediction-remove"].map(id => { const node = document.getElementById(id), box = node.getBoundingClientRect();return { parent: node.parentElement.className, x: box.x, y: box.y, right: box.right, bottom: box.bottom, height: box.height }; }));
          assert.ok(actions.every(action => action.parent.includes("section-actions") && action.height === 32));
          for (let i = 0; i < actions.length; i++) for (let j = i + 1; j < actions.length; j++) assert.ok(actions[j].x >= actions[i].right + 8 || actions[j].y >= actions[i].bottom + 8, "Prediction actions have real horizontal or wrapped vertical spacing");
          if (width >= 1280) assert.ok(actions.every(action => action.y === actions[0].y));
          if (output && language === "zh") await page.locator("#prediction-settings").screenshot({ path: path.join(output, `${engine}-prediction-actions-${width}.png`) });
          assert.equal(await page.locator("#image-setup-form").count(), 0);
          assert.equal(await page.locator("#image-models").count(), 1);
          await page.locator("#codex-request-limits").evaluate(node => { node.open = true; });
          await page.locator("#codex-raw-body-limit").fill("257");await page.locator("#codex-raw-body-limit-save").click();
          assert.equal(serviceControl.snapshot().codex_raw_body.bytes, 64 * 1048576);
          await page.locator("#codex-raw-body-limit").fill("128");await page.locator("#codex-raw-body-limit").blur();
          await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
          assert.equal(await page.locator("#codex-raw-body-limit").inputValue(), "128", "Codex compressed limit draft survives refresh");
          await page.locator("#codex-raw-body-limit").press("Enter");
          await page.waitForFunction(() => !document.getElementById("codex-raw-body-limit-save").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().codex_raw_body.bytes, 128 * 1048576);
          await page.locator("#codex-raw-body-limit-default").click();
          await page.waitForFunction(() => !document.getElementById("codex-raw-body-limit-default").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().codex_raw_body.bytes, 64 * 1048576);
          await nav("system");
          await page.locator("#request-limits").evaluate(node => { node.open = true; });
          const limitColumns = await page.locator("#request-limits").evaluate(node => [...node.querySelectorAll(".section-actions")].map(row =>
            [...row.querySelectorAll("input,button")].map(control => control.getBoundingClientRect().left)));
          assert.equal(limitColumns.length, 3);
          assert.ok(limitColumns.slice(1).every(row => limitColumns[0].every((left, index) => Math.abs(left - row[index]) <= 1)), "Request limit controls share aligned columns");
          await page.locator("#decoded-limit").fill("257");await page.locator("#decoded-limit").blur();
          await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
          assert.equal(await page.locator("#decoded-limit").inputValue(), "257", "A blurred draft survives status refresh");
          await page.locator("#decoded-limit").fill("256");await page.locator("#decoded-limit-save").click();
          await page.waitForFunction(() => !document.getElementById("decoded-limit-save").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().decoded_body.bytes, 256 * 1048576);
          await page.locator("#inflight-body-limit").fill("129");await page.locator("#inflight-body-limit-save").click();
          assert.equal(serviceControl.snapshot().inflight_body.bytes, 32 * 1048576);
          await page.locator("#inflight-body-limit").fill("64");await page.locator("#inflight-body-limit").blur();
          await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
          assert.equal(await page.locator("#inflight-body-limit").inputValue(), "64", "Shared limit draft survives refresh");
          await page.locator("#inflight-body-limit").press("Enter");
          await page.waitForFunction(() => !document.getElementById("inflight-body-limit-save").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().inflight_body.bytes, 64 * 1048576);
          await page.locator("#inflight-body-limit-default").click();
          await page.waitForFunction(() => !document.getElementById("inflight-body-limit-default").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().inflight_body.bytes, 32 * 1048576);
          await page.locator("#upstream-body-limit").fill("65");await page.locator("#upstream-body-limit-save").click();
          assert.equal(serviceControl.snapshot().upstream_body.bytes, 30 * 1048576);
          await page.locator("#upstream-body-limit").fill("48");await page.locator("#upstream-body-limit").blur();
          await page.locator("#refresh").click();await page.waitForFunction(() => !document.getElementById("refresh").disabled);
          assert.equal(await page.locator("#upstream-body-limit").inputValue(), "48", "Copilot outbound limit draft survives refresh");
          await page.locator("#upstream-body-limit").press("Enter");
          await page.waitForFunction(() => !document.getElementById("upstream-body-limit-save").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().upstream_body.bytes, 48 * 1048576);
          await page.locator("#upstream-body-limit-default").click();
          await page.waitForFunction(() => !document.getElementById("upstream-body-limit-default").hasAttribute("aria-busy"));
          assert.equal(serviceControl.snapshot().upstream_body.bytes, 30 * 1048576);
          const beforeUpdate = manualUpdates;
          await page.locator("#install-update").click();
          const updateResponse = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/settings")
            && response.request().method() === "POST" && response.request().postDataJSON()?.action === "update");
          await page.locator("#action-confirm-apply").click();
          assert.ok((await updateResponse).ok());
          await page.waitForFunction(() => !document.getElementById("install-update").hasAttribute("aria-busy"));
          assert.equal(manualUpdates, beforeUpdate + 1);
        }
        assert.equal(await page.locator('[data-route="gemini"] span').innerText(),"Antigravity");
        const geminiReadsBeforeEntry = geminiConfigurationReads;
        const geminiEntry = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini") && response.request().method() === "GET");
        await page.locator('[data-route="gemini"]').click();
        const entryResponse = await geminiEntry;
        assert.ok(entryResponse.ok());
        assert.equal(await entryResponse.finished(), null);
        await page.waitForFunction(()=>globalThis.ccdxAntigravity?.state?.application?.configuration==="configured"&&!document.getElementById("gemini-enabled").disabled);
        await page.locator('#application-launch').waitFor({ state: 'visible' });
        assert.equal(geminiConfigurationReads - geminiReadsBeforeEntry, 1, "Antigravity reads application configuration once on entry");
        const appHeader = await page.locator('.intro').evaluate(header => {
          const box = header.getBoundingClientRect(), title = header.querySelector('h1').getBoundingClientRect(), launch = header.querySelector('#application-launch').getBoundingClientRect();
          return { mode: getComputedStyle(header).display, wrap: getComputedStyle(header).flexWrap,
            aligned: title.right <= launch.left && launch.top < title.bottom, within: launch.left >= box.left - 1 && launch.right <= box.right + 1, right: Math.abs(launch.right - box.right) <= 1 };
        });
        assert.equal(appHeader.mode, "flex");assert.equal(appHeader.wrap, "wrap");assert.equal(appHeader.within, true);assert.equal(appHeader.right, true);
        if (width >= 1024) assert.equal(appHeader.aligned, true, "Title and launch controls share the desktop header row");
        if(!await page.locator("#gemini-enabled").isChecked())await page.locator("#gemini-enabled").check();
        await page.waitForFunction(()=>document.querySelectorAll('#gemini-models tr').length===2&&document.querySelectorAll('#gemini-models input').length===2&&!document.getElementById("gemini-enabled").disabled);
        phase = "antigravity";
        assert.equal(await page.locator("#gemini-refresh").count(), 0, "Application page uses the shared catalog refresh");
        const refreshAntigravityStatus = async () => {
          await page.evaluate(() => { window.geminiBeforeRefresh = globalThis.ccdxAntigravity.state; });
          const status = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini") && response.request().method() === "GET");
          await page.locator("#refresh").click();
          assert.ok((await status).ok());
          await page.waitForFunction(() => globalThis.ccdxAntigravity.state !== window.geminiBeforeRefresh && !document.getElementById("gemini-enabled").disabled);
        };
        const syncSavedModels = async () => {
          await page.waitForFunction(()=>!document.getElementById("gemini-sync").disabled);
          const sync = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini")
            && response.request().method()==="POST" && response.request().postDataJSON()?.action==="sync-models");
          await page.locator("#gemini-sync").click();
          assert.ok((await sync).ok());
          await page.waitForFunction(()=>document.getElementById("gemini-sync").disabled && !globalThis.ccdxAntigravity.pending);
        };
        const modelBoxes=page.locator("#gemini-models td:first-child input");
        assert.equal(await page.locator("#gemini-models td:nth-child(4) input").count(),0,"Reasoning is capability text, as on Codex and Claude");
        for(const text of await page.locator("#gemini-models td:nth-child(4)").allTextContents())assert.equal(text,"low / medium / high");
        assert.equal(await page.locator("#gemini-models tr").count(),2,"Two models share their reasoning choices within two rows");
        const initialCatalog=await page.request.post(`http://127.0.0.1:${server.address().port}/antigravity/v1internal:fetchAvailableModels`,{data:{}});
        assert.equal(initialCatalog.status(),200);
        assert.equal(Object.keys((await initialCatalog.json()).models).filter(id=>id.startsWith("ccdx-copilot-")).length,6,"Each case starts with the native client's full model list loaded");
        await refreshAntigravityStatus();
        assert.equal(await page.locator("#gemini-reopen").isVisible(),false);
        const selectedRoutes=["ccdx-copilot-gemini-4-carbon-high",...['low','medium','high'].map(level=>'ccdx-copilot-gemini-4-argon-'+level)];
        const subset=await page.request.post(`http://127.0.0.1:${server.address().port}/_ccdx/ui/gemini`,{headers:{'X-CCDX-Dashboard':'1',Origin:`http://127.0.0.1:${server.address().port}`},data:{action:'models',models:selectedRoutes,default_model:selectedRoutes[0]}});assert.equal(subset.status(),200);
        await refreshAntigravityStatus();
        assert.equal(await modelBoxes.first().isChecked(),true,"A saved effort subset is a selected model");
        const timeoutSetting = page.locator("#gemini-copilot-timeout");
        assert.equal(await timeoutSetting.inputValue(), "");
        await timeoutSetting.fill("180");
        const timeoutSave = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini") && response.request().method() === "POST");
        await page.locator("#gemini-save").click();
        const timeoutResponse = await timeoutSave;
        assert.deepEqual(timeoutResponse.request().postDataJSON(), { action: "models", copilot_timeout_seconds: 180 });
        const storedTimeout = await timeoutResponse.json();
        assert.equal(storedTimeout.copilot_timeout.effective_ms, 180000);
        assert.deepEqual(storedTimeout.selected_models, selectedRoutes);
        await page.waitForFunction(()=>!document.getElementById("gemini-copilot-timeout").disabled);
        await timeoutSetting.fill("240");await page.locator("#gemini-cancel").click();
        assert.equal(await timeoutSetting.inputValue(), "180");
        await refreshAntigravityStatus();
        assert.equal(await timeoutSetting.inputValue(), "180");
        await timeoutSetting.fill("");await page.locator("#gemini-save").click();
        await page.waitForFunction(()=>!document.getElementById("gemini-enabled").disabled);
        assert.equal(await timeoutSetting.inputValue(), "");
        const streamIdleSetting = page.locator("#gemini-copilot-stream-idle-timeout");
        assert.equal(await streamIdleSetting.inputValue(), "");
        assert.match(await streamIdleSetting.getAttribute("placeholder") || "", /300/);
        await streamIdleSetting.fill("300");
        const streamIdleSave = page.waitForResponse(response => response.url().endsWith("/_ccdx/ui/gemini") && response.request().method() === "POST");
        await page.locator("#gemini-save").click();
        const streamIdleResponse = await streamIdleSave;
        assert.deepEqual(streamIdleResponse.request().postDataJSON(), { action: "models", copilot_stream_idle_timeout_seconds: 300 });
        const storedStreamIdle = await streamIdleResponse.json();
        assert.equal(storedStreamIdle.copilot_stream_idle_timeout.effective_ms, 300000);
        assert.deepEqual(storedStreamIdle.selected_models, selectedRoutes);
        await page.waitForFunction(()=>!document.getElementById("gemini-copilot-stream-idle-timeout").disabled);
        await streamIdleSetting.fill("360");await page.locator("#gemini-cancel").click();
        assert.equal(await streamIdleSetting.inputValue(), "300");
        await refreshAntigravityStatus();
        assert.equal(await streamIdleSetting.inputValue(), "300");
        await streamIdleSetting.fill("");await page.locator("#gemini-save").click();
        await page.waitForFunction(()=>!document.getElementById("gemini-enabled").disabled);
        assert.equal(await streamIdleSetting.inputValue(), "");
        const carbonDefault=page.locator("#gemini-models tr").filter({hasText:"Gemini 4 Carbon"}).locator("td:last-child button");
        assert.equal(await carbonDefault.getAttribute("aria-pressed"),"true");
        await modelBoxes.first().uncheck();
        assert.equal(await carbonDefault.getAttribute("aria-pressed"),"false");
        await modelBoxes.first().check();
        assert.equal(await carbonDefault.getAttribute("aria-pressed"),"true");
        assert.equal(await page.locator("#gemini-save").isDisabled(),true,"Off/on restores the saved subset and default");
        await modelBoxes.first().uncheck();
        await refreshAntigravityStatus();
        assert.equal(await modelBoxes.first().isChecked(),false,"Refresh keeps the model draft");
        geminiAppState="running";await page.locator("#gemini-enabled").uncheck();await page.waitForFunction(()=>!document.getElementById("gemini-enabled").disabled);
        assert.equal(await page.locator('#gemini-reopen').isVisible(),false);assert.equal(await page.locator('#gemini-open').isVisible(),false,"The shared application header owns the launch action");
        assert.equal(await modelBoxes.count(),2,"Pausing retains both model choices");assert.equal(await modelBoxes.first().isChecked(),false,"Pausing keeps the model draft");
        await page.locator("#gemini-enabled").check();await page.waitForFunction(()=>!document.getElementById("gemini-enabled").disabled);
        geminiAppState="stopped";await page.locator("#gemini-save").click();
        await page.waitForFunction(()=>!document.getElementById("gemini-sync").disabled);
        const beforeSync=await page.request.post(`http://127.0.0.1:${server.address().port}/antigravity/v1internal:fetchAvailableModels`,{data:{}});
        assert.ok((await beforeSync.json()).models[selectedRoutes[0]],"A saved deselection leaves the running App catalog unchanged");
        await syncSavedModels();
        await refreshAntigravityStatus();
        assert.equal(await modelBoxes.first().isChecked(),false);
        await modelBoxes.first().check();await page.locator("#gemini-cancel").click();
        assert.equal(await modelBoxes.first().isChecked(),false);
        assert.equal(await page.locator("#gemini-reopen").isVisible(),false,"The stopped app uses the header Open action");
        const alternate=language==="zh"?"Source":"来源";
        await page.locator("#language-toggle").click();await page.waitForFunction(expected=>document.querySelector('#gemini-models td[data-label]')?.dataset.label===expected,alternate);
        assert.equal(await page.locator('#gemini-models [undefined]').count(),0);await page.locator("#language-toggle").click();
        const catalogResponse=await page.request.post(`http://127.0.0.1:${server.address().port}/antigravity/v1internal:fetchAvailableModels`,{data:{}});assert.equal(catalogResponse.status(),200);
        await refreshAntigravityStatus();
        assert.equal(await page.locator("#gemini-reopen").isVisible(),false,"Native catalog discovery acknowledges the saved model selection");
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false,"Antigravity fits the existing responsive layout");
        if(output){await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.join(output,`${engine}-${palette}-${theme}-${width}-antigravity.png`),fullPage:true});}
        await modelBoxes.first().check();await page.locator("#gemini-save").click();
        await syncSavedModels();
        if(language==="zh"&&theme==="dark"&&width===1280){
          const before=geminiRefreshes;
          await modelBoxes.first().uncheck();
          await page.evaluate(()=>{
            window.geminiDraftNode=document.querySelector("#gemini-models input");
            window.geminiDraftNode.focus();
            window.geminiPageReads=0;
            window.addEventListener("ccdx-gemini-state",()=>{if(location.hash==="#gemini")window.geminiPageReads++;});
          });
          await nav("overview");await nav("gemini");
          await page.waitForFunction(()=>window.geminiPageReads>0);
          assert.ok(await page.evaluate(()=>document.activeElement===window.geminiDraftNode),"Reopening restores the model control's focus");
          const getStatus=page.waitForResponse(response=>response.url().endsWith("/_ccdx/ui/gemini")&&response.request().method()==="GET");
          await page.locator("#refresh").click();await getStatus;
          assert.equal(geminiRefreshes,before,"The top refresh only reads local Antigravity status");
          assert.ok(await page.evaluate(()=>document.querySelector("#gemini-models input")===window.geminiDraftNode));
          assert.equal(await modelBoxes.first().isChecked(),false,"The draft survives leaving the page and refreshing");
          const selectGithubCatalog = async () => {
            await nav("models");
            await page.locator("#model-provider-github").click();
            await page.locator("#source-models-tab").click();
            await page.evaluate(async () => { await dashboardRefresh.state("models").pending; });
            await page.waitForFunction(() => !document.getElementById("refresh-models").disabled);
          };
          const githubRead = response => response.url().includes("/_ccdx/ui/models/live?provider=github");
          await selectGithubCatalog();
          geminiExpand=true;
          const beforeExpanded=geminiRefreshes;
          const catalogRead=page.waitForResponse(githubRead);
          const synced=page.waitForResponse(response=>response.url().endsWith("/_ccdx/ui/gemini?scope=summary")&&response.request().method()==="GET");
          await page.locator("#refresh-models").click();
          assert.ok((await catalogRead).ok());
          assert.equal((await (await synced).json()).models.some(model=>model.id.includes("hydrogen")),true);
          await nav("gemini");
          await page.waitForFunction(()=>document.querySelectorAll('#gemini-models input').length===3&&!document.getElementById('gemini-enabled').disabled);
          assert.equal(geminiRefreshes,beforeExpanded+1);assert.equal(await modelBoxes.first().isChecked(),false,"A shared upstream refresh keeps the unsaved model draft");
          const hydrogen=page.locator('#gemini-models tr').filter({hasText:'Gemini 4 Hydrogen'});assert.equal(await hydrogen.locator('td').nth(3).textContent(),'low / medium / high / xhigh');
          if (width === 1280) {
            const modelNameLines = await hydrogen.locator("td label").evaluate(label => {
              const name = [...label.childNodes].find(node => node.nodeType === Node.TEXT_NODE);
              const original = name.data;
              try {
                name.data = "DeepSeek-V4.1-Flash-1017";
                const range = document.createRange();
                range.selectNodeContents(name);
                return range.getClientRects().length;
              } finally { name.data = original; }
            });
            assert.equal(modelNameLines, 1, "The model column has enough room for a typical long identifier");
          }
          await selectGithubCatalog();
          geminiRefreshFailure=true;
          const failedCatalog=page.waitForResponse(githubRead);
          await page.locator("#refresh-models").click();
          assert.ok(!(await failedCatalog).ok());
          await nav("gemini");
          await page.waitForFunction(()=>!document.getElementById('gemini-enabled').disabled);
          assert.equal(await hydrogen.count(),1);assert.equal(await modelBoxes.first().isChecked(),false,"A failed upstream refresh retains the list and draft");
          geminiRefreshFailure=false;await page.locator('#gemini-cancel').click();await hydrogen.locator('input').check();await page.locator('#gemini-save').click();await syncSavedModels();
          const reply=await page.request.post(`http://127.0.0.1:${server.address().port}/antigravity/v1internal:fetchAvailableModels`,{data:{}}),native=await reply.json();
          assert.ok(native.models['ccdx-copilot-gemini-4-hydrogen-xhigh']);assert.equal(native.models.native.model,'NATIVE');
          await page.setViewportSize({width:320,height:900});assert.equal(await page.locator('#gemini-model-form').evaluate(node=>node.scrollWidth>node.clientWidth),false);await page.setViewportSize({width,height:900});
          geminiExpand=false;geminiRegistry.models=geminiBase();
          const reset=await page.request.post(`http://127.0.0.1:${server.address().port}/_ccdx/ui/gemini`,{headers:{'X-CCDX-Dashboard':'1',Origin:`http://127.0.0.1:${server.address().port}`},data:{action:'models',models:['carbon','argon'].flatMap(name=>['low','medium','high'].map(level=>'ccdx-copilot-gemini-4-'+name+'-'+level))}});assert.equal(reset.status(),200);
        }
        if(language==="zh"&&theme==="dark"&&width===1280){
          await refreshAntigravityStatus();
          await page.waitForFunction(()=>document.querySelectorAll('#gemini-models tr').length===2&&!document.getElementById('gemini-enabled').disabled);
          assert.equal(await page.locator("#gemini-recovery").count(), 0);
        }
        const argonDefault=page.locator('#gemini-models tr').filter({hasText:'Gemini 4 Argon'}).locator('td:last-child button');
        await argonDefault.click();assert.equal(await argonDefault.getAttribute('aria-pressed'),'true');
        await page.locator('#gemini-cancel').click();assert.equal(await argonDefault.getAttribute('aria-pressed'),'false');
        await argonDefault.click();await page.locator('#gemini-save').click();
        await syncSavedModels();
        assert.equal(await page.locator('#gemini-reopen').isVisible(),false,"The model form does not add a second reopen instruction");
        const nativeCatalog=()=>page.request.post(`http://127.0.0.1:${server.address().port}/antigravity/v1internal:fetchAvailableModels`,{data:{}});
        assert.equal((await (await nativeCatalog()).json()).defaultAgentModelId,'ccdx-copilot-gemini-4-argon-medium');
        await page.locator('#gemini-use-app-default').click();await page.locator('#gemini-save').click();
        await syncSavedModels();
        assert.equal((await (await nativeCatalog()).json()).defaultAgentModelId,'native');
        if(language==="zh"&&theme==="dark"&&width===1280){
          const launches=[];
          const match="**/_ccdx/ui/gemini";
          const routeLaunch=async route=>{
            if(route.request().method()!=="POST")return route.continue();
            const input=route.request().postDataJSON();
            if(input?.action!=="web-open")return route.continue();
            launches.push(input);
            await route.fulfill({json:{launch_preference:input.launch_mode||null,last_operation:{status:input.launch_mode?"opened":"launch_choice_required"}}});
          };
          await page.route(match,routeLaunch);
          const toggle=page.locator("#application-launch-options"), menu=page.locator("#antigravity-launch-menu");
          assert.equal(await page.locator("#application-launch > #application-state").count(),1,"Antigravity's status stays with the launch controls");
          const arrow = await toggle.evaluate(node => {
            const mark = getComputedStyle(node, "::before");
            return { width: mark.width, height: mark.height, mask: mark.maskImage, alignment: getComputedStyle(node).alignItems };
          });
          assert.deepEqual([arrow.width, arrow.height, arrow.alignment], ["14px", "14px", "center"]);
          assert.ok(arrow.mask.startsWith("url("), "The launch menu uses the shared chevron");
          await page.evaluate(()=>window.dispatchEvent(new CustomEvent("ccdx-gemini-state",{detail:{
            application:{status:"running",connection:"observed",inspection:Number.MAX_SAFE_INTEGER},
          }})));
          assert.equal(await page.locator("#application-state").isVisible(),false,"Antigravity omits the routine connected status");
          await page.evaluate(()=>window.dispatchEvent(new CustomEvent("ccdx-gemini-state",{detail:{
            application:{status:"stopped",inspection:Number.MAX_SAFE_INTEGER},
          }})));
          assert.equal(await page.locator("#application-state").isVisible(),true,"Actionable application state remains visible");
          await toggle.press("ArrowDown");
          await menu.waitFor({state:"visible"});
          await page.keyboard.press("Escape");
          await menu.waitFor({state:"hidden"});
          assert.equal(await toggle.evaluate(node=>node===document.activeElement),true);
          await page.locator("#application-open").click();
          await page.locator("#antigravity-open-gateway").waitFor({state:"visible"});
          await page.locator("#antigravity-open-gateway").click();
          await page.locator("#antigravity-open-gateway").waitFor({state:"hidden"});
          await toggle.click();
          assert.equal(await page.locator("#antigravity-open-gateway").getAttribute("aria-checked"),"true");
          await page.locator("#antigravity-open-gateway").press("ArrowUp");
          await page.keyboard.press("Enter");
          await menu.waitFor({state:"hidden"});
          await page.waitForFunction(()=>!document.getElementById("application-open").disabled);
          assert.deepEqual(launches,[{action:"web-open"},{action:"web-open",launch_mode:"gateway"},{action:"web-open",launch_mode:"google"}]);
          await page.unroute(match,routeLaunch);
        }
        await page.locator('[data-route="models"]').click();
        await page.locator("#model-provider-github").click();
        await page.locator('[data-route="overview"]').click();
        const antigRow=page.locator("#provider-clients tr").filter({hasText:"Antigravity"});
        await antigRow.waitFor();assert.equal(await antigRow.locator(".state-icon").count(),2,"Antigravity uses the common setup/service status icons");
        assert.equal(await antigRow.locator("td").nth(3).locator(".state-ok").count(),1,"A running local service is ready independently of request activity");
        if (output && language === "zh") await page.screenshot({ path: path.join(output, `${engine}-${palette}-${theme}-${width}-overview.png`), fullPage: true });
        phase = "sidebar";
        const expandedWidth = (await page.locator("main").boundingBox()).width;
        await sidebarToggle.focus();
        await page.keyboard.press("Enter");
        assert.equal(await sidebarToggle.getAttribute("aria-expanded"), "false");
        const requestLink = page.locator('#sidebar-navigation a[data-route="requests"]');
        const sidebarTooltip = page.locator("#sidebar-tooltip");
        const requestsText = language === "zh" ? "请求记录" : "Requests";
        await requestLink.hover();
        await sidebarTooltip.waitFor({ state: "visible" });
        assert.equal(await sidebarTooltip.textContent(), requestsText);
        await sidebarToggle.hover();
        await sidebarTooltip.waitFor({ state: "hidden" });
        await requestLink.focus();
        await sidebarTooltip.waitFor({ state: "visible" });
        assert.equal(await sidebarTooltip.textContent(), requestsText);
        await page.keyboard.press("Escape");
        await sidebarTooltip.waitFor({ state: "hidden" });
        assert.equal(await requestLink.evaluate(node => node === document.activeElement), true);
        assert.equal(await requestLink.locator("span").evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
        if (width > 640) assert.ok((await page.locator("main").boundingBox()).width > expandedWidth);
        await nav("requests");
        assert.equal(await requestLink.getAttribute("aria-current"), "page");
        assert.equal(await page.locator(".request-run-summary").evaluate(node => {
          const style = getComputedStyle(node);
          return style.borderTopWidth === "1px" && style.borderBottomWidth === "1px" &&
            style.borderInlineStartWidth === "1px" && style.borderInlineEndWidth === "1px" && style.borderRadius === "14px";
        }), true, "The run summary has a closed rounded border");
        await page.locator("#failure-history").waitFor({ state: "visible" });
        assert.equal(await page.locator("#failure-history-title").innerText(), language === "zh" ? "近 24 小时失败（2）" : "Failures over 24 hours (2)");
        await page.reload();
        await page.waitForFunction(() => document.documentElement.hasAttribute("data-sidebar-collapsed") &&
          document.querySelector('#sidebar-navigation a[data-route="requests"]').getAttribute("aria-current") === "page");
        assert.equal(await sidebarToggle.getAttribute("aria-expanded"), "false");
        assert.equal(await requestLink.getAttribute("aria-current"), "page");
        await sidebarToggle.click();
        assert.equal(await sidebarToggle.getAttribute("aria-expanded"), "true");
        await requestLink.hover();
        await sidebarTooltip.waitFor({ state: "hidden" });
        assert.equal(await requestLink.getAttribute("aria-current"), "page");
        assert.equal(errors.length, 0, errors.join("\n"));
        assert.equal(connectionLoads.length >= 1, true, "App views load the separate versioned connection editor");
        const receipt = { engine, language, theme, palette, width, passed: true, elapsed_ms: Math.round(performance.now() - startedAt) };
        results.push(receipt);
        console.log(JSON.stringify({ browser_case: receipt }));
        } catch (error) {
          console.error(JSON.stringify({ browser_case: { engine, language, theme, palette, width, phase, passed: false, elapsed_ms: Math.round(performance.now() - startedAt) } }));
          throw error;
        } finally {
          clearTimeout(watchdog);
          await page.close();
        }
      }
    } finally { await browser.close(); }
  }
  console.log(JSON.stringify({ cases: results, model_lookups: models, usage_reads: summaries, real_provider_calls: 0 }));
} finally { fixtureEvents.close();handler.cleanup();server.closeAllConnections(); await new Promise(resolve => server.close(resolve));await fs.rm(home, { recursive: true, force: true }); }
