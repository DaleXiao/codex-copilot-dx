import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { dashboardLanguage } from "../test-support/dashboard-language.mjs";

const html = readFileSync(new URL("../src/dashboard/index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("../src/dashboard/ui.js", import.meta.url), "utf8");
const viewScripts = ["view-boundary", "status", "usage"].map(name => readFileSync(new URL(`../src/dashboard/${name}.js`, import.meta.url), "utf8")).join("\n");
const renderScript = viewScripts + "\n" + script.split('\nelement("refresh").addEventListener(')[0]
  + script.slice(script.indexOf("function emptyTable("), script.indexOf("async function loadModels("));

test("Antigravity overview uses common icons and reports local service separately from observed requests",()=>{
  const nodes=new Map(),calls=[];
  const createNode=()=>({textContent:"",children:[],attributes:{},setAttribute(key,value){this.attributes[key]=value},replaceChildren(...children){this.children=children},append(...children){this.children.push(...children)}});
  const document={getElementById(id){if(!nodes.has(id))nodes.set(id,createNode());return nodes.get(id)},createElement:createNode};
  const icons={kind:state=>state,set(target,key,kind){calls.push([key,kind]);target.textContent=dashboardLanguage.format(key)}};
  const renderProviders=runInNewContext(`${renderScript}\nrenderProviders;`,{document,ccdxLanguage:dashboardLanguage,ccdxIcons:icons});
  renderProviders({providers:[],gemini:{configured:true,enabled:true,route_observed:true,activity:{active:0}}});
  const cells=nodes.get("provider-clients").children[0].children;
  assert.deepEqual(calls,[["configured","configured"],["running","ok"]]);assert.equal(cells[3].textContent,"Running");assert.equal(cells[1].textContent,"Google + GitHub Copilot");
  calls.length=0;renderProviders({providers:[],gemini:{configured:true,enabled:false,route_observed:false}});
  assert.deepEqual(calls,[["access_paused","paused"],["running","ok"]]);
});

test("provider status explains a local proxy failure with technical codes in its details", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], attributes: {}, setAttribute(key, value) { this.attributes[key] = value; },
    replaceChildren(...children) { this.children = children; }, append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const renderProviders = runInNewContext(`${renderScript}\nrenderProviders;`, { document, ccdxLanguage: dashboardLanguage });
  renderProviders({ providers: [{ id: "m365", name: "Microsoft 365", state: "unavailable", reason: "m365_proxy_settings_unsupported",
    network_diagnostic: { source: "system", stage: "proxy_config", cause_code: "proxy_bypass_invalid" } }] });
  const cell = nodes.get("provider-auth").children[0].children[3];
  assert.match(cell.textContent, /Unavailable.*Invalid proxy exception rule/);
  assert.match(cell.attributes.title, /System settings.*Interpret proxy rules.*proxy_bypass_invalid.*m365_proxy_settings_unsupported/);
  assert.doesNotMatch(cell.textContent, /sign-in|permissions/);
});

test("Overview formats the current-run token ratio without turning unknown values into zero", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], querySelectorAll() { return []; }, replaceChildren(...children) { this.children = children; }, append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: dashboardLanguage });
  for (const [rate, partial, expected] of [[2 / 3, false, "66.7%"], [0, false, "0.0%"], [0.25, true, "~25.0%"], [null, true, "—"], [undefined, false, "—"], [1.01, false, "—"], [-0.1, false, "—"]]) {
    render({ runtime_usage: { records: 2, input_tokens: 300, cached_input_tokens: 200, output_tokens: 10, cache_hit_rate: rate, cache_hit_rate_partial: partial } });
    assert.equal(nodes.get("runtime-cache-hit").textContent, expected);
  }
});

test("request-context rows are lazy, bounded, text-only and distinguish missing values from zero", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], open: false, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, callback) { this[type] = callback; },
    replaceChildren(...children) { this.children = children; }, append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode()); return nodes.get(id); }, createElement: createNode };
  const renderContext = runInNewContext(`${renderScript}\nrenderContext;`, { document, ccdxLanguage: dashboardLanguage });
  renderContext({ recent_requests: [
    { model: "gpt-6.1-sol", outcome: "completed", application: "codex_app", provider: "github", timings_ms: { finished: 120030 }, context: { payload_bytes: 1048576, images: 0, input_tokens: 150, context_window_tokens: 1000, client_tool_errors_received: 2, source_queue_ms: 20, body_queue: { wait_ms: 942, outcome: "admitted", reason: "exclusive_waiter", requested_bytes: 1048576, active_bytes: 4194304, limit_bytes: 33554432 } } },
    { model: "<script>not-html</script>", outcome: "failed", context: { payload_bytes: null, images: null, input_tokens: null, context_window_tokens: 1000 } },
  ], by_route: { responses_compact: { terminal_outcomes: { totals: { completed: 2, incomplete: 0, failed: 1 } } } } });
  assert.equal(nodes.get("context-body").children.length, 0);
  document.getElementById("request-context").open = true;
  renderContext();
  const children = nodes.get("context-body").children;
  const rows = children.filter((_, index) => index % 2 === 0);
  const detailRows = children.filter((_, index) => index % 2 !== 0);
  const trigger = rows[1].children[4].children[0];
  assert.equal(detailRows[1].hidden, true);
  assert.equal(detailRows[1].children[0].colSpan, 5);
  assert.equal(trigger.attributes["aria-controls"], detailRows[1].id);
  trigger.click();
  assert.equal(detailRows[1].hidden, false);
  assert.equal(trigger.attributes["aria-expanded"], "true");
  assert.equal(rows[0].children[1].textContent, "<script>not-html</script>");
  const fields = row => row.children[0].children[0].children.flatMap(pair => pair.children);
  const detail = (row, key) => { const nodes = fields(row);for (let index = 0; index < nodes.length; index += 2) if (nodes[index].textContent === dashboardLanguage.format(key)) return nodes[index + 1].textContent; };
  assert.equal(detail(detailRows[0], "images"), "—", "Unknown image count remains unknown in technical details");
  assert.equal(detail(detailRows[0], "input_window"), "—", "Unknown input occupancy remains unknown");
  assert.equal(detail(detailRows[1], "images"), "0");
  assert.equal(rows[1].children[1].children[0].textContent, "Codex App");
  assert.equal(rows[1].children[2].textContent, "120.03 s");
  assert.equal(detail(detailRows[1], "source"), "GitHub Copilot");
  assert.equal(detail(detailRows[1], "input_tokens"), "150");
  assert.equal(detail(detailRows[1], "input_window"), "15.0%");
  assert.equal(rows[0].children[3].textContent, "Failed");
  assert.equal(rows[1].children[3].textContent, "Completed");
  assert.equal(rows[0].children[0].textContent, "—", "Missing timestamp is not guessed");
  assert.equal(detail(detailRows[1], "wire_mib"), "1.00 MiB", "Payload bytes remain available");
  assert.equal(detail(detailRows[0], "body_queue_wait"), undefined);
  assert.match(detail(detailRows[1], "body_queue_wait"), /942 ms \(Admitted\).*At entry: An earlier request needed exclusive access/);
  assert.equal(detail(detailRows[1], "source_queue_wait"), "20 ms");
  assert.equal(detail(detailRows[1], "client_tool_errors_received"), "2", "Explicit tool errors remain separate from model completion");
  assert.match(nodes.get("context-note").textContent, /2 completed, 0 incomplete, 1 failed/);
  renderContext({ recent_requests: [{ outcome: "failed", http_status: 409 }] });
  const [httpFailure, httpFailureDetails] = nodes.get("context-body").children;
  assert.equal(httpFailure.children[3].textContent, "Request failed");
  assert.equal(httpFailureDetails.hidden, true);
  assert.equal(detail(httpFailureDetails, "http_status"), "409");
  for (const [result, label] of [["admitted", "Admitted"], ["timed_out", "Queue timed out"], ["aborted", "Wait cancelled"]]) {
    renderContext({ recent_requests: [{ outcome: result === "admitted" ? "completed" : "failed", context: { body_queue: {
      wait_ms: 108247, outcome: result, reason: "body_budget", length_known: false, requested_bytes: 33554432, active_bytes: 211918, limit_bytes: 33554432,
    } } }] });
    assert.match(detail(nodes.get("context-body").children[1], "body_queue_wait"), new RegExp(`${label}.*At entry: Unknown body length required a full reservation`));
  }
  renderContext({ recent_requests: Array.from({ length: 25 }, () => ({ context: {} })) });
  assert.equal(nodes.get("context-body").children.length, 40);
  document.getElementById("request-context").closest = () => ({ hidden: true });
  renderContext({ recent_requests: [{ model: "updated-while-hidden", context: {} }] });
  assert.equal(nodes.get("context-body").children.length, 40, "Hidden modules defer rebuilding rows");
  document.getElementById("request-context").closest = () => null;
  renderContext();
  assert.equal(nodes.get("context-body").children.length, 2);
  assert.equal(nodes.get("context-body").children[0].children[1].textContent, "updated-while-hidden");
});

