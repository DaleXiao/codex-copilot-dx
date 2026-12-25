import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { invokeAdapter } from "../test-support/adapter.mjs";

const script = readFileSync(new URL("../src/dashboard/flow.js", import.meta.url), "utf8");
test("flow assets use the same loopback-only management boundary", async () => {
  const local = await invokeAdapter({}, { url: "/flow.js", method: "GET", headers: { host: "127.0.0.1:2026" } });
  assert.equal(local.status, 200);assert.equal(local.text, script);
  assert.equal((await invokeAdapter({}, { url: "/flow.js", method: "GET", headers: { host: "evil.invalid" } })).status, 403);
});

function fixture() {
  const nodes = new Map(), timers = new Map(), listeners = new Map();let now = 0, hidden = false, measurements = 0;
  class Node {
    constructor(tag = "div") { this.tag = tag;this.children = [];this.dataset = {};this.style = new Map();this.style.setProperty = this.style.set;this.style.removeProperty = this.style.delete;this.attributes = {};this.events = {};this.textContent = ""; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(key, value) { this.events[key] = value; }
    append(...children) { for (const child of children) { child.remove();child.parent = this;this.children.push(child); } }
    replaceChildren(...children) { for (const child of [...this.children]) child.remove();this.append(...children); }
    insertBefore(child, target) { child.remove();child.parent = this;const index = this.children.indexOf(target);this.children.splice(index < 0 ? this.children.length : index, 0, child); }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);this.parent = null; }
    closest() { return hidden ? {} : null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get isConnected() { return Boolean(this.parent); }
    getBoundingClientRect() {
      measurements++;
      if (this === nodes.get("flow-network")) return { width: 800, height: 300, top: 0, left: 0, right: 800 };
      if (this === nodes.get("flow-hub")) return { width: 60, height: 60, top: 120, left: 370, right: 430 };
      const right = this.parent === nodes.get("flow-models") || this.parent?.parent === nodes.get("flow-models");
      return { width: 200, height: 40, top: 0, left: right ? 600 : 0, right: right ? 800 : 200 };
    }
  }
  const el = id => { if (!nodes.has(id)) nodes.set(id, new Node());return nodes.get(id); };
  const document = { visibilityState: "visible", documentElement: {}, getElementById: id => id === "status-icon" ? null : el(id), createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag), addEventListener: (key, fn) => listeners.set(key, fn) };
  const language = { format: (key, values) => `${key}${values && Object.keys(values).length ? JSON.stringify(values) : ""}`, set: (node, key, values) => { node.textContent = language.format(key, values); } };
  const context = { document, Date: { now: () => now }, setTimeout: (fn, ms) => { timers.set(fn, ms);return fn; }, clearTimeout: fn => timers.delete(fn),
    ccdxLanguage: language, ccdxIcons: { set: (node, key, kind, values) => language.set(node, key, values) },
    addEventListener: (key, fn) => listeners.set(key, fn), ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} } };
  runInNewContext(script, context);
  return { api: context.ccdxDashboardFlow, el, document, timers, listeners, measurements: () => measurements, hide: value => { hidden = value; }, advance: ms => { now += ms; } };
}
const row = (application, model, extra = {}) => ({ request_id: `${application}-${model}`, application, model, provider: "m365", upstream_attempts: 1, elapsed_ms: 1000, first_output_ms: null, ...extra });
const snapshot = rows => ({ stream_performance: { active_requests: rows, active_total: rows.length } });

test("Gemini work appears alongside existing clients without becoming unidentified",()=>{
  const f=fixture();f.api.update(snapshot([row("codex_app","gpt-test"),row("gemini_app","gemini-4-carbon",{provider:"github"})]));
  assert.equal(f.el("flow-apps").children.length,2);
  assert.equal(f.el("flow-apps").children[1].firstElementChild.firstElementChild.children[0].textContent,"flow_app_gemini_app");
});

test("elapsed updates reuse flow geometry and nodes without repeated layout reads", () => {
  const f = fixture(), records = [row("claude_app", "external-model", { first_output_ms: 10 })];
  f.api.update(snapshot(records));const measured = f.measurements(), node = f.el("flow-models").children[0];assert(measured > 0);
  for (let i = 0; i < 20; i++) f.api.update(snapshot(records.map(record => ({ ...record, elapsed_ms: 2000 + i }))));
  assert.equal(f.measurements(), measured);assert.equal(f.el("flow-models").children[0], node);
});

