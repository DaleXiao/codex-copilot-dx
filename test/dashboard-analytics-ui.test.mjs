import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import test from "node:test";
import { createUsageAnalytics } from "../src/usage-analytics.mjs";
import { summarizeUsage } from "../src/usage.mjs";

const script = readFileSync(new URL("../src/dashboard/ui.js", import.meta.url), "utf8");
const viewScripts = ["view-boundary", "status", "usage", "updates", "animation", "live"].map(name => readFileSync(new URL(`../src/dashboard/${name}.js`, import.meta.url), "utf8")).join("\n");
const refreshScript = readFileSync(new URL("../src/dashboard/refresh.js", import.meta.url), "utf8");
const languageScript = readFileSync(new URL("../src/dashboard/language.js", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("Codex choices share catalog reads and cancel an obsolete source without accepting its late result", async () => {
  let delayed = false, release, oldSignal;
  const h = harness({ fetchFn: async (url, options) => {
    if (delayed && url.includes("models/live?provider=github")) {
      oldSignal = options.signal;
      return new Promise(resolve => { release = resolve; });
    }
  } });
  await flush();await flush();
  const selector = h.nodes.get("source-provider");selector.closest = () => ({ hidden: false });selector.value = "github";
  const before = h.requests.filter(url => url.includes("/models/")).length;
  await Promise.all([h.api.readModelCatalog("github"), h.api.readModelCatalog("github")]);
  assert.equal(h.requests.filter(url => url.includes("/models/")).length, before, "A fresh shared catalog is not fetched again for Codex");
  h.advance(30001);delayed = true;
  const obsolete = h.api.readModelCatalog("github").catch(error => error);await flush();
  selector.value = "m365";
  const current = await h.api.readModelCatalog("m365");
  assert.equal(oldSignal.aborted, true);assert.equal(current.provider, "m365");
  release({ ok: true, json: async () => ({ source: "live", models: [{ id: "late", endpoints: [] }] }) });
  await obsolete;
  assert.equal(h.api.dashboardRefresh.state("models").value.provider, "m365");
  assert.equal(h.api.dashboardRefresh.state("models").value.models.length, 0);
});

class Node {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.attributes = {}; this.open = false; this.value = ""; this.textContent = ""; }
  append(...nodes) { for (const node of nodes) node.parent = this;this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
  addEventListener(event, fn) { this.listeners[event] = fn; }
  querySelectorAll(selector) {
    return this.children.flatMap(node => {
      const matches = selector === "details[open]" && node.tag === "details" && node.open
        || [".failure-toggle[aria-expanded=true]", ".model-detail-toggle[aria-expanded=true]"].includes(selector)
          && selector.startsWith("." + node.className + "[") && node.attributes["aria-expanded"] === "true";
      return [...(matches ? [node] : []), ...node.querySelectorAll(selector)];
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (selector === "[hidden]" && node.hidden) return node;
    return null;
  }
  querySelector() { return new Node("summary"); }
  scrollIntoView() {}
  focus() {}
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
}

function failureControls(list, index = 0) {
  const [summary, detail] = list.children.slice(index * 2, index * 2 + 2);
  return { summary, detail, toggle: summary.children[3].children[0], copy: detail.children[0].children.at(-1) };
}

function harness({ fetchFn, clipboard = async () => {}, reduced = false, language = false, savedLanguage = "en", savedAutomatic = "on" } = {}) {
  const nodes = new Map();
  const motions = [];
  const chartMotions = [], observers = new Map(), mediaListeners = [];
  const media = { matches: reduced, addEventListener(event, fn) { mediaListeners.push(fn); } };
  const ready = [];
  const listeners = new Map();
  const on = (event, fn) => { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); };
  const createNode = tag => {
    const node = new Node(tag);
    node.animate = (frames, options) => { const motion = { frames, options, cancelled: false, cancel() { this.cancelled = true; } };chartMotions.push(motion);return motion; };
    return node;
  };
  const document = { documentElement: { dataset: {} }, visibilityState: "visible", getElementById(id) { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); }, createElement: createNode, createElementNS: (namespace, tag) => createNode(tag), createDocumentFragment: () => new Node(), addEventListener(event, fn) { if (event === "DOMContentLoaded") ready.push(fn); else on(event, fn); },
    querySelector(selector) { return selector === ".sidebar-brand" ? this.getElementById("sidebar-brand") : null; },
    querySelectorAll(selector) {
      if (selector === "[data-source-link]") return [];
      const found = new Set();
      const visit = (node) => { if (Object.keys(node.attributes).some((key) => key.startsWith("data-i18n"))) found.add(node); node.children.forEach(visit); };
      nodes.forEach(visit);
      return [...found];
    },
  };
  document.getElementById("analytics-range").value = "30";
  document.getElementById("version-updates").closest = () => ({ hidden: true });
  const logo = document.getElementById("status-icon");
  logo.animate = (frames, options) => { const motion = { frames, options, cancelled: false, cancel() { this.cancelled = true; } };motions.push(motion); };
  logo.getAnimations = () => motions.filter(motion => !motion.cancelled);
  document.getElementById("analytics-metric").value = "requests";
  document.getElementById("upstream-models").parent = document.getElementById("source-models-view");
  for (const id of ["client-features", "upstream-models", "model-usage", "recent-failures"]) document.getElementById(id).open = true;
  const records = [{ ts: "2026-10-01T00:00:00Z", model: "test", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 10, total_tokens: 110 } }];
  const collector = createUsageAnalytics({ now: Date.parse("2026-10-01T12:00:00Z") });
  records.forEach((row) => collector.record(row, summarizeUsage([row])));
  const usage = { source: "local_usage_log", total: { model: "TOTAL", requests: 1, input_tokens: 100, output_tokens: 10, total_tokens: 110 }, rows: [], model_count: 1 };
  const themes = { theme: "comet", themes: [["comet", "Comet"], ["twin", "Twin"]].map(([id, label], index) => ({ id, label, default: index === 0, frames: [{ ansi: "x", delay_ms: 50 }], loop_pause_ms: 50 })) };
  const requests = [];
  const timers = new Set();
  const scheduled = new Map();
  let now = Date.now();
  class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const context = createContext({
    document, window: { matchMedia: () => media, addEventListener: on, dispatchEvent(event) { listeners.get(event.type)?.forEach(fn => fn(event)); } }, CustomEvent: class { constructor(type) { this.type = type; } }, navigator: { clipboard: { writeText: clipboard } },
    Date: ClockDate, performance: { now: () => 0 }, AbortSignal, AbortController, Intl, URLSearchParams, encodeURIComponent, setTimeout(fn, ms) { scheduled.set(fn, ms); if (ms < 1800000) timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); scheduled.delete(fn); },
    localStorage: { getItem: key => key === "ccdx.dashboard.autoRefresh" ? savedAutomatic : savedLanguage, setItem() {} },
    IntersectionObserver: class { constructor(fn) { this.fn = fn; } observe(target) { observers.set(target, this.fn); } },
    fetch: async (url, options) => {
      requests.push(url);
      if (fetchFn) { const response = await fetchFn(url, options); if (response) return response; }
      const data = url.startsWith("/_ccdx/status") ? { ok: true, name: "codex-copilot-dx" }
        : url === "/_ccdx/ui/providers" ? { source: "provider_status", providers: [{ id: "github", name: "GitHub Copilot", enabled: true, state: "unknown", auth: { state: "saved", account: "octocat" }, clients: [{ id: "codex", name: "Codex App", selected: true, state: "configured" }] }] }
        : url.includes("/models/") ? { source: "live", models: [] }
        : url.includes("/usage") ? { ...usage, ...(url.includes("analytics=1") ? { analytics: collector.snapshot() } : {}) }
        : url.includes("frames=0") ? { ...themes, themes: themes.themes.map(({ id, label }) => ({ id, label })) } : themes;
      return { ok: true, json: async () => data };
    },
  });
  runInContext(languageScript, context);
  runInContext(refreshScript, context);
  const api = runInContext(`${viewScripts}\n${script}\n({ renderFailures, renderProviders, loadAuth, loadAnimation, loadUsage, loadModels, readModelCatalog, renderAnalytics, selectUsageDay, dashboardRefresh, usageView, animationView });`, context);
  Object.defineProperties(api, {
    timer: { get: () => [...timers].find(fn => scheduled.get(fn) === 32) ?? null },
    selection: { get: () => nodes.get("animation-options")?.children.find(node => node.attributes["aria-pressed"] === "true")?.dataset.theme },
  });
  // Component tests exercise opened data views; real navigation is replayed in browsers.
  void api.usageView.loadView().then(api.loadUsage);
  void api.animationView.loadView().then(api.loadAnimation);
  api.loadAuth().then(() => api.loadModels());
  ready.forEach((fn) => fn());
  return { api, nodes, requests, timers, scheduled, motions, chartMotions,
    advance(ms) { now += ms; },
    event(name) { listeners.get(name)?.forEach(fn => fn()); },
    hidden(value) { document.visibilityState = value ? "hidden" : "visible"; listeners.get("visibilitychange")?.forEach(fn => fn()); },
    visible(value) { observers.get(nodes.get("animation-options"))([{ isIntersecting: value }]); },
    chartVisible(value) { observers.get(nodes.get("daily-bars"))([{ isIntersecting: value }]); },
    reduceMotion(value) { media.matches = value;mediaListeners.forEach(fn => fn()); } };
}