test("Overview groups apps by their selected source without hiding sources or guessing an ambiguous choice", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], attributes: {}, setAttribute(key, value) { this.attributes[key] = value; },
    replaceChildren(...children) { this.children = children; }, append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const renderProviders = runInNewContext(`${renderScript}\nrenderProviders;`, { document, ccdxLanguage: dashboardLanguage });
  const providers = [
    { id: "github", name: "GitHub Copilot", clients: [{ id: "codex", name: "Codex App", selected: false, state: "configured" }] },
    { id: "m365", name: "Microsoft 365", clients: [{ id: "codex", name: "Codex App", selected: true, state: "unavailable" },
      { id: "claude_app", name: "Claude App", selected: true, state: "preserved", gateway: "unavailable" }] },
    { id: "third", name: "Third source", state: "disabled", clients: [] },
  ];
  renderProviders({ providers });
  assert.equal(nodes.get("provider-clients").children.length, 2);
  const row = nodes.get("provider-clients").children[0];
  assert.equal(row.children[0].textContent, "Codex App");
  assert.equal(row.children[1].textContent, "Microsoft 365");
  assert.equal(row.children[2].textContent, "Unavailable", "Do not fall back to a configured but unselected source");
  assert.equal(nodes.get("claude-clients").children.length, 1);
  assert.equal(nodes.get("claude-clients").children[0].children[1].textContent, "Custom settings kept");
  assert.equal(nodes.get("provider-auth").children.length, 3);
  assert.equal(nodes.get("source-detail").children.length, 3);
  providers[1].clients[0].selected = false;
  renderProviders({ providers });
  assert.equal(nodes.get("provider-clients").children[0].children[1].textContent, "—", "No source is invented when none is selected");
  for (const provider of providers) for (const client of provider.clients) if (client.id === "codex") client.state = "paused";
  renderProviders({ providers });
  assert.equal(nodes.get("provider-clients").children[0].children[1].textContent, "—");
  assert.equal(nodes.get("provider-clients").children[0].children[2].textContent, "Access paused");
});

test("dashboard usage renders percentages, zero hits and unknown rates alongside separate cache-write counts", () => {
  const usageValues = runInNewContext(`${viewScripts}\nglobalThis.ccdxDashboardUsage.create({ number }).usageValues;`, {
    number: (value) => value ?? "—",
  });
  const row = { model: "test", requests: 1, input_tokens: 100, cache_read_tokens: 80,
    output_tokens: 3, total_tokens: 103, cache_hit_rate: 0.8 };
  assert.deepEqual(Array.from(usageValues(row)), ["test", 1, 100, 80, "—", 3, 103, "80.0%"]);
  for (const [rate, expected] of [[0, "0.0%"], [1, "100.0%"], [null, "—"], [undefined, "—"], [1.2, "—"]]) {
    assert.equal(usageValues({ ...row, cache_hit_rate: rate }).at(-1), expected);
  }
  assert.equal(usageValues({ ...row, cache_hit_rate_partial: true }).at(-1), "~80.0%");
  assert.equal(usageValues({ ...row, cache_hit_rate: null, cache_hit_rate_partial: true }).at(-1), "—");
  assert.match(html, /<th data-width="compact" scope="col" data-i18n="cache_hit">REUSE RATE<\/th>/);
  assert.match(html, /id="usage-body"><tr><td colspan="8" data-i18n="loading">Loading/);
});

test("dashboard shows active per-request caps separately from history occupancy", () => {
  assert.match(html, /Per-request limits<\/span><span id="body-limits">/);
  assert.match(html, /<strong id="history">—<\/strong><progress id="history-meter"/);
  const nodes = new Map();
  const createNode = () => ({
    textContent: "",
    value: 0,
    children: [],
    querySelectorAll() { return []; },
    replaceChildren(...children) { this.children = children; },
    append(child) { this.children.push(child); },
  });
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, createNode());
      return nodes.get(id);
    },
    createElement: createNode,
  };
  const data = {
    version: "test",
    requests: { total: 4, status_4xx: 1, status_5xx: 0, active: 1 },
    http_errors: { by_category: { inference: 1, protocol: 0 } },
    limits: { max_body_bytes: 64 * 1048576, max_decoded_body_bytes: 256 * 1048576, max_upstream_body_bytes: 30 * 1048576 },
    response_history: { bytes: 32 * 1048576, maxBytes: 128 * 1048576, entries: 2 },
  };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: dashboardLanguage });
  render(data);
  assert.equal(nodes.get("body-limits").textContent, "Raw limit: 64.0 MiB\nDecoded inbound: 256.0 MiB\nCopilot outbound: 30.0 MiB");
  assert.equal(nodes.get("gemini-request-limits").textContent, "Decoded inbound 256.0 MiB · Copilot outbound 30.0 MiB");
  assert.equal(nodes.get("history").textContent, "32.0 MiB / 128.0 MiB");
  assert.equal(nodes.get("history-meter").value, 25);
  assert.equal(nodes.get("requests-4xx").textContent, "1");
  assert.equal(nodes.get("requests-active").textContent, "1");
  assert.equal(nodes.get("http-inference").textContent, "1");
  assert.equal(nodes.get("http-mobile-inference").textContent, "1");
  assert.equal(nodes.get("http-protocol").textContent, "0");

  data.limits.max_decoded_body_bytes = 128 * 1048576;
  data.limits.max_upstream_body_bytes = 48 * 1048576;
  render(data);
  assert.equal(nodes.get("body-limits").textContent, "Raw limit: 64.0 MiB\nDecoded inbound: 128.0 MiB\nCopilot outbound: 48.0 MiB");
  assert.equal(nodes.get("gemini-request-limits").textContent, "Decoded inbound 128.0 MiB · Copilot outbound 48.0 MiB");
  delete data.limits;
  render(data);
  assert.equal(nodes.get("body-limits").textContent, "Raw limit: —\nDecoded inbound: —\nCopilot outbound: —");
  assert.equal(nodes.get("gemini-request-limits").textContent, "Decoded inbound — · Copilot outbound —");
});

test("dashboard timing shows its own sample counts and estimation boundary", () => {
  const nodes = new Map();
  const node = () => ({ textContent: "", children: [], open: false, querySelectorAll() { return []; }, replaceChildren() {}, append() {} });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); }, createElement: node };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: dashboardLanguage });
  render({ stream_performance: { by_route: { responses: { ttft_ms: { avg: 125, samples: 2 }, output_tokens_per_second: { avg: 178.6, samples: 1, unit: "token/s" } } } } });
  assert.equal(nodes.get("ttft").textContent, "125.0 ms / 2 samples");
  assert.equal(nodes.get("tpot").textContent, "178.6 token/s / 1 samples");
  render({});
  assert.match(nodes.get("ttft").textContent, /^—/);
  assert.match(nodes.get("tpot").textContent, /^—/);
  render({ stream_performance: { by_route: { responses: { tpot_us: { avg: 5600, samples: 1 } } } } });
  assert.match(nodes.get("tpot").textContent, /^—/); // Never invert a legacy average.
  assert.match(html, /Codex Responses timing since startup\. Speed is estimated\./);
});

