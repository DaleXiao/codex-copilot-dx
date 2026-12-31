import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import Ajv from "ajv";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { CCUI_UI_BYTES, ccuiUiSchema, validateCcuiUi } from "../src/ccui/ui.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const slider = { id: "quantity", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 };
const metric = { id: "total", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "quantity" }, { ref: "price" }] } };
const findAll = (root, predicate) => !root ? [] : [...(predicate(root) ? [root] : []), ...(root.children || []).flatMap(child => findAll(child, predicate))];
const findId = (root, id) => findAll(root, node => node.id === id)[0];
const hostError = (harness, request) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "denied" } });

function fence(job, raw) { return `\`\`\`ccui ${job}\n${JSON.stringify(raw)}\n\`\`\`\n`; }
function publish(projection, job, raw) { return projection.event("response.output_text.delta", { delta: fence(job, raw) }); }
function publishRaw(projection, job, raw, split) {
  const frame = `\`\`\`ccui ${job}\n${raw}\n\`\`\`\n`;
  const chunks = split === undefined ? [frame] : [frame.slice(0, split), frame.slice(split)];
  for (const delta of chunks) projection.event("response.output_text.delta", { delta });
}
function sizedStateRecord(target, emoji = false) {
  const entries = Array.from({ length: 43 }, (_, index) => [`k${index}`, ""]);
  if (emoji) entries[0][1] = "🙂";
  let remaining = target - Buffer.byteLength(JSON.stringify({ state: Object.fromEntries(entries) }));
  for (const entry of entries) {
    const count = Math.min(900 - entry[1].length, Math.floor(remaining / 3));
    if (count > 0) { entry[1] += "界".repeat(count);remaining -= count * 3; }
  }
  if (remaining > 0) { entries.at(-1)[1] += "x".repeat(remaining);remaining = 0; }
  const raw = JSON.stringify({ state: Object.fromEntries(entries) });
  assert.equal(Buffer.byteLength(raw), target);
  return raw;
}
async function mcp(handler, method, params) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, { method: "POST", url: CCUI_MCP_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:2026", "content-type": "application/json" } });
  const response = await invokeAdapterRequest({}, req, handler);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

function createPanelHarness(html, { locale = "en-US" } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  let activeElement = null;
  const makeElement = (tag, id = "") => {
    const attributes = new Map(), classes = new Set();
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false,
      textContent: "", value: "", min: "", max: "", step: "", children: [], parentNode: null,
      listeners: new Map(), style: { setProperty(name, value) { this[name] = value; } },
      classList: { add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); } },
      append(...nodes) { for (const node of nodes) { node.parentNode = this;this.children.push(node); } },
      insertBefore(node, reference) {
        if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(item => item !== node);
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index < 0) this.children.push(node);else this.children.splice(index, 0, node);
        node.parentNode = this;
      },
      replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null;this.children = [];this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this);this.parentNode = null; },
      contains(node) { return node === this || this.children.some(child => child.contains?.(node)); },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      hasAttribute(name) { return attributes.has(name); },
      removeAttribute(name) { attributes.delete(name); },
      focus() { activeElement = this; },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? [];list.push(fn);this.listeners.set(type, list); },
      dispatch(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); },
      getBoundingClientRect() { return { width: 320, height: 120 }; },
    };
    if (tag === "input") Object.defineProperty(el, "valueAsNumber", { get() { return el.value === "" ? NaN : Number(el.value); } });
    return el;
  };
  const elements = new Map([
    ["title", makeElement("h2", "title")], ["live-badge", makeElement("span", "live-badge")],
    ["range-editor", Object.assign(makeElement("div", "range-editor"), { hidden: true })], ["range-label", makeElement("label", "range-label")],
    ["range-value", makeElement("output", "range-value")], ["range-input", Object.assign(makeElement("input", "range-input"), { disabled: true })],
    ["range-min", makeElement("span", "range-min")], ["range-max", makeElement("span", "range-max")],
    ["calculation", Object.assign(makeElement("div", "calculation"), { hidden: true })], ["calc-label", makeElement("span", "calc-label")],
    ["calc-value", makeElement("strong", "calc-value")], ["rows", makeElement("dl", "rows")], ["status", makeElement("small", "status")],
    ["ui-root", Object.assign(makeElement("div", "ui-root"), { hidden: true })], ["ui-notice", Object.assign(makeElement("small", "ui-notice"), { hidden: true })],
    ["ui-share-confirm", Object.assign(makeElement("div", "ui-share-confirm"), { hidden: true })], ["ui-share-label", makeElement("label", "ui-share-label")],
    ["ui-share-text", makeElement("textarea", "ui-share-text")], ["ui-share-send", makeElement("button", "ui-share-send")], ["ui-share-cancel", makeElement("button", "ui-share-cancel")],
  ]);
  const main = makeElement("main"), windowListeners = new Map(), sent = [], timers = new Set(), scheduled = new Map();
  const parent = { postMessage(msg) { sent.push(msg); } };
  const context = vm.createContext({
    Intl: { ...Intl, NumberFormat: function NumberFormat(locales, options) { return new Intl.NumberFormat(locales ?? locale, options); } },
    navigator: { language: locale },
    document: { documentElement: { lang: "en", scrollWidth: 320 }, get activeElement() { return activeElement; }, getElementById: id => elements.get(id) ?? null,
      querySelector: selector => selector === "main" ? main : null, createElement: tag => makeElement(tag), createElementNS: (_namespace, tag) => makeElement(tag) },
    parent, ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? [];list.push(fn);windowListeners.set(type, list); },
    setTimeout(fn, ms) { const id = globalThis.setTimeout(() => { timers.delete(id);scheduled.delete(id);fn(); }, ms);timers.add(id);scheduled.set(id, { fn, ms });return id; },
    clearTimeout(id) { timers.delete(id);scheduled.delete(id);globalThis.clearTimeout(id); },
  });
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { apply, createRangeGrid, decimalPlaces, formatNumber, formatControlValue, normalizeControlValue, multiplyDecimal, uiSaveState, uiSetState, uiAction, uiShareText, getRevision() { return revision; }, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; }, getAllowed() { return [...(uiAllowedKeys || [])]; }, setStepDecimals(v) { stepDecimals = v; } };`, context);
  return {
    elements, sent, api: context.__ccuiTest,
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) { for (const [id, timer] of scheduled) if (timer.ms === ms) { globalThis.clearTimeout(id);timers.delete(id);scheduled.delete(id);timer.fn(); } },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id);timers.clear();scheduled.clear(); },
  };
}

async function panelHtml() {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try { return (await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" })).contents[0].text; }
  finally { handler.cleanup?.(); }
}

async function mountDynamic(html, data) {
  const harness = createPanelHarness(html), init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });await Promise.resolve();
  return harness;
}

const hostReply = (harness, request, data) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });
const hostCall = (harness, name) => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name).at(-1);
const settle = () => new Promise(resolve => setImmediate(resolve));
const preview = (harness, args) => harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-input-partial", params: { arguments: args } });
async function previewHarness(html) {
  const harness = createPanelHarness(html), init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });await settle();return harness;
}

test("CCUI validates composable nodes and safe linked expressions", () => {
  const schema = new Ajv({ strict: false }).compile(ccuiUiSchema);
  assert.equal(schema([slider, metric]), true);
  const validated = validateCcuiUi([
    { id: "layout", type: "grid", columns: 2, children: [slider, metric] },
    { id: "plus", type: "button", label: "Add", action: { set: { quantity: { op: "add", args: [{ ref: "quantity" }, 1] } } } },
    { id: "chart", type: "chart", kind: "line", labels: ["A", "B"], series: [{ label: "Sales", values: [1, { ref: "quantity" }] }] },
    { id: "table", type: "table", columns: [{ key: "name", label: "Name" }], rows: [{ name: "Example" }] },
    { id: "diagram", type: "diagram", nodes: [{ id: "a", label: "A", x: 10, y: 10 }], edges: [] },
    { id: "details", type: "accordion", title: "Details", open: false, children: [] },
  ]);
  assert.deepEqual([...validated.keys], ["quantity", "price", "details"]);
  assert.equal(validated.nodes[0].children[0].type, "slider");
  assert.equal(validated.nodes.at(-1).type, "accordion");
  assert.deepEqual(validated.nodes[1].action.set.quantity, { op: "add", args: [{ ref: "quantity" }, 1] });
  assert.throws(() => validateCcuiUi([{ ...slider, onclick: "alert(1)" }]), /unsupported field/i);
  assert.throws(() => validateCcuiUi([slider, slider]), /unique/i);
  assert.throws(() => validateCcuiUi([{ id: "bad", type: "metric", value: { op: "eval", args: [] } }]), /not supported/i);
  assert.throws(() => validateCcuiUi([{ id: "bad", type: "image", src: "https://example.test/a.png" }]), /embedded/i);
  assert.throws(() => validateCcuiUi([{ id: "bad", type: "slider", key: "constructor", label: "Bad", min: 0, max: 1, step: 1 }]), /reserved/i);
});

test("CCUI dynamic panels preserve stable IDs, patch state, and retain user choices", () => {
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Quote", ui: [slider, metric], state: { price: 5 } });
  assert.deepEqual(panel.state, { quantity: 2, price: 5 });
  const projection = panels.projection({ sourceScope: "source", sessionId: "session" });
  assert.equal(publish(projection, panel.job, { state: { price: 6 } }).delta, "");
  assert.deepEqual(panels.read(panel.job, 0).state, { quantity: 2, price: 6 });
  assert.equal(publish(projection, panel.job, { patch: { id: "quantity", set: { max: 20 } } }).delta, "");
  assert.equal(panels.read(panel.job, 0).ui[0].max, 20);
  assert.deepEqual(panels.saveState(panel.job, { quantity: 7 }), { status: "live", revision: 3 });
  assert.deepEqual(panels.read(panel.job, 2).state, { quantity: 7, price: 6 });
  assert.throws(() => panels.saveState(panel.job, { unknown: 1 }), /not declared/i);
  projection.finish("complete");
  assert.equal(panels.read(panel.job, 3).status, "complete");
  assert.deepEqual(panels.saveState(panel.job, { quantity: 8 }), { status: "complete", revision: 4 });
  const accordion = panels.open({ title: "Details", ui: [{ id: "details", type: "accordion", title: "Details", open: false, children: [] }] });
  assert.deepEqual(accordion.state, { details: false });
  assert.deepEqual(panels.saveState(accordion.job, { details: true }), { status: "live", revision: 1 });
  const defaults = panels.open({ title: "Defaults", ui: [{ ...slider, value: undefined }, { id: "choice", type: "select", label: "Choice", key: "choice", options: ["A", "B"] }] });
  assert.deepEqual(defaults.state, { quantity: 1, choice: "A" });
});

test("CCUI dynamic fences can exceed the legacy record cap without changing legacy limits", () => {
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Streamed" });
  const projection = panels.projection();
  const nodes = Array.from({ length: 4 }, (_, index) => ({ id: `text${index}`, type: "text", text: "x".repeat(700) }));
  assert.ok(JSON.stringify({ ui: nodes }).length > 2048);
  publish(projection, panel.job, { ui: nodes });
  assert.equal(panels.read(panel.job, 0).ui.length, 4);
  const legacy = panels.open({ title: "Legacy" });
  const legacyProjection = panels.projection();
  publish(legacyProjection, legacy.job, { key: "a", label: "x".repeat(2100), value: 1 });
  assert.equal(panels.read(legacy.job, 0).ignored, 1);
  assert.deepEqual(panels.read(legacy.job, 0).patches, []);
});

test("CCUI rejects a dynamic record atomically when any part is invalid", () => {
  const panels = createCcuiPanels();
  const original = [{ id: "title", type: "heading", text: "Original" }, slider];
  const panel = panels.open({ title: "Atomic", ui: original, state: { price: 10 } });
  const projection = panels.projection();
  publish(projection, panel.job, { state: { price: 19 } });
  const before = panels.read(panel.job, 0);
  assert.equal(before.revision, 1);
  publish(projection, panel.job, {
    ui: [{ id: "title", type: "heading", text: "Rejected" }, { id: "extra", type: "input", key: "extra", label: "Extra", value: "x" }],
    patch: { id: "missing", set: { text: "invalid" } },
    state: { price: 20 },
  });
  const refreshed = panels.read(panel.job, 0);
  assert.deepEqual(refreshed.ui, before.ui);
  assert.deepEqual(refreshed.state, before.state);
  assert.equal(refreshed.revision, before.revision);
  assert.equal(refreshed.ignored, 1);
  assert.equal(panels.read(panel.job, 1).ui, undefined);
  assert.throws(() => panels.saveState(panel.job, { extra: "x" }), /not declared/i);
  publish(projection, panel.job, { patch: { id: "title", set: { text: "Accepted" } } });
  const accepted = panels.read(panel.job, 1);
  assert.equal(accepted.revision, 2);
  assert.equal(accepted.ui[0].text, "Accepted");
  assert.equal(accepted.ignored, 1);
});

test("CCUI renders all eight chart series with a readable legend", async () => {
  const html = await panelHtml();
  const chart = { id: "chart", type: "chart", kind: "line", labels: ["A", "B"], series: Array.from({ length: 8 }, (_, index) => ({ label: `S${index + 1}`, values: [index + 1, index + 2] })) };
  const harness = await mountDynamic(html, { job: "00000000-0000-0000-0000-000000000101", title: "Chart", ui: [chart] });
  try {
    const root = harness.elements.get("ui-root");
    const legend = findAll(root, node => /^S[1-8]$/.test(node.textContent)).map(node => node.textContent);
    assert.deepEqual(legend, ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]);
    assert.ok(findAll(root, node => node.className === "ui-chart-legend").length);
    assert.equal(findAll(root, node => node.getAttribute("class") === "ui-chart-key").length, 8);
    assert.equal(findAll(root, node => node.getAttribute("class") === "ui-series").length, 8);
    assert.match(html, /\.ui-chart-legend[^}]*flex-wrap:\s*wrap/);
  } finally { harness.cleanup(); }
  const bar = await mountDynamic(html, { job: "00000000-0000-0000-0000-000000000102", title: "Bars", ui: [{ ...chart, kind: "bar" }] });
  try {
    const root = bar.elements.get("ui-root");
    assert.equal(findAll(root, node => node.getAttribute("class") === "ui-chart-key").length, 8);
    assert.equal(findAll(root, node => node.tagName === "RECT" && node.parentNode?.tagName === "G" && node.getAttribute("fill")?.startsWith("var(--ui-series-")).length, 16);
  } finally { bar.cleanup(); }
});

test("CCUI slider values normalize once for display, expressions, save, and refresh", async () => {
  const range = { ...slider, min: 1, max: 10, step: 3, value: 5 };
  const doubled = { id: "double", type: "metric", label: "Double", value: { op: "multiply", args: [{ ref: "quantity" }, 2] } };
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Range", ui: [range, doubled], state: { quantity: 5 } });
  assert.equal(panel.ui[0].value, 4);
  assert.equal(panel.state.quantity, 4);
  const harness = await mountDynamic(await panelHtml(), panel);
  try {
    const root = harness.elements.get("ui-root"), field = findId(root, "ccui-ui-quantity");
    assert.equal(field.value, "4");
    assert.equal(findAll(root, node => node.className === "ui-metric-value")[0].textContent, "8");
    field.value = "5";field.dispatch("input");
    harness.api.uiSaveState();
    const save = hostCall(harness, "save_state");
    assert.deepEqual({ ...save.params.arguments.state }, { quantity: 4 });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.equal(panels.read(panel.job, 0).state.quantity, 4);
  } finally { harness.cleanup(); }
});

test("CCUI retains streamed state before a component binds it and only advances applied reads", async () => {
  const panels = createCcuiPanels(), panel = panels.open({ title: "Pending", ui: [] });
  const projection = panels.projection();
  publish(projection, panel.job, { state: { price: 19 } });
  const harness = await mountDynamic(await panelHtml(), panel);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(panel.job, 0));
    await settle();
    assert.equal(harness.api.getState().price, 19);
    publish(projection, panel.job, { ui: [{ id: "price", type: "metric", label: "Price", value: { ref: "price" } }] });
    harness.advanceTimers(300);await settle();
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(panel.job, 1));
    await settle();
    assert.equal(findAll(harness.elements.get("ui-root"), node => node.className === "ui-metric-value")[0].textContent, "19");
    harness.advanceTimers(300);await settle();
    const empty = hostCall(harness, "read_updates");
    hostReply(harness, empty, { patches: [], status: "live", revision: 99 });
    await settle();
    assert.equal(harness.api.getRevision(), 2);
  } finally { harness.cleanup(); }
  const pending = await previewHarness(await panelHtml());
  try {
    preview(pending, { title: "Empty", ui: [], state: { price: 19 } });
    preview(pending, { title: "Bound", ui: [{ id: "price", type: "metric", label: "Price", value: { ref: "price" } }] });
    assert.equal(findAll(pending.elements.get("ui-root"), node => node.className === "ui-metric-value")[0].textContent, "19");
  } finally { pending.cleanup(); }
});

test("CCUI replaces valueless layout keys and saves the new slider across a remount", async () => {
  const refs = Array.from({ length: 64 }, (_, index) => ({ id: `old${index}`, type: "metric", label: `Old ${index}`, value: { ref: `k${index}` } }));
  const panels = createCcuiPanels(), panel = panels.open({ title: "Keys", ui: refs });
  const projection = panels.projection(), html = await panelHtml();
  const harness = await mountDynamic(html, panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));await settle();
    assert.equal(harness.api.getAllowed().length, 64);
    publish(projection, panel.job, { ui: [slider], state: { quantity: 6 } });
    assert.equal(panels.read(panel.job, 0).state.quantity, 6);
    harness.advanceTimers(300);await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));await settle();
    assert.deepEqual([...harness.api.getAllowed()], ["quantity"]);
    const field = findId(harness.elements.get("ui-root"), "ccui-ui-quantity");
    assert.equal(field.value, "6");
    field.value = "7";field.dispatch("input");harness.api.uiSaveState();
    const save = hostCall(harness, "save_state");
    assert.ok(save);
    assert.deepEqual({ ...save.params.arguments.state }, { quantity: 7 });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));await settle();
    assert.equal(panels.read(panel.job, 0).state.quantity, 7);
    assert.deepEqual([...harness.api.getDirty()], []);
  } finally { harness.cleanup(); }
  const refresh = await mountDynamic(html, panel);
  try {
    const read = hostCall(refresh, "read_updates");
    hostReply(refresh, read, panels.read(panel.job, read.params.arguments.since));await settle();
    assert.equal(findId(refresh.elements.get("ui-root"), "ccui-ui-quantity").value, "7");
  } finally { refresh.cleanup(); }
});

test("CCUI preserves a backend-backed dirty choice when its old control leaves the layout", async () => {
  const panels = createCcuiPanels(), panel = panels.open({ title: "Dirty layout", ui: [slider] });
  const projection = panels.projection(), harness = await mountDynamic(await panelHtml(), panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));await settle();
    harness.api.uiSetState("quantity", 7);
    publish(projection, panel.job, { ui: [{ id: "title", type: "heading", text: "Changed" }] });
    harness.advanceTimers(300);await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));await settle();
    assert.equal(harness.api.getState().quantity, 7);
    harness.api.uiSaveState();
    const save = hostCall(harness, "save_state");
    assert.deepEqual({ ...save.params.arguments.state }, { quantity: 7 });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));await settle();
    assert.equal(panels.read(panel.job, 0).state.quantity, 7);
  } finally { harness.cleanup(); }
});

test("CCUI does not keep a local-only key in the backend layout budget", async () => {
  const input = { id: "temporary", type: "input", key: "temporary", label: "Temporary" };
  const refs = Array.from({ length: 64 }, (_, index) => ({ id: `ref${index}`, type: "metric", label: `Ref ${index}`, value: { ref: `k${index}` } }));
  const panels = createCcuiPanels(), panel = panels.open({ title: "Local only", ui: [input] });
  const projection = panels.projection(), harness = await mountDynamic(await panelHtml(), panel);
  try {
    const first = hostCall(harness, "read_updates");
    hostReply(harness, first, panels.read(panel.job, first.params.arguments.since));await settle();
    harness.api.uiSetState("temporary", "local");
    publish(projection, panel.job, { ui: refs });
    assert.equal(panels.read(panel.job, 0).ignored, undefined);
    harness.advanceTimers(300);await settle();
    const update = hostCall(harness, "read_updates");
    hostReply(harness, update, panels.read(panel.job, update.params.arguments.since));await settle();
    assert.equal(harness.api.getAllowed().length, 64);
    assert.equal(harness.api.getAllowed().includes("temporary"), false);
    assert.equal(harness.api.getState().temporary, "local");
    harness.api.uiSaveState();assert.equal(hostCall(harness, "save_state"), undefined);
    publish(projection, panel.job, { state: { k63: 9 } });
    harness.advanceTimers(300);await settle();
    const state = hostCall(harness, "read_updates");
    hostReply(harness, state, panels.read(panel.job, state.params.arguments.since));await settle();
    assert.equal(harness.api.getState().k63, 9);
  } finally { harness.cleanup(); }
});

test("CCUI keeps a dirty user edit when a same-name model metric arrives", async () => {
  const harness = await mountDynamic(await panelHtml(), { job: "00000000-0000-0000-0000-000000000201", title: "Dirty", ui: [slider], state: { quantity: 2 } });
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();
    harness.api.uiSetState("quantity", 7);
    harness.api.apply({ revision: 1, key: "quantity", label: "Quantity", value: 3 });
    assert.equal(harness.api.getState().quantity, 7);
    harness.advanceTimers(300);await settle();
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [{ revision: 1, key: "quantity", label: "Quantity", value: 3 }], status: "live", revision: 1 });
    await settle();
    assert.equal(harness.api.getRevision(), 0);
    harness.api.uiSaveState();
    assert.deepEqual({ ...hostCall(harness, "save_state").params.arguments.state }, { quantity: 7 });
  } finally { harness.cleanup(); }
});

test("CCUI preview rejects invalid nested chart and table data without changing state", async () => {
  const harness = await previewHarness(await panelHtml());
  const good = [{ id: "good", type: "heading", text: "Good" }];
  const chart = { id: "chart", type: "chart", kind: "line", labels: ["A"] };
  const table = { id: "table", type: "table", columns: [{ key: "name", label: "Name" }], rows: [] };
  const invalid = [
    { ...chart, data: [null] },
    { ...chart, series: [{ label: "S", values: [{ op: "multiply", args: [2] }] }] },
    { ...table, rows: [null] },
    { ...table, rows: [{ unknown: 1 }] },
    { ...table, columns: [{ key: "name", label: "Name" }, { key: "name", label: "Duplicate" }] },
  ];
  try {
    for (const node of invalid) {
      assert.throws(() => validateCcuiUi([node]));
      preview(harness, { title: "Good", ui: good, state: { price: 10 } });
      preview(harness, { title: "Invalid", ui: [node], state: { price: 19 } });
      assert.equal(harness.elements.get("ui-root").children[0].textContent, "Good");
      assert.equal(harness.api.getState().price, 10);
    }
    preview(harness, { title: "Valid", ui: [{ ...chart, data: [{ label: "A", value: 2 }] }], state: { price: 19 } });
    assert.equal(harness.api.getState().price, 19);
  } finally { harness.cleanup(); }
});

test("CCUI enforces legal state keys for open, streamed layouts, metrics, and saves", () => {
  const panels = createCcuiPanels();
  const legal = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`k${index}`, index]));
  assert.equal(Object.keys(panels.open({ title: "Legal", ui: [], state: legal }).state).length, 64);
  const refs = Array.from({ length: 64 }, (_, index) => ({ id: `m${index}`, type: "metric", label: `M${index}`, value: { ref: `k${index}` } }));
  const accordion = { id: "details", type: "accordion", title: "Details", open: false, children: [] };
  assert.equal(panels.open({ title: "Open legal", ui: refs }).ui.length, 64);
  assert.throws(() => panels.open({ title: "Open", ui: [...refs, accordion] }), /64/i);
  const panel = panels.open({ title: "Stream", ui: [] });
  const projection = panels.projection();
  publish(projection, panel.job, { ui: [...refs, accordion] });
  assert.equal(panels.read(panel.job, 0).revision, 0);
  assert.equal(panels.read(panel.job, 0).ignored, 1);
  publish(projection, panel.job, { ui: refs });
  assert.equal(panels.read(panel.job, 0).revision, 1);
  assert.equal(panels.read(panel.job, 0).ui.length, 64);
  for (const key of ["Constructor", "constructor", "CONSTRUCTOR"]) publish(projection, panel.job, { key, label: key, value: 1 });
  const read = panels.read(panel.job, 0);
  assert.equal(read.patches.length, 3);
  assert.deepEqual(read.state, {});
  assert.throws(() => panels.saveState(panel.job, { Constructor: 1 }), /reserved/i);
  const empty = panels.open({ title: "Empty", ui: [] });
  const emptyProjection = panels.projection();
  publish(emptyProjection, empty.job, { state: { first: 1 } });
  publish(emptyProjection, empty.job, { state: { second: 2 } });
  assert.deepEqual(panels.read(empty.job, 0).state, { first: 1, second: 2 });
  assert.equal(panels.read(empty.job, 0).revision, 2);
});

test("CCUI keeps reserved legacy metric rows visible without admitting them to dynamic state", async () => {
  const harness = await mountDynamic(await panelHtml(), { job: "00000000-0000-0000-0000-000000000206", title: "Legacy" });
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [{ revision: 1, key: "Constructor", label: "Legacy", value: 3 }], status: "complete" });
    await settle();
    const row = harness.elements.get("rows").children[0];
    assert.equal(harness.elements.get("rows").hidden, false);
    assert.equal(row.children[0].textContent, "Legacy");assert.equal(row.children[1].textContent, "3");
    assert.equal(Object.hasOwn(harness.api.getState(), "Constructor"), false);
  } finally { harness.cleanup(); }
});

test("CCUI streamed records use UTF-8 bytes across chunks and preserve revision on overflow", () => {
  for (const target of [CCUI_UI_BYTES, CCUI_UI_BYTES + 1, 42481]) {
    const declared = Object.fromEntries(Array.from({ length: 43 }, (_, index) => [`k${index}`, ""]));
    const panels = createCcuiPanels(), panel = panels.open({ title: "Bytes", ui: [], state: { original: 1, ...declared } });
    const projection = panels.projection(), raw = sizedStateRecord(target, true);
    const split = raw.indexOf("🙂") + 1 + `\`\`\`ccui ${panel.job}\n`.length;
    publishRaw(projection, panel.job, raw, split);
    const read = panels.read(panel.job, 0);
    if (target === CCUI_UI_BYTES) { assert.equal(read.revision, 1);assert.equal(read.state.k0.startsWith("🙂"), true); }
    else { assert.equal(read.revision, 0);assert.equal(read.ignored, 1);assert.equal(read.state.original, 1);assert.equal(read.state.k0, ""); }
  }
  const declared = Object.fromEntries(Array.from({ length: 43 }, (_, index) => [`k${index}`, ""]));
  const panels = createCcuiPanels(), panel = panels.open({ title: "Legacy bytes", ui: [], state: { original: 1, ...declared } });
  const projection = panels.projection(), prefix = `"job":"${panel.job}",`;
  const raw = `{"job":"${panel.job}",${sizedStateRecord(CCUI_UI_BYTES + 1 - Buffer.byteLength(prefix), true).slice(1)}`;
  assert.equal(Buffer.byteLength(raw), CCUI_UI_BYTES + 1);
  const frame = `\`\`\`ccui\n${raw}\n\`\`\`\n`, split = frame.indexOf("🙂") + 1;
  for (const delta of [frame.slice(0, split), frame.slice(split, -10), frame.slice(-10)]) assert.equal(projection.event("response.output_text.delta", { delta }).delta, "");
  const read = panels.read(panel.job, 0);
  assert.equal(read.revision, 0);assert.equal(read.ignored, 1);assert.equal(read.state.original, 1);
});