test("atom rotates on load, manual refresh and logo clicks, not background refresh; reduced motion stays still", async () => {
  const h = harness();await flush();
  assert.equal(h.motions.length, 1);assert.equal(h.motions[0].options.duration, 450);
  assert.equal(h.motions[0].frames.at(-1).transform, "rotate(360deg)");
  await h.api.dashboardRefresh.refreshVisible({ force: true });
  assert.equal(h.motions.length, 1);
  h.nodes.get("refresh").listeners.click();await flush();
  assert.equal(h.motions.length, 2);assert.equal(h.motions[0].cancelled, true);
  const reads = h.requests.length;
  h.nodes.get("sidebar-brand").listeners.click();
  assert.equal(h.motions.length, 3);assert.equal(h.motions[1].cancelled, true);
  assert.equal(h.requests.length, reads, "Logo feedback does not request another refresh");
  const reduced = harness({ reduced: true });await flush();
  reduced.nodes.get("sidebar-brand").listeners.click();
  reduced.nodes.get("refresh").listeners.click();await flush();
  assert.equal(reduced.motions.length, 0);
});

test("source selection refreshes usage and its analytics without touching other resources", async () => {
  const h = harness();await flush();
  const before = h.requests.length;
  const selector = h.nodes.get("usage-provider");selector.value = "m365";selector.listeners.change();await flush();
  assert.equal(h.requests.length, before + 1);assert.match(h.requests.at(-1), /provider=m365/);
  const analytics = h.nodes.get("usage-analytics");analytics.open = true;analytics.listeners.toggle();await flush();
  assert.match(h.requests.at(-1), /analytics=1/);assert.match(h.requests.at(-1), /provider=m365/);
  const calls = h.requests.length;h.nodes.get("analytics-range").listeners.change();assert.equal(h.requests.length, calls);
});

test("custom source labels can change without changing usage keys, totals or selected chart model", async () => {
  const first = "api_0000000000000001", second = "api_0000000000000002", deleted = "api_0000000000000003";
  let providers = [{ id: first, name: "dalet" }, { id: second, name: "other source" }];
  const records = [first, second, deleted].map((provider, index) => ({ ts: "2026-10-01T00:00:00Z", provider, model: "same-model", usage: { input_tokens: 100 + index, output_tokens: 10, total_tokens: 110 + index } }));
  const collector = createUsageAnalytics({ now: Date.parse("2026-10-01T12:00:00Z"), qualifyProviders: true });
  records.forEach(record => collector.record(record, summarizeUsage([record])));
  const rows = records.map(record => ({ model: `${record.provider} / ${record.model}`, requests: 1, ...record.usage }));
  const data = { source: "local_usage_log", provider: "all", providers: Object.fromEntries(records.map(record => [record.provider, 1])), total: { model: "TOTAL", requests: 3, input_tokens: 303, output_tokens: 30, total_tokens: 333 }, rows, model_count: 3, analytics: collector.snapshot() };
  const h = harness({ fetchFn: url => url === "/_ccdx/ui/providers" ? { ok: true, json: async () => ({ source: "provider_status", providers: providers.map(provider => ({ ...provider, enabled: true, clients: [] })) }) }
    : url.includes("/usage") ? { ok: true, json: async () => data } : undefined });
  await flush();await flush();
  const labels = () => h.nodes.get("usage-body").children.slice(1).map(row => row.children[0].textContent);
  assert.deepEqual(labels(), ["dalet / same-model", "other source / same-model", `${deleted} / same-model`]);
  const selected = `${first} / same-model`;
  h.nodes.get("analytics-model").value = selected;h.api.selectUsageDay("2026-10-01");
  const chart = [...h.nodes.get("daily-bars").children];
  providers = [{ id: first, name: "renamed source" }];
  await h.api.loadAuth();await flush();
  assert.equal(h.nodes.get("analytics-model").value, selected);
  assert.deepEqual(labels(), ["renamed source / same-model"]);
  assert.deepEqual(h.nodes.get("daily-bars").children, chart);
  assert.equal(h.nodes.get("usage-body").children[0].children[1].textContent, "1");
  const options = h.nodes.get("analytics-model").children;
  assert.equal(options.find(option => option.value === selected).textContent, "renamed source / same-model");
  assert.equal(options.find(option => option.value === `${second} / same-model`).textContent, `${second} / same-model`);
  assert.deepEqual(rows.map(row => row.model), records.map(record => `${record.provider} / same-model`));
});