test("native prediction dashboard distinguishes bridge readiness from candidate visibility", () => {
  const nodes = new Map();
  const node = () => ({ textContent: "", children: [], querySelectorAll() { return []; }, replaceChildren() {}, append() {} });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); }, createElement: node };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: dashboardLanguage });
  const prediction = { configured: true, bridge: "running", client_route: "observed", candidate: "displayed" };
  render({ client_integrations: { prediction } });
  assert.equal(nodes.get("prediction-preference").textContent, "Configured");
  assert.equal(nodes.get("prediction-bridge").textContent, "Running");
  assert.equal(nodes.get("prediction-route").textContent, "Settings request received");
  assert.equal(nodes.get("prediction-candidate").textContent, "Unknown");
  prediction.bridge = "recovering";render({ client_integrations: { prediction } });
  assert.equal(nodes.get("prediction-bridge").textContent, "Recovering");
  prediction.bridge = "unavailable";prediction.reason = "<script>unsafe</script>";
  render({ client_integrations: { prediction } });
  assert.equal(nodes.get("prediction-note").textContent, prediction.reason);
  render({});assert.equal(nodes.get("prediction-preference").textContent, "Unknown");
});

test('known access refusals remain notices even when their separate notice entry has been evicted',()=>{
 const nodes=new Map(),createNode=()=>({textContent:'',children:[],querySelectorAll(){return[];},setAttribute(){},addEventListener(){},replaceChildren(...items){this.children=items;},append(...items){this.children.push(...items);}});
 const document={getElementById(id){if(!nodes.has(id))nodes.set(id,createNode());return nodes.get(id);},createElement:createNode};
 const render=runInNewContext(`${renderScript}\nrender;`,{document,ccdxLanguage:dashboardLanguage});
 render({stream_performance:{recent_requests:[{request_id:'blocked',at:'2026-10-26T01:00:00Z',model:'configured-but-disabled',failed:true,outcome:'unknown',origin:'client_validation',http_status:400,rejection_reason:'ccdx_model_not_selected'}]},http_errors:{actionable_recent:[],capability_recent:[]}});
 assert.match(nodes.get('failures').children[0].children[0].textContent,/No recent issues recorded/);
});

test("privacy failure details and copied diagnostics expose local privacy telemetry and backend", async () => {
  const nodes = new Map();
  let copied = "";
  const createNode = () => ({ textContent: "", children: [], dataset: {}, attributes: {}, open: true,
    querySelectorAll() { return []; }, setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
    replaceChildren(...items) { this.children = items; }, append(...items) { this.children.push(...items); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const navigator = { clipboard: { async writeText(value) { copied = value; } } };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, navigator, ccdxLanguage: dashboardLanguage });
  const request = {
    request_id: "278e6ad4-1c5c-47af-8110-78d35994d604", at: "2026-12-08T01:37:54.501Z", model: "gemini-4-carbon",
    application: "gemini_app", provider: "github", outcome: "failed", origin: "privacy", phase: "privacy", http_status: 503, upstream_attempts: 0,
    timings_ms: { body: 1.1, terminal: 45027.3, finished: 45032.4 },
    context: {
      privacy_state: "failed", privacy_ms: 45027, privacy_wait_budget_ms: 45000,
      privacy_queue_ms: 12, privacy_engine_ms: 45015, privacy_pending_bytes: 214800,
      privacy_new_bytes: 196400, privacy_pending_windows: 128,
    },
  };
  render({
    local_privacy: { backend: "CPU", device: "CPU" },
    stream_performance: { recent_requests: [request] },
    http_errors: {
      actionable_recent: [{
        at: request.at, request_id: request.request_id, model: request.model, event_type: "http.error",
        code: "ccdx_privacy_check_timeout", origin: "privacy", http_status: 503, route: "antigravity",
        message: "Local privacy processing failed. Review its error code and request timeline.", local_message: true,
      }],
    },
  });
  const [summaryRow, detailRow] = nodes.get("failures").children;
  assert.equal(summaryRow.children[3].children[0].textContent, "Local masking timed out");
  const dl = detailRow.children[0].children[0];
  const privacyField = dl.children.find(pair => pair.children[0].textContent === "Local privacy");
  assert.ok(privacyField);
  assert.equal(
    privacyField.children[1].textContent,
    "state=failed / elapsed_ms=45027 / budget_ms=45000 / queue_ms=12 / engine_ms=45015 / pending_bytes=214800 / new_bytes=196400 / pending_windows=128 / current_backend=CPU",
  );
  const copyButton = detailRow.children[0].children.at(-1);
  await copyButton.click();
  assert.match(copied, /^privacy: state=failed \/ elapsed_ms=45027 \/ budget_ms=45000 \/ queue_ms=12 \/ engine_ms=45015 \/ pending_bytes=214800 \/ new_bytes=196400 \/ pending_windows=128 \/ current_backend=CPU$/m);
  const contextDetailRow = nodes.get("context-body").children[1];
  const contextPrivacy = contextDetailRow.children[0].children[0].children.find(pair => pair.children[0].textContent === "Local privacy");
  assert.ok(contextPrivacy);
  assert.match(contextPrivacy.children[1].textContent, /pending_windows=128 \/ current_backend=CPU/);
});

test("non-timeout privacy failures and response-phase privacy errors localize cleanly and format backend/device", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], dataset: {}, attributes: {}, open: true,
    querySelectorAll() { return []; }, setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
    replaceChildren(...items) { this.children = items; }, append(...items) { this.children.push(...items); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const zhContext = { document: { documentElement: {}, addEventListener() {} }, localStorage: { getItem: () => "zh" } };
  runInNewContext(readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8"), zhContext);
  const zhLanguage = {
    format: zhContext.ccdxLanguage.format,
    set(target, key, values, attribute = "textContent") {
      const value = zhContext.ccdxLanguage.format(key, values);
      if (attribute === "textContent") target.textContent = value;
      else target.setAttribute(attribute, value);
    },
  };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: zhLanguage });
  const request = {
    request_id: "resp-priv-1", at: "2026-12-08T01:40:00.000Z", model: "gemini-4-carbon",
    application: "gemini_app", provider: "github", outcome: "failed", origin: "privacy", phase: "privacy", http_status: 503, upstream_attempts: 1,
    context: { privacy_count: 2, privacy_ms: 18, privacy_error: "ccdx_privacy_response_invalid" },
  };
  render({
    local_privacy: { backend: "DirectML", device: "GPU" },
    stream_performance: { recent_requests: [request] },
    http_errors: {
      actionable_recent: [{
        at: request.at, request_id: request.request_id, model: request.model, event_type: "http.error",
        code: "ccdx_privacy_response_invalid", origin: "privacy", http_status: 503, route: "antigravity",
        message: "Local privacy processing failed.", local_message: true,
      }],
    },
  });
  const [summaryRow, detailRow] = nodes.get("failures").children;
  assert.equal(summaryRow.children[3].children[0].textContent, "本地脱敏处理失败");
  const privacyField = detailRow.children[0].children[0].children.find(pair => pair.children[0].textContent === "本地脱敏诊断");
  assert.ok(privacyField);
  assert.equal(privacyField.children[1].textContent, "elapsed_ms=18 / count=2 / error=ccdx_privacy_response_invalid / current_backend=DirectML (GPU)");
  const contextPrivacy = nodes.get("context-body").children[1].children[0].children[0].children.find(pair => pair.children[0].textContent === "本地脱敏诊断");
  assert.ok(contextPrivacy);
  assert.match(contextPrivacy.children[1].textContent, /error=ccdx_privacy_response_invalid \/ current_backend=DirectML \(GPU\)/);
});

test("recent request diagnostics report balanced partial and rules_only states with text counts", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], attributes: {}, hidden: false,
    querySelectorAll() { return []; },
    setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener(type, fn) { this[type] = fn; },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const render = runInNewContext(`${renderScript}\nrender;`, { document, ccdxLanguage: dashboardLanguage });
  render({
    local_privacy: { backend: "CPU", device: "CPU" },
    stream_performance: {
      recent_requests: [
        {
          at: "2026-12-08T06:00:00.000Z", request_id: "req-partial", model: "gemini-4-carbon",
          application: "gemini_app", provider: "github", outcome: "completed", http_status: 200,
          timings_ms: { finished: 15010 },
          context: { privacy_state: "partial", privacy_ms: 15002, privacy_wait_budget_ms: 15000, privacy_checked_texts: 18, privacy_fallback_texts: 6, privacy_count: 3 },
        },
        {
          at: "2026-12-08T06:01:00.000Z", request_id: "req-rules", model: "gemini-4-carbon",
          application: "gemini_app", provider: "github", outcome: "completed", http_status: 200,
          timings_ms: { finished: 120 },
          context: { privacy_state: "rules_only", privacy_ms: 8, privacy_checked_texts: 0, privacy_fallback_texts: 10, privacy_count: 1, privacy_error: "ccdx_privacy_engine_unavailable" },
        },
      ],
    },
  });
  const rows = nodes.get("context-body").children;
  const details = rows.filter((_, index) => index % 2 === 1).map(row => row.children[0].children[0].children.find(pair => pair.children[0].textContent === "Local privacy").children[1].textContent);
  assert.ok(details.includes("state=partial / elapsed_ms=15002 / budget_ms=15000 / checked_texts=18 / fallback_texts=6 / count=3 / current_backend=CPU"));
  assert.ok(details.includes("state=rules_only / elapsed_ms=8 / checked_texts=0 / fallback_texts=10 / count=1 / error=ccdx_privacy_engine_unavailable / current_backend=CPU"));
});