test("CCUI save failures retain dirty choices and show a visible notice", async () => {
  for (const status of ["expired", "unavailable"]) {
    const harness = await mountDynamic(await panelHtml(), { job: "00000000-0000-0000-0000-000000000202", title: "Save", ui: [slider], state: { quantity: 2 } });
    try {
      hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "complete", revision: 0 });
      await settle();
      harness.api.uiSetState("quantity", 7);harness.api.uiSaveState();
      const save = hostCall(harness, "save_state");
      hostReply(harness, save, { status, revision: 99 });
      await settle();
      assert.deepEqual([...harness.api.getDirty()], ["quantity"]);
      assert.equal(harness.api.getState().quantity, 7);
      assert.equal(harness.elements.get("ui-notice").hidden, false);
      assert.match(harness.elements.get("ui-notice").textContent, /save|保存/i);
    } finally { harness.cleanup(); }
  }
});

test("CCUI share fallback prioritizes the selected thirteenth option and asks before truncation", async () => {
  const state = Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`k${index}`, false]));
  const harness = await mountDynamic(await panelHtml(), { job: "00000000-0000-0000-0000-000000000203", title: "Share", ui: [], state });
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "complete", revision: 0 });await settle();
    harness.api.uiSetState("k12", true);
    const sharing = harness.api.uiAction({ share: true });
    const direct = harness.sent.find(msg => msg.method === "ui/update-model-context");
    assert.equal(direct.params.structuredContent.ccui.state.k12, true);
    hostError(harness, direct);await settle();
    const message = harness.sent.find(msg => msg.method === "ui/message");
    assert.match(message.params.content.text, /k12=true/);
    harness.postFromParent({ jsonrpc: "2.0", id: message.id, result: {} });await sharing;
  } finally { harness.cleanup(); }

  const html = await panelHtml();
  assert.match(html, /id="ui-share-confirm"/);
  const long = await mountDynamic(html, { job: "00000000-0000-0000-0000-000000000204", title: "Long", ui: [], state: { long: "x".repeat(900), selected: true } });
  try {
    hostReply(long, hostCall(long, "read_updates"), { patches: [], status: "complete", revision: 0 });await settle();
    const sharing = long.api.uiAction({ share: true });
    hostError(long, long.sent.find(msg => msg.method === "ui/update-model-context"));await settle();
    assert.equal(long.sent.some(msg => msg.method === "ui/message"), false);
    assert.equal(long.elements.get("ui-share-confirm").hidden, false);
    assert.ok(long.elements.get("ui-share-text").value.length <= 500);
    long.elements.get("ui-share-text").value = "Edited choice";
    long.elements.get("ui-share-send").dispatch("click");
    const message = long.sent.find(msg => msg.method === "ui/message");
    assert.equal(message.params.content.text, "Edited choice");
    long.postFromParent({ jsonrpc: "2.0", id: message.id, result: {} });await sharing;
  } finally { long.cleanup(); }
});