test("usage rows shorten large counts and retain exact values for assistive technology and narrow details", async () => {
  const total = { model: "TOTAL", requests: 90_225, input_tokens: 18_226_763_807, cache_read_tokens: 16_444_237_540,
    cache_write_input_tokens: null, output_tokens: 49_076_294, total_tokens: 18_275_847_737,
    cache_hit_rate: .953, cache_hit_rate_partial: true };
  const row = { ...total, model: "sample", requests: 100_000, input_tokens: 999_995, cache_read_tokens: 0 };
  const h = harness({ fetchFn: url => url.includes("/_ccdx/ui/usage")
    ? { ok: true, json: async () => ({ source: "local_usage_log", total, rows: [row], model_count: 1 }) }
    : undefined });
  await flush();
  const [summary, model] = h.nodes.get("usage-body").children;
  assert.equal(summary.children[1].textContent, total.requests.toLocaleString());
  for (const [index, value, expected] of [[2, total.input_tokens, "18.23B"], [5, total.output_tokens, "49.08M"], [6, total.total_tokens, "18.28B"]]) {
    const cell = summary.children[index];
    assert.equal(cell.children[0].textContent, expected);
    assert.equal(cell.children[0].getAttribute("aria-hidden"), "true");
    assert.equal(cell.children[1].className, "sr-only");
    assert.equal(cell.children[1].textContent, value.toLocaleString());
    assert.equal(cell.getAttribute("title"), value.toLocaleString());
  }
  assert.equal(summary.children[4].textContent, "—");
  assert.equal(summary.children[7].textContent, "~95.3%");
  assert.equal(model.children[1].children[0].textContent, "100K");
  assert.equal(model.children[2].children[0].textContent, "1M");
  assert.equal(model.children[3].textContent, "0");
  const narrow = summary.children[0].children[0].children[1];
  assert.equal(narrow.children[5].children[1].textContent, total.total_tokens.toLocaleString());
  assert.equal(total.input_tokens, 18_226_763_807);
});

test("language switch preserves unsaved animation, chart nodes/selection and expanded failures without fetching", async () => {
  let copied;
  const h = harness({ language: true, clipboard: async (value) => { copied = value; } });
  await flush();
  h.nodes.get("animation-settings").open = true;
  h.nodes.get("animation-settings").listeners.toggle();
  h.nodes.get("usage-analytics").open = true;
  h.nodes.get("usage-analytics").listeners.toggle();
  await flush();
  h.nodes.get("animation-options").children[1].listeners.click();
  h.visible(true);
  h.nodes.get("analytics-model").value = "test";
  h.nodes.get("analytics-model").listeners.change();
  h.nodes.get("daily-bars").children.at(-1).listeners.click();
  await flush();
  h.api.renderFailures([{ at: "time", model: "test", code: "response.failed", message: "<script>raw source</script>", retried: true }]);
  const list = h.nodes.get("failures");
  failureControls(list).toggle.listeners.click();
  const calendar = [...h.nodes.get("activity-calendar").children];
  const requests = h.requests.length;
  const timer = h.api.timer;
  h.nodes.get("language-toggle").listeners.click();
  assert.equal(h.api.selection, "twin");
  assert.equal(h.nodes.get("save-animation").disabled, false);
  assert.match(h.nodes.get("animation-state").textContent, /待保存/);
  assert.equal(h.nodes.get("analytics-model").value, "test");
  assert.equal(h.nodes.get("usage-state").textContent, "2026-10-01");
  assert.equal(h.nodes.get("usage-body").children[0].children[0].textContent, "总用量");
  assert.deepEqual(h.nodes.get("activity-calendar").children, calendar);
  assert.equal(failureControls(list).detail.hidden, false);
  assert.strictEqual(h.api.timer, timer);
  assert.equal(h.requests.length, requests);
  assert.equal(h.nodes.get("provider-auth").children[0].children[2].textContent, "登录已存");
  assert.match(h.nodes.get("daily-bars").children.at(-1).attributes.title, /已计入输入/);
  await failureControls(list).copy.listeners.click();
  assert.match(copied, /message: <script>raw source<\/script>/);
  assert.match(copied, /retry: attempted \(outcome not recorded here\)/);
  h.nodes.get("language-toggle").listeners.click();
  assert.match(h.nodes.get("animation-state").textContent, /UNSAVED/);
  assert.equal(h.nodes.get("usage-body").children[0].children[0].textContent, "TOTAL");
  assert.equal(h.requests.length, requests);
});

test("saved Chinese applies to asynchronous data, counts and later refresh results", async () => {
  const h = harness({ language: true, savedLanguage: "zh" });
  await flush();
  assert.equal(h.nodes.get("connection").textContent, "已连本机");
  assert.equal(h.nodes.get("provider-auth").children[0].children[2].textContent, "登录已存");
  assert.equal(h.nodes.get("usage-body").children[0].children[0].textContent, "总用量");
  assert.equal(h.nodes.get("usage-body").children[0].children[2].textContent, "100");
  h.nodes.get("refresh").listeners.click();
  await flush();
  assert.equal(h.nodes.get("connection").textContent, "已连本机");
});