test("privacy settings UI handles mode switching, strict-to-balanced confirmation, behind cooldown, and circuit breaker status", async () => {
  const privacyScript = readFileSync(new URL("../src/dashboard/privacy.js", import.meta.url), "utf8");
  const nodes = new Map();
  const makeNode = () => ({
    textContent: "", value: "", checked: false, disabled: false, hidden: false, attributes: {},
    listeners: {},
    closest() { return null; },
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return this.attributes[k] ?? null; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
    trigger(type) { for (const fn of this.listeners[type] || []) fn(); },
    focus() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
  });
  for (const id of [
    "privacy-settings", "privacy-enabled", "privacy-personal", "privacy-options", "privacy-preview-box",
    "privacy-mode-balanced", "privacy-mode-strict", "privacy-mode-hint", "privacy-mode-confirm",
    "privacy-mode-confirm-cancel", "privacy-mode-confirm-apply", "privacy-cancel", "privacy-retry",
    "privacy-remove", "privacy-status", "privacy-device", "privacy-error", "privacy-dialog",
    "privacy-dialog-mode-balanced", "privacy-dialog-mode-strict", "privacy-dialog-mode-hint",
    "privacy-dialog-cancel", "privacy-dialog-confirm", "privacy-preview", "privacy-text",
    "privacy-result", "privacy-preview-count", "refresh",
  ]) nodes.set(id, makeNode());

  const requests = [];
  let serverState = {
    enabled: true, personal: false, mode: "balanced", state: "ready", revision: "rev-1",
    backend: "CPU", device: "CPU", behind_remaining_ms: 48_000, retry_after_ms: 0,
    downloaded_bytes: 100, download_bytes: 100, pending_checks: 0,
  };
  const fetchImpl = async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    requests.push(body);
    if (body?.action === "mode") serverState = { ...serverState, mode: body.mode, revision: `rev-${requests.length}`, behind_remaining_ms: 0 };
    if (body?.action === "enable") serverState = { ...serverState, enabled: true, mode: body.mode || serverState.mode, state: "ready", retry_after_ms: 0, revision: `rev-${requests.length}` };
    return { ok: true, json: async () => serverState };
  };
  const timers = [];
  const context = {
    document: {
      visibilityState: "visible",
      getElementById: id => nodes.get(id) || null,
      addEventListener() {},
      dispatchEvent() {},
    },
    window: { addEventListener() {} },
    CustomEvent: class CustomEvent { constructor(type, detail) { this.type = type;this.detail = detail; } },
    AbortSignal,
    fetch: fetchImpl,
    ccdxLanguage: dashboardLanguage,
    setTimeout: fn => { timers.push(fn);return timers.length; },
    clearTimeout() {},
  };
  context.globalThis = context;
  runInNewContext(privacyScript, context);
  await new Promise(setImmediate);

  // Behind window renders adaptive 2s fallback pill + alert.
  assert.match(nodes.get("privacy-status").textContent, /2s rules fallback \(48s\)/);
  assert.match(nodes.get("privacy-error").textContent, /temporarily capped at 2s/);
  assert.equal(nodes.get("privacy-mode-balanced").checked, true);

  // Balanced -> Strict applies immediately without confirmation bar.
  nodes.get("privacy-mode-strict").checked = true;
  nodes.get("privacy-mode-strict").trigger("change");
  await new Promise(setImmediate);
  assert.deepEqual(requests.at(-1), { action: "mode", revision: "rev-1", mode: "strict" });
  assert.equal(nodes.get("privacy-mode-strict").checked, true);
  assert.equal(nodes.get("privacy-mode-confirm").hidden, true);

  // Strict -> Balanced reveals inline confirmation first; only applies after confirm click.
  const countBefore = requests.length;
  nodes.get("privacy-mode-balanced").checked = true;
  nodes.get("privacy-mode-balanced").trigger("change");
  assert.equal(requests.length, countBefore);
  assert.equal(nodes.get("privacy-mode-confirm").hidden, false);
  assert.equal(nodes.get("privacy-mode-strict").checked, true);
  assert.equal(nodes.get("privacy-mode-balanced").checked, false);
  nodes.get("privacy-mode-confirm-apply").click();
  await new Promise(setImmediate);
  assert.deepEqual(requests.at(-1), { action: "mode", revision: "rev-2", mode: "balanced" });
  assert.equal(nodes.get("privacy-mode-confirm").hidden, true);
  assert.equal(nodes.get("privacy-mode-balanced").checked, true);

  // Circuit breaker cooldown keeps mode options visible + shows cooldown pill + Retry button.
  context.ccdxPrivacy.sync({ ...serverState, state: "error", retry_after_ms: 29_500, error: "ccdx_privacy_engine_unavailable" });
  assert.equal(nodes.get("privacy-options").hidden, false);
  assert.equal(nodes.get("privacy-preview-box").hidden, true);
  assert.equal(nodes.get("privacy-retry").hidden, false);
  assert.match(nodes.get("privacy-status").textContent, /Cooling down \(30s\)/);
  assert.match(nodes.get("privacy-error").textContent, /Rules still protect keys and passwords/);

  // Enable dialog lets user pick strict before confirming.
  const enableRevision = serverState.revision;
  context.ccdxPrivacy.sync({ ...serverState, enabled: false, state: "not_downloaded", mode: "balanced", retry_after_ms: 0, error: null });
  nodes.get("privacy-enabled").checked = true;
  nodes.get("privacy-enabled").trigger("change");
  assert.equal(nodes.get("privacy-dialog").open, true);
  nodes.get("privacy-dialog-mode-strict").checked = true;
  nodes.get("privacy-dialog-mode-strict").trigger("change");
  nodes.get("privacy-dialog-confirm").click();
  await new Promise(setImmediate);
  assert.deepEqual(requests.at(-1), { action: "enable", revision: enableRevision, mode: "strict" });
});