test("flow groups concurrent work, selects only names and keeps the exact total outside filters", () => {
  const f = fixture(), records = [row("codex_app", "gpt-test", { first_output_ms: 2, previous_request: { outcome: "completed", elapsed_ms: 2100 } }), row("claude_code", "claude-test", { upstream_attempts: 2 }), row("claude_app", "claude-other")];
  f.api.update(snapshot(records));
  assert.equal(f.el("request-flow").dataset.state, "active");
  assert.equal(f.el("flow-apps").children.length, 3);
  const choice = f.el("flow-apps").children[0].firstElementChild.firstElementChild.children[0];choice.events.click();
  assert.equal(choice.attributes["aria-pressed"], "true");assert.equal(choice.children.length, 0);
  assert.match(f.el("flow-state").textContent, /"count":3/);
  assert.equal(f.el("flow-active-body").children.length, 1);
  const first = f.el("flow-active-body").children[0];
  assert.equal(first.children[3].firstElementChild.textContent, "flow_responding");
  assert.match(first.children[3].lastElementChild.textContent, /flow_previous_result.*completed/);
  assert.equal(first.children[4].textContent, "1.0 s");
  f.el("flow-clear").events.click();assert.equal(f.el("flow-active-body").children.length, 3);
  assert.equal(f.el("flow-active-body").children[1].children[3].firstElementChild.textContent, "flow_retrying");
  records[0].terminal_outcome = "failed";f.api.update(snapshot(records));
  assert.equal(f.el("flow-active-body").children[0].children[3].firstElementChild.textContent, "flow_finishing");
  f.api.update(snapshot([]));assert.equal(f.el("request-flow").dataset.state, "idle");
  assert.equal(f.el("flow-apps").children[0].firstElementChild.children[1].hidden, true);
  f.api.update({ stream_performance: { active_requests: [records[0]], active_total: 65 } });
  assert.match(f.el("flow-apps").children[0].firstElementChild.children[1].textContent, /flow_count_lower.*"count":"1"/);
  assert.equal(f.el("flow-apps").children[0].firstElementChild.children[1].hidden, false);
  f.api.update({ stream_performance: { active_requests: [], active_total: 64 } });
  assert.equal(f.el("request-flow").dataset.state, "active");
  assert.equal(f.el("flow-apps").children[0].firstElementChild.children[1].textContent, "—");
});

test("single observations hide counts; a shared route names the concurrent count without changing totals", () => {
  const f = fixture(), records = [row("codex", "gpt-test"), row("codex", "gpt-test", { request_id: "second", first_output_ms: 2 })];
  f.api.update(snapshot(records));
  const node = f.el("flow-apps").children[0].firstElementChild;
  const [text, count] = node.children;
  const [title, note] = text.children;
  assert.equal(title.textContent, "flow_app_codex");
  assert.equal(count.hidden, false);assert.match(count.textContent, /flow_count.*"count":"2"/);
  assert.equal(title.children.length, 0);
  f.api.update(snapshot([records[1]]));
  assert.equal(count.hidden, true);assert.match(note.textContent, /^flow_responding/);
  f.api.unavailable();assert.equal(count.hidden, false);assert.equal(count.textContent, "—");
});

test("stale, malformed and hidden flow never invent idle or replay work", () => {
  const f = fixture();f.api.update(snapshot([row("claude", "<script>literal</script>")]));
  assert.ok(f.el("flow-models").children.some(node => node.firstElementChild.firstElementChild.children[1]?.textContent === "<script>literal</script>"));
  f.document.visibilityState = "hidden";f.listeners.get("visibilitychange")();
  assert.equal(f.el("request-flow").dataset.paused, "true");
  f.advance(7000);f.document.visibilityState = "visible";f.listeners.get("pageshow")();
  assert.equal(f.el("request-flow").dataset.state, "unknown");
  f.api.update({ stream_performance: { active_total: "0", active_requests: [] } });
  assert.equal(f.el("request-flow").dataset.state, "unknown");
  f.api.update(snapshot([]));assert.equal(f.el("request-flow").dataset.state, "idle");
  f.hide(true);f.api.visibilityChanged();assert.equal(f.el("request-flow").dataset.paused, "true");
  f.api.unavailable();assert.equal(f.timers.size, 0);
});