test("bilingual animation names preserve numbering, default marker and unsaved choices", async () => {
  const h = harness({ language: true });
  await flush();
  const panel = h.nodes.get("animation-settings");
  panel.open = true;
  panel.listeners.toggle();
  await flush();
  const options = h.nodes.get("animation-options").children;
  const caption = options[0].children[0];
  const marker = caption.children[1];
  assert.equal(caption.children[0].textContent, "01 Comet");
  assert.equal(marker.textContent, "DEFAULT");
  options[1].listeners.click();
  const requests = h.requests.length;
  h.nodes.get("language-toggle").listeners.click();
  assert.equal(caption.children[0].textContent, "01 彗星");
  assert.strictEqual(caption.children[1], marker);
  assert.equal(marker.textContent, "默认");
  assert.equal(options[1].children[0].children[0].textContent, "02 双星");
  assert.equal(h.api.selection, "twin");
  assert.equal(options[1].attributes["aria-pressed"], "true");
  assert.equal(h.nodes.get("animation-state").textContent, "已保存：彗星 / 待保存");
  assert.equal(h.nodes.get("save-animation").disabled, false);
  h.nodes.get("language-toggle").listeners.click();
  assert.equal(caption.children[0].textContent, "01 Comet");
  assert.equal(marker.textContent, "DEFAULT");
  assert.equal(h.nodes.get("animation-state").textContent, "SAVED Comet / UNSAVED");
  assert.equal(h.requests.length, requests);
});

test("English copy and Chinese failures keep raw values, missing states and diagnostic clipboard intact", async () => {
  let copied;
  const h = harness({ language: true, clipboard: async (value) => { copied = value; } });
  await flush();
  assert.equal(h.nodes.get("usage-state").textContent, "LOCAL RECORDS");
  assert.equal(h.nodes.get("connection").textContent, "CONNECTED LOCALLY");
  h.api.renderFailures([{ at: "time", model: "Comet", code: "response.failed", message: "DEFAULT {input}", retried: false }, {}]);
  h.nodes.get("language-toggle").listeners.click();
  const list = h.nodes.get("failures");
  const rows = list.children.filter(row => row.className === "failure-summary-row");
  assert.ok(rows.some(row => /模型未知/.test(row.children[2].textContent)));
  const literal = failureControls(list, rows.findIndex(row => /Comet/.test(row.children[2].textContent)));
  assert.match(literal.toggle.textContent, /请求未完成/);
  literal.toggle.listeners.click();
  await literal.copy.listeners.click();
  assert.match(copied, /model: Comet/);
  assert.match(copied, /code: response.failed/);
  assert.match(copied, /message: DEFAULT \{input\}/);
  assert.match(copied, /retry: not attempted/);
  assert.equal(literal.copy.textContent, "已复制");
});

for (const command of ["ccdx models", "ccdx app codex models"]) test("model HTTP errors preserve status and keep setup in WebUI: " + command, async () => {
  let message = `Live model lookup failed (HTTP 403). Run ${command} for details.`;
  const h = harness({ language: true, savedLanguage: "zh", fetchFn: (url) => url.includes("/models/")
    ? { ok: false, json: async () => ({ error: message }) } : undefined });
  await flush();
  assert.equal(h.nodes.get("models-state").textContent, "查询失败");
  const reason = () => { const fields = h.nodes.get("model-check-fields").children;return fields[fields.findIndex(node => node.getAttribute("data-i18n") === "source_check_reason") + 1].textContent; };
  assert.match(reason(), /模型查询失败：HTTP 403/);
  assert.match(reason(), /所选来源/);assert.doesNotMatch(reason(), /ccdx/);
  assert.equal(h.nodes.get("models-note").hasAttribute("data-i18n"), false);
  assert.match(h.nodes.get("models-note").children[2].textContent, /暂无可用的旧模型列表/);
  const requests = h.requests.length;
  h.nodes.get("language-toggle").listeners.click();
  assert.match(reason(), /Model lookup failed: HTTP 403/);
  assert.match(h.nodes.get("models-note").children[2].textContent, /No previous model list/);
  assert.equal(h.requests.length, requests);
  message = "Provider raw failure {status}: response.failed";
  h.nodes.get("refresh-models").listeners.click();
  await flush();
  assert.equal(reason(), message);
});

test("provider authorization renders saved evidence independently of service availability", async () => {
  const h = harness();await flush();
  assert.equal(h.nodes.get("provider-auth").children[0].children[1].textContent, "octocat");
  assert.equal(h.nodes.get("provider-auth").children[0].children[2].textContent, "Sign-in saved");
  for (const state of ["unconfigured", "unavailable", "authorized", "saved"]) {
    h.api.renderProviders({ providers: [{ id: "example", name: "Example", enabled: true, state: "unavailable",
      auth: { state, account: "literal<script>" }, clients: [] }] });
    const row = h.nodes.get("provider-auth").children[0];
    assert.equal(row.children[1].textContent, "literal<script>");
    assert.equal(row.children[3].textContent, "Unavailable");
    assert.notEqual(row.children[2].textContent, "Ready");
  }
  assert.equal(h.requests.filter(url => url === "/_ccdx/ui/providers").length, 1);
  h.nodes.get("refresh").listeners.click();await flush();
  assert.equal(h.requests.filter(url => url === "/_ccdx/ui/providers").length, 2);
});

test("auth failure and slow auth do not block normal dashboard refresh or cause retry loops", async () => {
  let release;
  const h = harness({ fetchFn: (url) => url === "/_ccdx/ui/providers" ? new Promise((resolve) => { release = resolve; }) : undefined });
  await flush();
  assert.equal(h.nodes.get("connection").textContent, "CONNECTED LOCALLY");
  assert.equal(h.nodes.get("refresh").disabled, false);
  h.nodes.get("refresh").listeners.click();
  await flush();
  assert.equal(h.requests.filter((url) => url === "/_ccdx/ui/providers").length, 1);
  release({ ok: false, json: async () => ({ error: "secret-error" }) });
  await flush();
  assert.equal(h.nodes.get("source-status-note").textContent, "UNAVAILABLE");
  assert.equal(h.nodes.get("connection").textContent, "CONNECTED LOCALLY");
  assert.equal(h.requests.filter((url) => url === "/_ccdx/ui/providers").length, 1);
});

test("animation is lazy, stops while collapsed, and keeps unsaved choices on reopen", async () => {
  const h = harness();
  await flush();
  assert.ok(h.requests.includes("/_ccdx/ui/animation?frames=0"));
  assert.equal(h.requests.includes("/_ccdx/ui/animation"), false);
  assert.equal(h.timers.size, 0);
  const panel = h.nodes.get("animation-settings");
  panel.open = true;
  panel.listeners.toggle();
  await flush();
  h.visible(true);
  assert.equal(h.timers.size, 1);
  h.nodes.get("animation-options").children[1].listeners.click();
  assert.equal(h.api.selection, "twin");
  assert.match(h.nodes.get("animation-state").textContent, /UNSAVED/);
  panel.open = false;
  panel.listeners.toggle();
  assert.equal(h.timers.size, 0);
  panel.open = true;
  panel.listeners.toggle();
  await flush();
  assert.equal(h.api.selection, "twin");
  assert.equal(h.requests.filter((url) => url === "/_ccdx/ui/animation").length, 1);
});