test("privacy settings UI renders cache size, clears cache, handles busy error, and keeps loading state on reload", async () => {
  const privacyScript = readFileSync(new URL("../src/dashboard/privacy.js", import.meta.url), "utf8");
  const nodes = new Map();
  const makeNode = () => ({
    textContent: "", value: "", checked: false, disabled: false, hidden: false, attributes: {},
    listeners: {},
    closest() { return null; },
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return this.attributes[k] ?? null; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
    trigger(type) { for (const fn of this.listeners[type] || []) fn(); },
    focus() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
  });
  for (const id of [
    "privacy-settings", "privacy-enabled", "privacy-personal", "privacy-options", "privacy-preview-box",
    "privacy-mode-balanced", "privacy-mode-strict", "privacy-mode-hint", "privacy-mode-confirm",
    "privacy-mode-confirm-cancel", "privacy-mode-confirm-apply", "privacy-cancel", "privacy-retry",
    "privacy-clear-cache", "privacy-cache-size", "privacy-legacy-cache-note", "privacy-remove", "privacy-status", "privacy-device",
    "privacy-error", "privacy-dialog", "privacy-dialog-mode-balanced", "privacy-dialog-mode-strict",
    "privacy-dialog-mode-hint", "privacy-dialog-cancel", "privacy-dialog-confirm", "privacy-preview",
    "privacy-text", "privacy-result", "privacy-preview-count", "refresh",
  ]) nodes.set(id, makeNode());

  const requests = [];
  let failCode = null;
  let serverState = {
    enabled: false, personal: false, mode: "strict", state: "not_downloaded", revision: "rev-0",
    backend: null, device: null, behind_remaining_ms: 0, retry_after_ms: 0,
    downloaded_bytes: 0, download_bytes: 100, pending_checks: 0, action_pending: false,
    cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0 },
  };
  const fetchImpl = async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    requests.push(body);
    if (body?.action === "clear_cache" || body?.action === "remove") {
      if (failCode) return { ok: false, json: async () => ({ code: failCode }) };
      if (body.action === "clear_cache") {
        serverState = {
          ...serverState,
          state: "installed",
          action_pending: true,
          cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0 },
        };
      }
    }
    return { ok: true, json: async () => serverState };
  };
  const context = {
    document: {
      visibilityState: "visible",
      getElementById: id => nodes.get(id) || null,
      addEventListener() {},
      dispatchEvent() {},
    },
    window: { addEventListener() {} },
    CustomEvent: class CustomEvent { constructor(type, detail) { this.type = type;this.detail = detail; } },
    AbortSignal,
    fetch: fetchImpl,
    ccdxLanguage: dashboardLanguage,
    setTimeout: () => 1,
    clearTimeout() {},
  };
  context.globalThis = context;
  runInNewContext(privacyScript, context);
  await new Promise(setImmediate);

  // Hidden when not downloaded and cache is empty.
  assert.equal(nodes.get("privacy-cache-size").hidden, true);
  assert.equal(nodes.get("privacy-clear-cache").hidden, true);

  // Visible with formatted size and disk/memory tooltip when ready with cached bytes.
  serverState = {
    ...serverState,
    enabled: true,
    state: "ready",
    revision: "rev-1",
    cache: { total_bytes: 2 * 1048576 + 512 * 1024, disk_bytes: 2 * 1048576, memory_bytes: 512 * 1024 },
  };
  context.ccdxPrivacy.sync(serverState);
  assert.equal(nodes.get("privacy-cache-size").hidden, false);
  assert.equal(nodes.get("privacy-cache-size").textContent, "Cache: 2.5 MiB");
  assert.equal(nodes.get("privacy-cache-size").getAttribute("title"), "Disk: 2.0 MiB · Memory: 512.0 KiB");
  assert.equal(nodes.get("privacy-clear-cache").hidden, false);
  assert.equal(nodes.get("privacy-clear-cache").disabled, false);

  // Busy failure surfaces dedicated busy error and survives the subsequent reload, then clears on sync.
  failCode = "ccdx_privacy_busy";
  nodes.get("privacy-clear-cache").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodes.get("privacy-error").textContent, /try clearing the cache shortly/i);

  // Cross-process shared cache busy surfaces dedicated guidance for both clear_cache and remove in EN & ZH.
  failCode = "ccdx_privacy_shared_cache_busy";
  nodes.get("privacy-clear-cache").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodes.get("privacy-error").textContent, /Another CCDX instance is using the local privacy cache/i);
  nodes.get("privacy-remove").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodes.get("privacy-error").textContent, /Another CCDX instance is using the local privacy cache/i);
  const zhCtx = { document: { documentElement: {}, addEventListener() {} }, localStorage: { getItem: () => "zh" } };
  runInNewContext(readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8"), zhCtx);
  assert.match(zhCtx.ccdxLanguage.format("privacy_shared_cache_busy"), /其他 CCDX 实例正在使用共享脱敏缓存/);
  failCode = null;

  // Successful clear_cache sends action and shows Loading locally (not "Not ready") while background reload runs.
  nodes.get("privacy-clear-cache").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(requests.find(item => item?.action === "clear_cache"), { action: "clear_cache", revision: "rev-1" });
  assert.equal(nodes.get("privacy-cache-size").textContent, "Cache: 0 B");
  assert.equal(nodes.get("privacy-clear-cache").disabled, true);
  assert.equal(nodes.get("privacy-status").textContent, "Loading locally");
  assert.equal(nodes.get("privacy-error").textContent, "");
  assert.equal(nodes.get("privacy-legacy-cache-note").hidden, true);

  // Legacy shared cache preservation reason is rendered clearly in EN & ZH when legacy files exist.
  context.ccdxPrivacy.sync({
    ...serverState,
    state: "ready",
    action_pending: false,
    cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0, legacy_shared_bytes: 7168, legacy_install_present: true, legacy_shared_preserved_reason: "legacy_unmanaged" },
  });
  assert.equal(nodes.get("privacy-legacy-cache-note").hidden, false);
  assert.match(nodes.get("privacy-legacy-cache-note").textContent, /7\.0 KiB.*1\.6\.16/i);
  assert.match(zhCtx.ccdxLanguage.format("privacy_legacy_cache_preserved", { size: "7.0 KiB" }), /旧版共享缓存.*7\.0 KiB.*1\.6\.16/);

  // After remove, if legacy install remains untouched without legacy caches, still explain why legacy files remain.
  context.ccdxPrivacy.sync({
    ...serverState,
    enabled: false,
    state: "not_downloaded",
    action_pending: false,
    cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0, legacy_shared_bytes: 0, legacy_install_present: true, legacy_shared_preserved_reason: "legacy_unmanaged" },
  });
  assert.equal(nodes.get("privacy-legacy-cache-note").hidden, false);
  assert.match(nodes.get("privacy-legacy-cache-note").textContent, /Legacy local privacy files.*1\.6\.16/i);
  assert.match(zhCtx.ccdxLanguage.format("privacy_legacy_install_preserved"), /旧版脱敏遗留文件.*1\.6\.16/);
});

test("live activity updates preserve full-status panels and reset runtime metrics on instance change", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], hidden: false, open: true, value: "", attributes: {}, dataset: {},
    closest() { return null; }, querySelectorAll() { return []; },
    get lastElementChild() { return this.children.at(-1) || null; },
    setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); } });
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const api = runInNewContext(`${renderScript}\n({ render, renderActivity });`, {
    document, ccdxLanguage: dashboardLanguage, location: { origin: "http://127.0.0.1:10099" },
  });
  api.render({
    instance_id: "inst-1", version: "1.6.8", pid: 1234, uptime_ms: 5000,
    process: { rss_bytes: 100 * 1024 * 1024, heap_used_bytes: 40 * 1024 * 1024 },
    admission: { activeRequests: 1, queued: 0, maxQueued: 8 },
    runtime_usage: { records: 1, input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 },
    stream_performance: {
      recent_latency: [{ application: "codex_app", provider: "github", headers: { samples: 2, p50: 120, p95: 200 }, content: { samples: 2, p50: 300, p95: 450 } }],
      antigravity_incidents: [{ request_id: "ag-inc-1", at: "2026-12-09T07:00:00Z", model: "claude-sonnet", outcome: "failed", context: {} }],
      recent_requests: [], by_route: {},
    },
    http_errors: {
      recent: [], history: { total: 3, groups: [{ application: "codex_app", model: "gpt-5", phase: "upstream", count: 3, last: { at: "2026-12-09T07:00:00Z", request_id: "req-1" } }] },
    },
    response_failures: { recent: [] },
  });
  const memBefore = nodes.get("process-memory").textContent;
  const queueBefore = nodes.get("process-queues").textContent;
  assert.equal(nodes.get("request-latency-window").hidden, false);
  assert.equal(nodes.get("request-latency-body").children.length, 1);
  assert.equal(nodes.get("failure-history").hidden, false);
  assert.equal(nodes.get("failure-history-body").children.length, 1);
  assert.equal(nodes.get("context-body").children.length, 2);

  // Live SSE activity snapshot omits process, admission, recent_latency, antigravity_incidents, and http_errors.history.
  api.renderActivity({
    scope: "activity", instance_id: "inst-1", version: "1.6.8", pid: 1234, uptime_ms: 6000,
    runtime_usage: { records: 2, input_tokens: 20, cached_input_tokens: 0, output_tokens: 10 },
    stream_performance: { recent_requests: [], by_route: {} },
    http_errors: { recent: [] }, response_failures: { recent: [] },
  });
  assert.equal(nodes.get("process-memory").textContent, memBefore);
  assert.equal(nodes.get("process-queues").textContent, queueBefore);
  assert.equal(nodes.get("request-latency-window").hidden, false);
  assert.equal(nodes.get("request-latency-body").children.length, 1);
  assert.equal(nodes.get("failure-history").hidden, false);
  assert.equal(nodes.get("failure-history-body").children.length, 1);
  assert.equal(nodes.get("context-body").children.length, 2);

  // A new daemon instance_id resets cached antigravity incidents instead of leaking prior runs.
  api.renderActivity({
    scope: "activity", instance_id: "inst-2", version: "1.6.8", pid: 5678, uptime_ms: 100,
    runtime_usage: { records: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
    stream_performance: { recent_requests: [], by_route: {} },
    http_errors: { recent: [] }, response_failures: { recent: [] },
  });
  assert.equal(nodes.get("context-body").children.length, 1, "Empty placeholder row after instance change");
  assert.equal(nodes.get("process-memory").textContent, "—");
  assert.equal(nodes.get("process-queues").textContent, "—");
  assert.equal(nodes.get("request-latency-window").hidden, true);
  assert.equal(nodes.get("failure-history").hidden, false, "Persisted error history remains available");
});