test("flow phase changes preserve wire nodes; hidden pages do not redraw", () => {
  const f = fixture(), active = row("codex_app", "gpt-test");
  f.api.update(snapshot([active]));
  const wire = f.el("flow-wires").children[0];
  assert.ok(wire);assert.match(wire.attributes.class, /flow-waiting/);
  f.api.update(snapshot([{ ...active, first_output_ms: 2 }]));
  assert.equal(f.el("flow-wires").children[0], wire);assert.match(wire.attributes.class, /flow-streaming/);assert.equal(f.el("flow-wires").children.filter(x => x.tag === "circle").length, 0);
  const copy = f.el("flow-active-wires").children[0];assert.ok(copy);assert.equal(copy.attributes.d, wire.attributes.d);assert.match(wire.attributes.class, /flow-split/);
  f.api.update(snapshot([{ ...active, first_output_ms: 3 }]));assert.equal(f.el("flow-active-wires").children[0], copy);
  f.document.visibilityState = "hidden";f.api.update(snapshot([]));assert.equal(f.el("flow-wires").children[0], wire);
  f.document.visibilityState = "visible";f.api.visibilityChanged();assert.equal(f.el("flow-active-wires").children.length, 0);assert.equal(f.el("flow-active-wires").attributes.hidden, "");
});

test("queued metadata is pending rather than a misidentified model, then resolves to the actual model",()=>{
  const f=fixture(),pending=row("gemini_app","other",{provider:"unknown",phase:"received",upstream_attempts:0});
  f.api.update(snapshot([pending]));const model=f.el("flow-models").children[0].firstElementChild.firstElementChild;
  assert.equal(model.children[1].textContent,"flow_model_pending");assert.equal(model.children[0].textContent,"flow_source_pending");
  assert.equal(model.children[2].textContent,'flow_preparing{"count":0}');assert.equal(f.el("flow-apps").children[0].firstElementChild.firstElementChild.lastElementChild.textContent,'flow_preparing{"count":0}');
  f.api.update(snapshot([{...pending,model:"gemini-4-carbon",provider:"github",phase:"upstream_connection",upstream_attempts:1}]));
  assert.equal(f.el("flow-models").children[0].firstElementChild.firstElementChild.children[1].textContent,"gemini-4-carbon");assert.equal(f.el("flow-models").children[0].firstElementChild.firstElementChild.children[0].textContent,"GitHub Copilot");
  f.api.update(snapshot([pending]));f.api.update(snapshot([]));assert.equal(f.el("flow-models").children.length,0,"Idle state does not retain a pending placeholder as a real model");
});
test("unknown metadata after dispatch remains unknown",()=>{
  const f=fixture();f.api.update(snapshot([row("gemini_app","other",{provider:"unknown",phase:"upstream_connection",upstream_attempts:1})]));
  assert.equal(f.el("flow-models").children[0].firstElementChild.firstElementChild.children[1].textContent,"flow_model_unknown");assert.equal(f.el("flow-models").children[0].firstElementChild.firstElementChild.children[0].textContent,"flow_source_unknown");
});
test("failed pre-resolve placeholders clear on idle while normal resolved models remain",()=>{
  const f=fixture();
  const real=row("claude_app","claude-opus-4-6",{provider:"m365",phase:"upstream_stream",upstream_attempts:1});
  const failedUnknown=row("claude_app","other",{request_id:"fail-1",provider:"unknown",phase:"body",upstream_attempts:0,terminal_outcome:"failed"});
  const failedConnections=row("claude","ccdx/claude-compatible-1",{request_id:"fail-2",provider:"connections",phase:"body",upstream_attempts:0,terminal_outcome:"failed"});
  f.api.update(snapshot([real,failedUnknown,failedConnections]));
  assert.equal(f.el("flow-models").children.length,3,"Active view keeps live rows");
  f.api.update(snapshot([]));
  assert.equal(f.el("flow-models").children.length,1,"Idle clears failed unresolved placeholders without dropping real models");
  assert.equal(f.el("flow-models").children[0].firstElementChild.firstElementChild.children[1].textContent,"claude-opus-4-6");
  f.api.update(snapshot([failedUnknown]));
  f.api.update(snapshot([]));
  assert.equal(f.el("flow-models").children.length,0,"Idle clears standalone failed pre-resolve placeholder");
});