test("analytics loads only on opening; model, range and day selections refresh the shared usage query", async () => {
  const h = harness();
  await flush();
  assert.equal(h.requests.filter((url) => url.includes("analytics=1")).length, 0);
  const panel = h.nodes.get("usage-analytics");
  panel.open = true;
  panel.listeners.toggle();
  await flush();
  assert.equal(h.nodes.get("daily-bars").children.length, 1);
  assert.equal(h.nodes.get("activity-calendar").children.filter((node) => node.tag === "button").length, 365);
  const monthColumns = h.nodes.get("calendar-months").children.map((node) => Number.parseInt(node.style.gridColumn, 10));
  assert.ok(monthColumns.every((column, index) => index === 0 || column - monthColumns[index - 1] >= 4));
  assert.ok(monthColumns.at(-1) + 3 <= 53);
  const calls = h.requests.length;
  h.nodes.get("analytics-range").value = "365";
  h.nodes.get("analytics-range").listeners.change();
  assert.equal(h.nodes.get("daily-bars").children.length, 1, "Missing leading dates occupy no trend columns");
  await flush();
  const button = h.nodes.get("daily-bars").children.at(-1);
  assert.equal(button.children[0].children[0].style.height, `${10 / 110 * 100}%`);
  assert.equal(button.children[0].children[1].style.height, `${100 / 110 * 100}%`);
  button.listeners.click();
  await flush();
  assert.equal(h.nodes.get("usage-state").textContent, "2026-10-01");
  assert.equal(h.nodes.get("clear-usage-day").hidden, false);
  h.nodes.get("analytics-model").value = "missing-model";
  h.nodes.get("analytics-model").listeners.change();
  await flush();
  assert.equal(h.nodes.get("usage-body").children[0].children[0].textContent, "No usage records yet.");
  h.nodes.get("analytics-model").value = "test";
  h.nodes.get("analytics-model").listeners.change();
  await flush();
  assert.equal(h.nodes.get("usage-body").children.length, 2);
  h.nodes.get("clear-usage-day").listeners.click();
  await flush();
  assert.equal(h.nodes.get("usage-state").textContent, "LOCAL RECORDS");
  assert.equal(h.requests.length, calls + 5);
  assert.ok(h.requests.some(url => url.includes("days=365")));
  assert.ok(h.requests.some(url => url.includes("model=missing-model")));
  assert.ok(h.requests.some(url => url.includes("from=2026-10-01") && url.includes("to=2026-10-01")));
  const settledCalls = h.requests.length;
  panel.open = false;
  panel.listeners.toggle();
  panel.open = true;
  panel.listeners.toggle();
  await flush();
  assert.equal(h.requests.length, settledCalls);
});

test("chart switching keeps filters/day selection, accessible daily controls and the same usage snapshot", async () => {
  const h = harness();await flush();
  h.nodes.get("usage-analytics").open = true;h.nodes.get("usage-analytics").listeners.toggle();await flush();
  h.nodes.get("analytics-model").value = "test";
  h.nodes.get("analytics-range").value = "7";
  h.nodes.get("analytics-range").listeners.change();
  h.nodes.get("daily-bars").children.at(-1).listeners.click();
  await flush();
  const calls = h.requests.length;
  const calendar = [...h.nodes.get("activity-calendar").children];
  h.nodes.get("analytics-view").value = "line";h.nodes.get("analytics-view").listeners.change();
  const chart = h.nodes.get("daily-bars"), plot = chart.children[0];
  assert.equal(plot.tag, "svg");assert.equal(plot.attributes["aria-hidden"], "true");
  assert.equal(plot.children.filter(node => node.tag === "circle").length, 2, "A single known day is a point, not an invented history");
  assert.equal(chart.children.filter(node => node.tag === "button").length, 1);
  assert.equal(chart.children.at(-1).attributes["aria-pressed"], "true");
  assert.match(chart.children.at(-1).attributes["aria-label"], /2026-10-01/);
  assert.equal(h.nodes.get("usage-state").textContent, "2026-10-01");
  h.nodes.get("analytics-view").value = "bars";h.nodes.get("analytics-view").listeners.change();
  assert.equal(chart.children.length, 1);assert.equal(chart.children[0].tag, "button");
  assert.equal(chart.children.at(-1).attributes["aria-pressed"], "true");
  assert.equal(h.nodes.get("analytics-model").value, "test");assert.equal(h.requests.length, calls);
  assert.deepEqual(h.nodes.get("activity-calendar").children, calendar);
});

test("chart motion starts on visibility, does not replay on selection/unchanged refresh, and cancels when hidden or reduced", async () => {
  const h = harness();await flush();
  h.nodes.get("usage-analytics").open = true;h.nodes.get("usage-analytics").listeners.toggle();await flush();
  assert.equal(h.chartMotions.length, 0);
  h.chartVisible(false);
  h.chartVisible(true);assert.equal(h.chartMotions.length, 1);
  assert.equal(h.chartMotions[0].frames[0].transform, "scaleY(0)");
  assert.equal(h.chartMotions[0].options.duration, 450);
  h.nodes.get("daily-bars").children.at(-1).listeners.click();
  assert.equal(h.chartMotions.length, 1);
  await h.api.dashboardRefresh.refresh("usage", { force: true });await flush();
  assert.equal(h.chartMotions.length, 1);
  h.nodes.get("analytics-range").value = "7";h.nodes.get("analytics-range").listeners.change();
  assert.equal(h.chartMotions.length, 1);
  h.reduceMotion(true);assert.ok(h.chartMotions.every(motion => motion.cancelled));
  h.nodes.get("analytics-view").value = "line";h.nodes.get("analytics-view").listeners.change();
  assert.equal(h.chartMotions.length, 1);
  h.reduceMotion(false);
  h.nodes.get("analytics-view").value = "bars";h.nodes.get("analytics-view").listeners.change();
  assert.equal(h.chartMotions.length, 2);
  h.hidden(true);assert.ok(h.chartMotions.every(motion => motion.cancelled));
  h.chartVisible(false);h.chartVisible(true);assert.equal(h.chartMotions.length, 2);
});