test("connections format interpolates args in model aria-labels and console switch selector excludes unrelated switches", () => {
  const connectionsScript = readFileSync(new URL("../src/dashboard/connections.js", import.meta.url), "utf8");
  const consoleScript = readFileSync(new URL("../src/dashboard/console.js", import.meta.url), "utf8");
  assert.match(connectionsScript, /format\s*=\s*\(key,\s*args\)\s*=>\s*globalThis\.ccdxLanguage\.format\(key,\s*args\)/);
  assert.equal(dashboardLanguage.format("model_action_label", { name: "gpt-5", action: dashboardLanguage.format("cap_reasoning") }).includes("{name}"), false);
  assert.equal(dashboardLanguage.format("model_action_label", { name: "gpt-5", action: dashboardLanguage.format("cap_reasoning") }).includes("gpt-5"), true);

  // Verify console.js change() selector never matches unrelated or permanently disabled switches.
  const selectorMatch = consoleScript.match(/const controls = \[\.\.\.document\.querySelectorAll\('([^']+)'\)\]/);
  assert.ok(selectorMatch, "expected scoped selector in console.js");
  const selector = selectorMatch[1];
  assert.equal(/(^|,\s*)\[role=switch\](,|$)/.test(selector), false, "must not use bare [role=switch]");
  assert.ok(selector.includes('[role=switch][id^="setting-"]'));
  assert.ok(selector.includes("#codex-auto-launch"));
  assert.ok(selector.includes("#nightly-update"));
  for (const excluded of ["#preferences-auto", "#privacy-enabled", "#privacy-personal", "#gemini-enabled", "#bark-enabled", "#connection-auto-sync"]) {
    assert.equal(selector.includes(excluded), false, `selector must exclude ${excluded}`);
  }
  assert.ok(selector.includes("#upstream-body-limit"));
  assert.ok(selector.includes("#upstream-body-limit-save"));
  assert.ok(selector.includes("#upstream-body-limit-default"));
  assert.match(consoleScript, /applySettings\(data\);\s*\n\s*setControlsDisabled\(true\);/);
  const iconsScript = readFileSync(new URL("../src/dashboard/icons.js", import.meta.url), "utf8");
  assert.match(iconsScript, /\["codex_cli",\s*"codex"\]/);
});

test("dashboard exposes Antigravity request-limit link and wires Copilot outbound limit controls", async () => {
  assert.match(html, /id="gemini-request-limits"/);
  assert.match(html, /href="#system" id="gemini-open-limits" data-open-limits="1"/);
  assert.match(html, /id="upstream-body-limit" type="number" min="8" max="64" step="1"/);
  const featuresScript = readFileSync(new URL("../src/dashboard/features.js", import.meta.url), "utf8");
  const nodes = new Map();
  const makeNode = id => ({
    id, value: "", valueAsNumber: NaN, disabled: false, hidden: false, checked: false,
    dataset: {}, listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    checkValidity() { return Number.isSafeInteger(this.valueAsNumber) && this.valueAsNumber >= 8 && this.valueAsNumber <= 64; },
    contains() { return false; },
    closest() { return null; },
    querySelectorAll() { return []; },
    replaceChildren() {},
    append() {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
  });
  const el = id => { if (!nodes.has(id)) nodes.set(id, makeNode(id)); return nodes.get(id); };
  const calls = [];
  const context = {
    document: { activeElement: null, createElement: () => makeNode("dyn") },
    window: { confirm: () => true },
    ccdxLanguage: dashboardLanguage,
    setTimeout,
  };
  runInNewContext(featuresScript, context);
  const localized = new Map();
  const features = context.ccdxDashboardFeatures.create({
    element: el,
    localize(node, key) { localized.set(node.id, key); },
    async change(body) {
      calls.push(body);
      const mib = body.mib === null ? 30 : body.mib;
      return {
        decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
        inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
        upstream_body: { bytes: mib * 1048576, mib, source: body.mib === null ? "default" : "settings" },
      };
    },
  });

  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
  });
  assert.equal(el("upstream-body-limit").value, 30);
  assert.equal(el("upstream-body-limit").disabled, false);
  assert.equal(localized.get("decoded-limit-note"), "decoded_limit_next_start");
  assert.equal(localized.get("upstream-body-limit-note"), "upstream_body_limit_immediate");

  // Invalid bounds show client-side validation without issuing a write.
  el("upstream-body-limit").value = "65";
  el("upstream-body-limit").valueAsNumber = 65;
  el("upstream-body-limit").listeners.input[0]();
  el("upstream-body-limit-save").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls.length, 0);
  assert.equal(localized.get("upstream-body-limit-note"), "ccdx_upstream_limit_invalid");

  // Valid save and Use default send expected actions and update immediately.
  el("upstream-body-limit").value = "48";
  el("upstream-body-limit").valueAsNumber = 48;
  el("upstream-body-limit-save").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual({ ...calls[0] }, { action: "upstream_body_limit", mib: 48 });
  assert.equal(el("upstream-body-limit").value, 48);

  el("upstream-body-limit-default").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual({ ...calls[1] }, { action: "upstream_body_limit", mib: null });
  assert.equal(el("upstream-body-limit").value, 30);

  // Environment override locks controls.
  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 40 * 1048576, source: "environment" },
  });
  assert.equal(el("upstream-body-limit").value, 40);
  assert.equal(el("upstream-body-limit").disabled, true);
  assert.equal(el("upstream-body-limit-save").disabled, true);
  assert.equal(el("upstream-body-limit-default").disabled, true);
  assert.equal(localized.get("upstream-body-limit-note"), "controlled_by_environment");

  // Failed write preserves error note when render(..., { notes: false }) runs in console.js finally().
  localized.set("upstream-body-limit-note", "ccdx_upstream_limit_invalid");
  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
  }, { notes: false });
  assert.equal(localized.get("upstream-body-limit-note"), "ccdx_upstream_limit_invalid");
});