test("CCUI share succeeds through direct host context and preserves state when both paths fail", async () => {
  const html = await panelHtml(), data = { job: "00000000-0000-0000-0000-000000000205", title: "Share", ui: [], state: { selected: true } };
  const direct = await mountDynamic(html, data);
  try {
    hostReply(direct, hostCall(direct, "read_updates"), { patches: [], status: "complete", revision: 0 });await settle();
    const sharing = direct.api.uiAction({ share: true });
    const context = direct.sent.find(msg => msg.method === "ui/update-model-context");
    assert.deepEqual({ ...context.params.structuredContent.ccui.state }, { selected: true });
    direct.postFromParent({ jsonrpc: "2.0", id: context.id, result: {} });await sharing;
    assert.equal(direct.sent.some(msg => msg.method === "ui/message"), false);
  } finally { direct.cleanup(); }
  const unavailable = await mountDynamic(html, data);
  try {
    hostReply(unavailable, hostCall(unavailable, "read_updates"), { patches: [], status: "complete", revision: 0 });await settle();
    const sharing = unavailable.api.uiAction({ share: true });
    hostError(unavailable, unavailable.sent.find(msg => msg.method === "ui/update-model-context"));await settle();
    const message = unavailable.sent.find(msg => msg.method === "ui/message");
    hostError(unavailable, message);await sharing;
    assert.equal(unavailable.api.getState().selected, true);
    assert.equal(unavailable.elements.get("ui-notice").hidden, false);
    assert.match(unavailable.elements.get("ui-notice").textContent, /cannot share|不支持/i);
  } finally { unavailable.cleanup(); }
  const canceled = await mountDynamic(html, { ...data, state: { selected: "x".repeat(900) } });
  try {
    hostReply(canceled, hostCall(canceled, "read_updates"), { patches: [], status: "complete", revision: 0 });await settle();
    const sharing = canceled.api.uiAction({ share: true });
    hostError(canceled, canceled.sent.find(msg => msg.method === "ui/update-model-context"));await settle();
    canceled.elements.get("ui-share-cancel").dispatch("click");await sharing;
    assert.equal(canceled.sent.some(msg => msg.method === "ui/message"), false);
    assert.equal(canceled.api.getState().selected.length, 900);
  } finally { canceled.cleanup(); }
});

test("CCUI MCP exposes composable panels and app-only state saving", async () => {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try {
    const list = await mcp(handler, "tools/list");
    assert.deepEqual(list.tools.find(tool => tool.name === "save_state")._meta.ui.visibility, ["app"]);
    assert.ok(list.tools.find(tool => tool.name === "open_panel").inputSchema.properties.ui);
    const opened = await mcp(handler, "tools/call", { name: "open_panel", arguments: { title: "Quote", ui: [slider, metric], state: { price: 5 } } });
    assert.equal(opened.structuredContent.ui.length, 2);
    assert.match(opened.content[0].text, /safe.*expressions/i);
    const saved = await mcp(handler, "tools/call", { name: "save_state", arguments: { job: opened.structuredContent.job, state: { quantity: 4 } } });
    assert.equal(saved.structuredContent.revision, 1);
    const read = await mcp(handler, "tools/call", { name: "read_updates", arguments: { job: opened.structuredContent.job, since: 0 } });
    assert.deepEqual(read.structuredContent.state, { quantity: 4, price: 5 });
  } finally { handler.cleanup?.(); }
});