test("curves leave unavailable history disconnected and keep every visible day selectable", async () => {
  const collector = createUsageAnalytics({ now: Date.parse("2026-10-05T12:00:00Z") });
  for (let index = 1; index <= 5; index++) {
    const record = { ts: `2026-10-0${index}T01:00:00Z`, model: "sample", usage: { input_tokens: index % 2 ? 10 : 100, output_tokens: 5 } };
    collector.record(record, summarizeUsage([record]));
  }
  const analytics = collector.snapshot();analytics.days.at(-3).available = false;
  const h = harness({ fetchFn: url => url.includes("analytics=1") ? { ok: true, json: async () => ({ source: "local_usage_log", total: { requests: 5 }, rows: [], model_count: 1, analytics }) } : null });
  await flush();h.nodes.get("usage-analytics").open = true;h.nodes.get("usage-analytics").listeners.toggle();await flush();
  h.nodes.get("analytics-range").value = "7";h.nodes.get("analytics-view").value = "line";h.nodes.get("analytics-view").listeners.change();
  const chart = h.nodes.get("daily-bars"), paths = chart.children[0].children.filter(node => node.tag === "path");
  assert.equal(paths.length, 4, "Each series has two disconnected retained-history segments");
  assert.ok(paths.every(node => !/NaN|Infinity/.test(node.attributes.d)));
  const buttons = chart.children.filter(node => node.tag === "button");
  assert.equal(buttons.length, 5);assert.equal(buttons.at(-3).disabled, true);
  h.chartVisible(true);assert.equal(h.chartMotions.length, 4);
  assert.ok(h.chartMotions.every(motion => motion.options.duration === 600 && motion.frames[0].strokeDashoffset === 1));
});

test("reduced motion suppresses animation timers even with open and visible settings", async () => {
  const h = harness({ reduced: true });
  await flush();
  h.nodes.get("animation-settings").open = true;
  h.nodes.get("animation-settings").listeners.toggle();
  await flush();
  h.visible(true);
  assert.equal(h.timers.size, 0);
});

test("usage opening during initial load follows up once and an analytics error does not loop", async () => {
  let release;
  const h = harness({ fetchFn: (url) => url.startsWith("/_ccdx/ui/usage") && !url.includes("analytics=1") ? new Promise((resolve) => { release = resolve; }) : url.includes("analytics=1") ? { ok: false, json: async () => ({ error: "failed" }) } : undefined });
  await flush();
  h.nodes.get("usage-analytics").open = true;
  h.nodes.get("usage-analytics").listeners.toggle();
  release({ ok: true, json: async () => ({ source: "local_usage_log", total: { requests: 0 }, rows: [], model_count: 0 }) });
  await flush();
  await flush();
  assert.equal(h.requests.filter((url) => url.includes("analytics=1")).length, 1);
  assert.match(h.nodes.get("analytics-note").textContent, /unavailable/);
});

test("opening during metadata load follows up once; failed frame requests never auto-loop", async () => {
  let release;
  const h = harness({ fetchFn: (url) => url.includes("frames=0") ? new Promise((resolve) => { release = resolve; }) : url === "/_ccdx/ui/animation" ? { ok: false, json: async () => ({ error: "failed" }) } : undefined });
  await flush();
  h.nodes.get("animation-settings").open = true;
  h.nodes.get("animation-settings").listeners.toggle();
  release({ ok: true, json: async () => ({ theme: "comet", themes: [] }) });
  await flush();
  await flush();
  assert.equal(h.requests.filter((url) => url === "/_ccdx/ui/animation").length, 1);
  assert.equal(h.nodes.get("animation-state").textContent, "UNAVAILABLE");
  assert.equal(h.timers.size, 0);
});

test("failure details are text-only, preserve expansion and copy only existing diagnostic fields", async () => {
  let copied;
  const h = harness({ clipboard: async (value) => { copied = value; } });
  await flush();
  const failures = Array.from({ length: 11 }, (_, index) => ({ at: `time${index}`, model: "test", code: "failure", message: "<script>alert(1)</script>", response_id: `response${index}`, upstream_request_id: "request", retried: true, token: "excluded", prompt: "excluded" }));
  h.api.renderFailures(failures);
  const list = h.nodes.get("failures");
  assert.equal(list.children.filter(row => row.className === "failure-summary-row").length, 10);
  const initial = failureControls(list);
  assert.equal(initial.detail.children[0].colSpan, 4);
  initial.toggle.listeners.click();
  await initial.copy.listeners.click();
  assert.match(copied, /<script>alert\(1\)<\/script>/);
  assert.match(copied, /outcome not recorded here/);
  assert.doesNotMatch(copied, /excluded/);
  h.api.renderFailures(failures.map(failure => ({ ...failure, message: "Updated while expanded" })));
  assert.equal(failureControls(list).detail.hidden, false);
  failureControls(list).toggle.listeners.click();
  h.api.renderFailures(failures.map(failure => ({ ...failure, message: "Updated while collapsed" })));
  assert.equal(failureControls(list).detail.hidden, true);
});

test("background, auto-off and collapsed groups do not poll; a visible stale page catches up once", async () => {
  const h = harness(); await flush();
  const initial = h.requests.length;
  h.hidden(true); h.advance(1800000 * 3);
  assert.equal(h.scheduled.size, 0);
  assert.equal(h.requests.length, initial);
  h.nodes.get("source-models-view").hidden = true;
  h.nodes.get("model-usage").open = false;
  h.hidden(false); await flush();
  assert.equal(h.requests.length, initial + 2);
  h.hidden(false); await flush();
  assert.equal(h.requests.length, initial + 2);
  h.nodes.get("auto-refresh").listeners.click();
  assert.equal(h.nodes.get("auto-refresh").attributes["aria-pressed"], "false");
  h.hidden(true); h.advance(1800000); h.hidden(false); await flush();
  assert.equal(h.requests.length, initial + 2);
  h.nodes.get("request-context").open = true;
  h.nodes.get("request-context").listeners.toggle(); await flush();
  assert.equal(h.requests.length, initial + 3);
  h.event("pagehide");
  assert.equal(h.scheduled.size, 0);
});