test("dashboard Codex request limits panel validates, saves, resets and locks compressed limit controls", async () => {
  const featuresScript = readFileSync(new URL("../src/dashboard/features.js", import.meta.url), "utf8");
  const codexSection = html.slice(html.indexOf('data-view="codex"'), html.indexOf('data-view="claude"'));
  assert.match(codexSection, /id="codex-request-limits"/);
  assert.match(codexSection, /id="codex-raw-body-limit"[^>]*min="64"[^>]*max="256"/);
  assert.match(codexSection, /id="codex-raw-body-limit-save"/);
  assert.match(codexSection, /id="codex-raw-body-limit-default"/);
  assert.match(codexSection, /id="codex-open-limits"[^>]*data-open-limits="1"/);

  const nodes = new Map();
  const makeNode = id => ({
    id,
    value: "",
    valueAsNumber: NaN,
    disabled: false,
    checked: false,
    hidden: false,
    dataset: {},
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    checkValidity() { return Number.isSafeInteger(this.valueAsNumber) && this.valueAsNumber >= 64 && this.valueAsNumber <= 256; },
    contains() { return false; },
    closest() { return null; },
    querySelectorAll() { return []; },
    replaceChildren() {},
    append() {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
  });
  const el = id => { if (!nodes.has(id)) nodes.set(id, makeNode(id)); return nodes.get(id); };
  const calls = [];
  const context = {
    document: { activeElement: null, createElement: () => makeNode("dyn") },
    window: { confirm: () => true },
    ccdxLanguage: dashboardLanguage,
    setTimeout,
  };
  runInNewContext(featuresScript, context);
  const localized = new Map();
  const features = context.ccdxDashboardFeatures.create({
    element: el,
    localize(node, key) { localized.set(node.id, key); },
    async change(body) {
      calls.push(body);
      const mib = body.mib === null ? 64 : body.mib;
      return {
        decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
        inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
        upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
        codex_raw_body: { bytes: mib * 1048576, mib, source: body.mib === null ? "default" : "settings" },
      };
    },
  });

  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
    codex_raw_body: { bytes: 64 * 1048576, mib: 64, source: "default" },
  });
  assert.equal(el("codex-raw-body-limit").value, 64);
  assert.equal(el("codex-raw-body-limit").disabled, false);
  assert.equal(localized.get("codex-raw-body-limit-note"), "codex_raw_body_limit_immediate");

  el("codex-raw-body-limit").value = "257";
  el("codex-raw-body-limit").valueAsNumber = 257;
  el("codex-raw-body-limit").listeners.input[0]();
  el("codex-raw-body-limit-save").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls.length, 0);
  assert.equal(localized.get("codex-raw-body-limit-note"), "ccdx_codex_raw_limit_invalid");

  el("codex-raw-body-limit").value = "128";
  el("codex-raw-body-limit").valueAsNumber = 128;
  el("codex-raw-body-limit-save").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual({ ...calls[0] }, { action: "codex_raw_body_limit", mib: 128 });
  assert.equal(el("codex-raw-body-limit").value, 128);

  el("codex-raw-body-limit-default").listeners.click[0]();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual({ ...calls[1] }, { action: "codex_raw_body_limit", mib: null });
  assert.equal(el("codex-raw-body-limit").value, 64);

  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
    codex_raw_body: { bytes: 96 * 1048576, source: "environment" },
  });
  assert.equal(el("codex-raw-body-limit").value, 96);
  assert.equal(el("codex-raw-body-limit").disabled, true);
  assert.equal(el("codex-raw-body-limit-save").disabled, true);
  assert.equal(el("codex-raw-body-limit-default").disabled, true);
  assert.equal(localized.get("codex-raw-body-limit-note"), "controlled_by_environment");

  localized.set("codex-raw-body-limit-note", "ccdx_codex_raw_limit_invalid");
  features.render({
    decoded_body: { bytes: 128 * 1048576, mib: 128, source: "default" },
    inflight_body: { bytes: 32 * 1048576, mib: 32, source: "default" },
    upstream_body: { bytes: 30 * 1048576, mib: 30, source: "default" },
    codex_raw_body: { bytes: 64 * 1048576, mib: 64, source: "default" },
  }, { notes: false });
  assert.equal(localized.get("codex-raw-body-limit-note"), "ccdx_codex_raw_limit_invalid");
});

test("language.set skips redundant DOM text and attribute writes while preserving live language switches", () => {
  const attrs = new Map();
  let textWrites = 0, attrWrites = 0, textValue = "";
  const node = {
    get textContent() { return textValue; },
    set textContent(next) { textWrites += 1; textValue = next; },
    hasAttribute(name) { return attrs.has(name); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, value) { attrWrites += 1; attrs.set(name, String(value)); },
  };
  const button = { textContent: "", title: "", setAttribute() {}, addEventListener() {} };
  const ctx = {
    document: {
      documentElement: { lang: "en" },
      readyState: "complete",
      querySelectorAll: () => [node],
      getElementById: () => button,
      addEventListener() {},
    },
    localStorage: { getItem: () => "en", setItem() {} },
  };
  ctx.globalThis = ctx;
  runInNewContext(readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8"), ctx);

  ctx.ccdxLanguage.set(node, "ready");
  assert.equal(node.textContent, "Ready");
  const afterFirst = { textWrites, attrWrites };

  ctx.ccdxLanguage.set(node, "ready");
  ctx.ccdxLanguage.set(node, "ready");
  assert.equal(textWrites, afterFirst.textWrites, "identical localized text must not rewrite textContent");
  assert.equal(attrWrites, afterFirst.attrWrites, "identical data-i18n marker must not rewrite attribute");

  ctx.ccdxLanguage.toggle();
  assert.notEqual(node.textContent, "Ready");
  assert.equal(textWrites, afterFirst.textWrites + 1, "language toggle still updates DOM text immediately");
});

test("status table renderers skip identical DOM rebuilds across repeated SSE ticks and update on real changes", () => {
  const nodes = new Map();
  const replaceCounts = new Map();
  const textWriteCounts = new Map();
  let requestsHidden = true;
  const createNode = (id = "") => {
    let textValue = "";
    let meterValue = 0;
    return {
      children: [],
      hidden: false,
      open: true,
      attributes: {},
      dataset: {},
      get textContent() { return textValue; },
      set textContent(next) {
        textWriteCounts.set(id, (textWriteCounts.get(id) || 0) + 1);
        textValue = next;
      },
      get value() { return meterValue; },
      set value(next) {
        textWriteCounts.set(`${id}:value`, (textWriteCounts.get(`${id}:value`) || 0) + 1);
        meterValue = next;
      },
      closest() { return id === "failure-history-title" ? { hidden: requestsHidden } : null; },
      querySelectorAll() { return []; },
      get lastElementChild() { return this.children.at(-1) || null; },
      getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener(type, fn) { this[type] = fn; },
      replaceChildren(...items) {
        replaceCounts.set(id, (replaceCounts.get(id) || 0) + 1);
        this.children = items;
      },
      append(...items) { this.children.push(...items); },
    };
  };
  const document = {
    documentElement: { lang: "en" },
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, createNode(id));
      return nodes.get(id);
    },
    createElement: () => createNode(),
  };
  const api = runInNewContext(`${renderScript}\n({ render, renderActivity });`, {
    document,
    ccdxLanguage: dashboardLanguage,
    location: { origin: "http://127.0.0.1:2026" },
  });
  const snapshot = () => ({
    instance_id: "inst-a",
    version: "1.6.17",
    pid: 9001,
    uptime_ms: 12000,
    response_history: { bytes: 10 * 1048576, maxBytes: 100 * 1048576, entries: 1 },
    stream_performance: {
      recent_latency: [{ application: "codex_app", provider: "github", headers: { samples: 3, p50: 100, p95: 180 }, content: { samples: 3, p50: 250, p95: 400 } }],
      by_route: { responses: { by_provider: { github: { active: 0, terminal_outcomes: { totals: { completed: 5, incomplete: 0, failed: 0, cancelled: 0, unknown: 0 } } } }, terminal_outcomes: { totals: { completed: 5, incomplete: 0, failed: 0, cancelled: 0 } } } },
      recent_requests: [],
    },
    http_errors: {
      recent: [],
      history: { total: 2, groups: [{ application: "codex_app", model: "gpt-5", phase: "upstream", count: 2, last: { at: "2026-12-13T01:00:00Z", request_id: "req-1" } }] },
    },
    response_failures: { recent: [] },
  });

  api.render(snapshot());
  assert.equal(nodes.get("failure-history-title").textContent, "Failures over 24 hours (2)", "The persisted history title is prepared even when Requests starts hidden");
  requestsHidden = false;
  assert.equal(replaceCounts.get("request-latency-body"), 1);
  assert.equal(replaceCounts.get("source-requests-body"), 1);
  assert.equal(replaceCounts.get("failure-history-body"), 1);
  const processWritesAfterFirst = textWriteCounts.get("process-state");
  const meterWritesAfterFirst = textWriteCounts.get("history-meter:value");

  // Unchanged full status poll + unchanged SSE tick skip redundant table rebuilds & scalar DOM writes.
  api.render(snapshot());
  api.renderActivity(snapshot());
  assert.equal(replaceCounts.get("request-latency-body"), 1);
  assert.equal(replaceCounts.get("source-requests-body"), 1);
  assert.equal(replaceCounts.get("failure-history-body"), 1);
  assert.equal(textWriteCounts.get("process-state"), processWritesAfterFirst);
  assert.equal(textWriteCounts.get("history-meter:value"), meterWritesAfterFirst);

  document.documentElement.lang = "zh-CN";
  api.render(snapshot());
  assert.equal(replaceCounts.get("failure-history-body"), 2, "failure history refreshes its formatted dates on a language change");

  // Real data change immediately re-renders the affected tables.
  const updated = snapshot();
  updated.stream_performance.by_route.responses.by_provider.github.terminal_outcomes.totals.completed = 6;
  updated.stream_performance.recent_latency[0].headers.samples = 4;
  updated.http_errors.history.total = 3;
  api.render(updated);
  assert.equal(replaceCounts.get("request-latency-body"), 2);
  assert.equal(replaceCounts.get("source-requests-body"), 2);
  assert.equal(replaceCounts.get("failure-history-body"), 3);
});

test("failure history renders low-cardinality last.reason in the phase cell while keeping legacy rows unchanged", () => {
  const nodes = new Map();
  const createNode = () => ({ textContent: "", children: [], hidden: false, open: true, value: "", attributes: {}, dataset: {},
    closest() { return null; }, querySelectorAll() { return []; },
    get lastElementChild() { return this.children.at(-1) || null; },
    setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children.push(...children); } });
  const document = { documentElement: { lang: "en" }, getElementById(id) { if (!nodes.has(id)) nodes.set(id, createNode());return nodes.get(id); }, createElement: createNode };
  const api = runInNewContext(`${renderScript}\n({ render });`, {
    document, ccdxLanguage: dashboardLanguage, location: { origin: "http://127.0.0.1:10099" },
  });
  api.render({
    instance_id: "inst-reason", version: "1.7.13", pid: 1234, uptime_ms: 5000,
    stream_performance: { recent_requests: [], by_route: {} },
    http_errors: {
      recent: [],
      history: {
        total: 3,
        groups: [
          { application: "codex_cli", model: "gpt-5", phase: "headers", count: 2, last: { at: "2026-12-23T01:00:00Z", request_id: "req-reason", reason: "transport_econnreset" } },
          { application: "claude_code", model: "claude-sonnet", phase: "upstream", count: 1, last: { at: "2026-12-23T01:01:00Z", request_id: "req-legacy" } },
        ],
      },
    },
    response_failures: { recent: [] },
  });
  const rows = nodes.get("failure-history-body").children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children.length, 6);
  assert.equal(rows[0].children[2].textContent, "Waiting for response headers · transport_econnreset");
  assert.equal(rows[1].children.length, 6);
  assert.equal(rows[1].children[2].textContent, "Upstream rejected");
});

test("dashboard privacy legacy cache button requires inline confirmation and sends confirm_legacy in EN and ZH", async () => {
  const privacyScript = readFileSync(new URL("../src/dashboard/privacy.js", import.meta.url), "utf8");
  const nodes = new Map();
  const makeNode = () => ({
    hidden: false, disabled: false, checked: false, value: "", textContent: "", focused: false,
    attributes: {}, listeners: new Map(),
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return this.attributes[k] ?? null; },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    click() { this.listeners.get("click")?.(); },
    focus() { this.focused = true; },
    closest() { return null; },
    showModal() {}, close() {},
  });
  for (const id of [
    "privacy-settings", "privacy-enabled", "privacy-personal", "privacy-options",
    "privacy-mode-balanced", "privacy-mode-strict", "privacy-mode-hint", "privacy-mode-confirm",
    "privacy-mode-confirm-cancel", "privacy-mode-confirm-apply", "privacy-preview-box",
    "privacy-cancel", "privacy-retry", "privacy-clear-cache", "privacy-remove",
    "privacy-cache-size", "privacy-legacy-cache-note", "privacy-legacy-cache-actions",
    "privacy-clear-legacy-cache", "privacy-legacy-cache-confirm", "privacy-legacy-cache-confirm-text",
    "privacy-legacy-cache-confirm-cancel", "privacy-legacy-cache-confirm-apply",
    "privacy-status", "privacy-device", "privacy-error", "privacy-dialog",
    "privacy-dialog-mode-balanced", "privacy-dialog-mode-strict", "privacy-dialog-mode-hint",
    "privacy-dialog-cancel", "privacy-dialog-confirm", "privacy-preview",
    "privacy-text", "privacy-result", "privacy-preview-count", "refresh",
  ]) nodes.set(id, makeNode());

  const requests = [];
  let failCode = null;
  let serverState = {
    enabled: false, personal: false, mode: "strict", state: "not_downloaded", revision: "rev-legacy-1",
    backend: null, device: null, behind_remaining_ms: 0, retry_after_ms: 0,
    downloaded_bytes: 0, download_bytes: 100, pending_checks: 0, action_pending: false,
    cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0, legacy_shared_bytes: 86 * 1048576, legacy_install_present: false, legacy_shared_preserved_reason: "legacy_unmanaged" },
  };
  const context = {
    document: { visibilityState: "visible", getElementById: id => nodes.get(id) || null, addEventListener() {}, dispatchEvent() {} },
    window: { addEventListener() {} },
    CustomEvent: class CustomEvent { constructor(type, detail) { this.type = type;this.detail = detail; } },
    AbortSignal,
    fetch: async (_url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body) requests.push(body);
      if (body?.action === "clear_legacy_cache") {
        if (failCode) return { ok: false, json: async () => ({ code: failCode }) };
        serverState = {
          ...serverState,
          revision: "rev-legacy-2",
          cache: { total_bytes: 0, disk_bytes: 0, memory_bytes: 0, legacy_shared_bytes: 0, legacy_install_present: false, legacy_shared_preserved_reason: null },
        };
      }
      return { ok: true, json: async () => serverState };
    },
    ccdxLanguage: dashboardLanguage,
    setTimeout: () => 1,
    clearTimeout() {},
  };
  context.globalThis = context;
  runInNewContext(privacyScript, context);
  await new Promise(setImmediate);

  // Visible even when privacy-v2 is not_downloaded, with confirmation panel initially hidden.
  assert.equal(nodes.get("privacy-legacy-cache-actions").hidden, false);
  assert.equal(nodes.get("privacy-clear-legacy-cache").hidden, false);
  assert.equal(nodes.get("privacy-legacy-cache-confirm").hidden, true);

  // Clicking the trigger opens inline confirmation without issuing a POST yet; cancel closes cleanly.
  nodes.get("privacy-clear-legacy-cache").click();
  assert.equal(requests.length, 0);
  assert.equal(nodes.get("privacy-legacy-cache-confirm").hidden, false);
  assert.match(nodes.get("privacy-legacy-cache-confirm-text").textContent, /86\.0 MiB.*1\.6\.16/i);
  nodes.get("privacy-legacy-cache-confirm-cancel").click();
  assert.equal(nodes.get("privacy-legacy-cache-confirm").hidden, true);
  assert.equal(requests.length, 0);

  // Busy & shared-cache-busy errors surface dedicated messages.
  failCode = "ccdx_privacy_busy";
  nodes.get("privacy-clear-legacy-cache").click();
  nodes.get("privacy-legacy-cache-confirm-apply").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodes.get("privacy-error").textContent, /try clearing the cache shortly/i);

  failCode = "ccdx_privacy_shared_cache_busy";
  nodes.get("privacy-clear-legacy-cache").click();
  nodes.get("privacy-legacy-cache-confirm-apply").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(nodes.get("privacy-error").textContent, /Another CCDX instance is using the local privacy cache/i);

  // Confirmed apply sends confirm_legacy: true and hides note/actions once legacy_shared_bytes drops to 0.
  failCode = null;
  requests.length = 0;
  nodes.get("privacy-clear-legacy-cache").click();
  nodes.get("privacy-legacy-cache-confirm-apply").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(requests, [{ action: "clear_legacy_cache", revision: "rev-legacy-1", confirm_legacy: true }]);
  assert.equal(nodes.get("privacy-legacy-cache-note").hidden, true);
  assert.equal(nodes.get("privacy-legacy-cache-actions").hidden, true);
  assert.equal(nodes.get("privacy-clear-legacy-cache").hidden, true);
  assert.equal(nodes.get("privacy-legacy-cache-confirm").hidden, true);

  // Verify ZH copy.
  const zhCtx = { document: { documentElement: {}, addEventListener() {} }, localStorage: { getItem: () => "zh" } };
  runInNewContext(readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8"), zhCtx);
  assert.match(zhCtx.ccdxLanguage.format("privacy_clear_legacy_cache"), /清理旧版缓存/);
  assert.match(zhCtx.ccdxLanguage.format("privacy_clear_legacy_cache_confirm", { size: "86.0 MiB" }), /86\.0 MiB.*1\.6\.16/);
});