test("unchanged refresh keeps model, usage and chart nodes, filters, selected day and unsaved animation", async () => {
  const h = harness(); await flush();
  h.nodes.get("usage-analytics").open = true;
  h.nodes.get("usage-analytics").listeners.toggle();
  h.nodes.get("animation-settings").open = true;
  h.nodes.get("animation-settings").listeners.toggle(); await flush();
  h.nodes.get("animation-options").children[1].listeners.click();
  h.nodes.get("analytics-range").value = "90";
  h.nodes.get("analytics-model").value = "test";
  h.nodes.get("analytics-metric").value = "tokens";
  h.api.selectUsageDay("2026-10-01");
  const calendar = [...h.nodes.get("activity-calendar").children];
  const usage = [...h.nodes.get("usage-body").children];
  const models = [...h.nodes.get("live-models-body").children];
  h.nodes.get("refresh").listeners.click(); await flush();
  assert.equal(h.nodes.get("usage-state").textContent, "2026-10-01");
  assert.equal(h.nodes.get("analytics-model").value, "test");
  assert.equal(h.nodes.get("analytics-range").value, "date");
  assert.deepEqual(h.nodes.get("activity-calendar").children, calendar);
  assert.deepEqual(h.nodes.get("usage-body").children, usage);
  assert.deepEqual(h.nodes.get("live-models-body").children, models);
  assert.equal(h.api.selection, "twin");
  assert.equal(h.nodes.get("save-animation").disabled, false);
  assert.equal(h.requests.filter(url => url === "/_ccdx/ui/animation").length, 1);
});

test("failed refresh preserves prior rows and account without marking them as fresh", async () => {
  let failed = false;
  const h = harness({ fetchFn: url => failed && (url.includes("/usage") || url.includes("/models/") || url.includes("/providers"))
    ? { ok: false, json: async () => ({ error: "offline" }) } : undefined }); await flush();
  const rows = [...h.nodes.get("usage-body").children];
  const models = [...h.nodes.get("live-models-body").children];
  const time = h.api.dashboardRefresh.state("usage").updatedAt;
  failed = true; h.advance(30001);
  h.nodes.get("refresh").listeners.click(); await flush();
  assert.deepEqual(h.nodes.get("usage-body").children, rows);
  assert.deepEqual(h.nodes.get("live-models-body").children, models);
  assert.equal(h.api.dashboardRefresh.state("usage").updatedAt, time);
  assert.match(h.nodes.get("source-status-note").textContent, /Update failed/);
  assert.equal(h.nodes.get("models-state").textContent, "CHECK FAILED");
  assert.equal(h.nodes.get("connection").textContent, "CONNECTED LOCALLY");
});

test("saved auto-off stays off and sparse heatmap levels follow actual relative values", async () => {
  const h = harness({ savedAutomatic: "off" }); await flush();
  assert.equal(h.scheduled.size, 0);
  assert.equal(h.nodes.get("auto-refresh").attributes["aria-pressed"], "false");
  h.nodes.get("usage-analytics").open = true;
  h.nodes.get("usage-analytics").listeners.toggle(); await flush();
  const levels = h.nodes.get("activity-calendar").children.filter(node => node.tag === "button").map(node => node.dataset.level);
  assert.equal(levels.at(-1), "4");
  assert.ok(levels.slice(0, -1).every(level => level === "0"));
});

test("failure timelines correlate recovered events and include transport failures without extra requests", async () => {
  let copied;
  const h = harness({ language: true, savedLanguage: "zh", clipboard: async (value) => { copied = value; } });
  await flush();
  const requestCount = h.requests.length;
  const requests = [{ request_id: "local-1", at: "2026-10-05T00:00:00Z", model: "gpt-6-astra",
    outcome: "completed", origin: "upstream_response", phase: "upstream_stream", failed: false,
    http_status: 200, upstream_attempts: 2, timings_ms: { upstream_start: 10, first_output: 50, finished: 100, token: "excluded" } },
  { request_id: "local-2", at: "2026-10-05T00:01:00Z", model: "gpt-5.6-sol", outcome: "unknown",
    origin: "transport", phase: "upstream_stream", failed: true, http_status: 200, upstream_attempts: 1,
    timings_ms: { last_activity: 500, finished: 120500 }, prompt: "excluded" }];
  const failures = [{ request_id: "local-1", at: "2026-10-05T00:00:01Z", response_id: "resp-1",
    model: "gpt-6-astra", event_type: "response.failed", code: "encrypted-replay", message: "upstream {input}", retried: true }];
  h.api.renderFailures(failures, requests);
  const list = h.nodes.get("failures");
  assert.equal(list.children.filter(row => row.className === "failure-summary-row").length, 2);
  const first = failureControls(list);
  first.toggle.listeners.click();
  await first.copy.listeners.click();
  assert.match(copied, /request_id: local-2/);
  assert.match(copied, /origin: transport/);
  assert.match(copied, /last_activity=500.0/);
  assert.match(copied, /http_status: 200/);
  assert.doesNotMatch(copied, /excluded/);
  h.api.renderFailures(failures, requests);
  assert.equal(failureControls(list).detail.hidden, false);
  const second = failureControls(list, 1);
  second.toggle.listeners.click();
  await second.copy.listeners.click();
  assert.match(copied, /outcome: completed/);
  assert.match(copied, /upstream_attempts: 2/);
  assert.match(copied, /upstream \{input\}/);
  assert.equal(h.requests.length, requestCount);
});

test("model catalog details span all columns and stay expanded by model when the catalog changes", async () => {
  let changed = false;
  const h = harness({ fetchFn: async url => {
    if (!url.includes("/models/")) return;
    const models = [{ id: "first", endpoints: ["chat"], context_window: changed ? 200 : 100 }, { id: "second", endpoints: ["responses"] }];
    return { ok: true, json: async () => ({ source: "live", models: changed ? models.reverse() : models }) };
  } });
  await flush();
  const list = h.nodes.get("live-models-body");
  const controls = index => {
    const [summary, detail] = list.children.slice(index * 2, index * 2 + 2);
    return { toggle: summary.children[2].children[0], detail, fields: detail.children[0].children[0] };
  };
  const first = controls(0);
  assert.equal(first.detail.hidden, true);
  assert.equal(first.detail.children[0].colSpan, 3);
  assert.equal(first.toggle.attributes["aria-controls"], first.detail.id);
  assert.equal(first.fields.children.length, 0);
  first.toggle.listeners.click();
  assert.equal(first.detail.hidden, false);
  assert.equal(first.fields.children.at(-1).children[1].textContent, "100");
  changed = true;await h.api.loadModels();
  assert.equal(controls(0).detail.hidden, true);
  const retained = controls(1);
  assert.equal(retained.detail.hidden, false);
  assert.equal(retained.fields.children.at(-1).children[1].textContent, "200");
  retained.toggle.listeners.click();
  assert.equal(retained.detail.hidden, true);
});

test("provider tabs abort stale responses, retain independent catalogs and survive provider removal", async () => {
  let release, providers = ["github", "third"].map(id => ({ id, name: id, enabled: true, auth: {},
    clients: [{ id: "codex", name: "Codex App", selected: id === "github", state: "configured" }] }));
  const h = harness({ fetchFn: async url => {
    if (url === "/_ccdx/ui/providers") return { ok: true, json: async () => ({ source: "provider_status", providers }) };
    if (!url.includes("/models/")) return;
    const id = url.includes("provider=third") ? "third" : "github";
    if (id === "third") await new Promise(resolve => { release = resolve; });
    return { ok: true, json: async () => ({ source: "live", selectable: 1, advertised: 1, models: [{ id: `${id}-model`, vendor: id, endpoints: [] }] }) };
  } });await flush();
  const buttons = h.nodes.get("model-providers").children;
  buttons[1].listeners.click();await flush();
  buttons[0].listeners.click();await flush();
  assert.equal(h.nodes.get("live-models-body").children[0].children[0].textContent, "github-model");
  release();await flush();
  assert.equal(h.nodes.get("live-models-body").children[0].children[0].textContent, "github-model");
  assert.deepEqual(h.nodes.get("source-detail").children.map(node => node.textContent), ["github", "third"]);
  providers = providers.slice(0, 1);await h.api.loadAuth();
  assert.equal(h.nodes.get("model-providers").children.length, 1);
  assert.deepEqual(h.nodes.get("source-detail").children.map(node => node.textContent), ["github"]);
});

test("account generation changes invalidate even a first in-flight catalog without a saved snapshot", async () => {
  let generation = 1, releaseOld, calls = 0;
  const h = harness({ fetchFn: async url => {
    if (url === "/_ccdx/ui/providers") return { ok: true, json: async () => ({ source: "provider_status", providers: [
      { id: "github", generation, name: "GitHub Copilot", enabled: true, auth: {}, clients: [{ id: "codex", name: "Codex App", selected: true }] },
    ] }) };
    if (!url.includes("/models/")) return;
    const old = ++calls === 1;
    if (old) await new Promise(resolve => { releaseOld = resolve; });
    return { ok: true, json: async () => ({ source: "live", models: [{ id: old ? "old-account-model" : "new-account-model", endpoints: [] }] }) };
  } });await flush();
  generation = 2;await h.api.loadAuth();await flush();
  releaseOld();await flush();
  assert.equal(h.nodes.get("live-models-body").children[0].children[0].textContent, "new-account-model");
  assert.equal(calls, 2);
});

test("filtering one historical source retains the other historical source options", async () => {
  const h = harness({ fetchFn: async url => url.includes("/usage") ? { ok: true, json: async () => ({ source: "local_usage_log",
    provider: url.includes("provider=retired_a") ? "retired_a" : "all", providers: url.includes("provider=retired_a") ? { retired_a: 1 } : { retired_a: 1, retired_b: 1 },
    total: { requests: 1 }, rows: [], model_count: 0 }) } : undefined });await flush();
  const selector = h.nodes.get("usage-provider");selector.value = "retired_a";selector.listeners.change();await flush();
  assert.ok(selector.children.some(option => option.value === "retired_b"));
});

test("a usage request keeps the selected purpose that belongs to its refresh key", async () => {
  const h = harness();
  await flush();
  const purpose = h.nodes.get("usage-purpose");
  purpose.value = "conversation";
  purpose.listeners.change();
  // Refresh starts in a microtask. Loading must use the captured variant.
  purpose.value = "compaction";
  await flush();
  assert.ok(h.requests.some(url => String(url).includes("purpose=conversation")));
  assert.ok(!h.requests.some(url => String(url).includes("purpose=compaction")));
});

test("localized phrase objects render cleanly without [object Object] in catalog details, failure rows, and usage details", async () => {
  const h = harness({
    language: true,
    fetchFn: async url => {
      if (url.startsWith("/_ccdx/status")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            name: "codex-copilot-dx",
            stream_performance: {
              recent_requests: [{
                request_id: "req-fail-1",
                at: "2026-10-01T10:00:00Z",
                model: "gpt-6.1-sol",
                application: "codex",
                failed: true,
                outcome: "failed",
                origin: "upstream_http",
                http_status: 503,
                code: "upstream_unavailable",
              }],
            },
            http_errors: {
              actionable_recent: [{
                request_id: "req-fail-1",
                at: "2026-10-01T10:00:00Z",
                model: "gpt-6.1-sol",
                application: "codex",
                origin: "upstream_http",
                http_status: 503,
                code: "upstream_unavailable",
              }],
              capability_recent: [],
            },
          }),
        };
      }
      if (url.includes("/models/")) {
        return {
          ok: true,
          json: async () => ({
            source: "live",
            upstream_host: "api.githubcopilot.com",
            models: [{ id: "gpt-6.1-sol", vendor: "openai", endpoints: ["/responses"] }],
            catalog_read: { source: "network", total: 1, claude: 0, gpt: 1, checked_at: "2026-10-01T10:00:00Z", local_cache_used: false, http_revalidation_requested: true, filtered: 0 },
          }),
        };
      }
      if (url.includes("/usage")) {
        return {
          ok: true,
          json: async () => ({
            source: "local_usage_log",
            total: { model: "TOTAL", requests: 2, input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            rows: [{ model: "gpt-6.1-sol", requests: 2, input_tokens: 100, output_tokens: 20, total_tokens: 120 }],
            model_count: 1,
          }),
        };
      }
    },
  });
  await flush();
  await flush();
  const collectText = root => !root ? "" : [root.textContent || "", ...Object.values(root.attributes || {}), ...Object.values(root.dataset || {}), ...(root.children || []).flatMap(collectText)].join(" ");
  for (const id of ["failures", "model-check-fields", "usage-body"]) {
    const node = h.nodes.get(id);
    assert.ok(node, `expected rendered node ${id}`);
    const text = collectText(node);
    assert.ok(text.trim().length > 0, `expected non-empty rendered content in ${id}`);
    assert.doesNotMatch(text, /\[object Object\]/, `${id} must not contain [object Object]: ${text}`);
  }
  const failureRow = h.nodes.get("failures").children[0];
  assert.equal(failureRow.children[0].getAttribute("data-i18n-field"), "time");
  assert.ok(failureRow.children[0].getAttribute("data-field"));
  assert.doesNotMatch(failureRow.children[0].getAttribute("data-field"), /\[object Object\]/);
});
