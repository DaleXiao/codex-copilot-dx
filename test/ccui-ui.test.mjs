import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import Ajv from "ajv";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { alignCcuiNumberInput, CCUI_UI_BYTES, ccuiUiSchema, normalizeCcuiRanges, normalizeCcuiState, parseCcuiNumericValue, validateCcuiUi } from "../src/ccui/ui.mjs";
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

test("CCUI #7: enforces disabled on tabs, radio, dynamic expressions, and other legacy controls without blocking external actions", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const ui = [
    { id: "modeTabs", type: "tabs", key: "mode", label: "Mode Tabs", options: ["a", "b"], disabled: true },
    { id: "modeRadio", type: "radio", key: "mode", label: "Mode Radio", options: ["a", "b"], disabled: true },
    { id: "modeMetric", type: "metric", label: "Selected", value: { ref: "mode" } },
    { id: "setModeB", type: "button", label: "Set B", action: { set: { mode: "b" } } },
    { id: "lockToggle", type: "checkbox", key: "locked", label: "Locked", value: true },
    { id: "dynTabs", type: "tabs", key: "dynMode", label: "Dynamic Tabs", options: ["x", "y"], disabled: { op: "eq", args: [{ ref: "locked" }, true] } },
    { id: "dynRadio", type: "radio", key: "dynMode", label: "Dynamic Radio", options: ["x", "y"], disabled: { op: "eq", args: [{ ref: "locked" }, true] } },
    { id: "dynMetric", type: "metric", label: "Dynamic", value: { ref: "dynMode" } },
    { id: "disabledBtn", type: "button", label: "No-op", disabled: true, action: { set: { mode: "a" } } },
    { id: "disabledChk", type: "checkbox", key: "flag", label: "Flag", value: false, disabled: true },
    { id: "disabledSwitch", type: "switch", key: "sw", label: "Switch", value: true, disabled: true },
    { id: "disabledSlider", type: "slider", key: "sl", label: "Slider", min: 0, max: 10, step: 1, value: 3, disabled: true },
    { id: "disabledInput", type: "input", key: "txt", label: "Text", value: "keep", disabled: true },
    { id: "disabledSelect", type: "select", key: "sel", label: "Select", options: ["p", "q"], value: "p", disabled: true },
  ];
  const opened = panels.open({ title: "Disabled Controls", ui });
  const harness = await mountDynamic(html, opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const byUiId = id => findAll(root, node => node.getAttribute("data-ui-id") === id)[0];

    // Static disabled tabs
    const tabButtons = findAll(byUiId("modeTabs"), node => node.tagName === "BUTTON");
    assert.equal(tabButtons.length, 2);
    for (const btn of tabButtons) {
      assert.equal(btn.disabled, true);
      assert.equal(btn.getAttribute("aria-disabled"), "true");
    }
    assert.equal(tabButtons[0].getAttribute("aria-selected"), "true");
    tabButtons[1].dispatch("click");
    harness.advanceTimers(250);
    assert.equal(harness.api.getState().mode, "a");
    assert.deepEqual([...harness.api.getDirty()], []);
    assert.equal(hostCall(harness, "save_state"), undefined);

    // Static disabled radio (fieldset + inputs) + synthetic change restoration
    const radioFieldset = byUiId("modeRadio");
    const radioInputs = findAll(radioFieldset, node => node.tagName === "INPUT" && node.type === "radio");
    assert.equal(radioFieldset.disabled, true);
    assert.equal(radioInputs.length, 2);
    for (const radio of radioInputs) assert.equal(radio.disabled, true);
    assert.equal(radioInputs[0].checked, true);
    assert.equal(radioInputs[1].checked, false);
    radioInputs[0].checked = false;
    radioInputs[1].checked = true;
    radioInputs[1].dispatch("change");
    harness.advanceTimers(250);
    assert.equal(harness.api.getState().mode, "a");
    assert.equal(radioInputs[0].checked, true);
    assert.equal(radioInputs[1].checked, false);
    assert.equal(hostCall(harness, "save_state"), undefined);

    // Enabled button action MUST still update state bound to disabled tabs/radio
    const setModeB = byUiId("setModeB");
    setModeB.dispatch("click");
    assert.equal(harness.api.getState().mode, "b");
    assert.equal(findAll(byUiId("modeMetric"), node => node.className === "ui-metric-value")[0].textContent, "b");
    assert.equal(tabButtons[1].getAttribute("aria-selected"), "true");
    assert.equal(tabButtons[1].disabled, true);
    assert.equal(tabButtons[1].getAttribute("aria-disabled"), "true");
    assert.equal(radioInputs[1].checked, true);
    assert.equal(radioInputs[1].disabled, true);

    // Defensive disabled guards on button, checkbox, switch, slider, input, select
    byUiId("disabledBtn").dispatch("click");
    assert.equal(harness.api.getState().mode, "b");

    const disabledChk = findId(root, "ccui-ui-disabledChk");
    disabledChk.checked = true;
    disabledChk.dispatch("change");
    assert.equal(harness.api.getState().flag, false);
    assert.equal(disabledChk.checked, false);

    const disabledSwitch = findId(root, "ccui-ui-disabledSwitch");
    disabledSwitch.checked = false;
    disabledSwitch.dispatch("change");
    assert.equal(harness.api.getState().sw, true);
    assert.equal(disabledSwitch.checked, true);
    assert.equal(disabledSwitch.getAttribute("aria-checked"), "true");

    const disabledSlider = findId(root, "ccui-ui-disabledSlider");
    disabledSlider.value = "9";
    disabledSlider.dispatch("input");
    assert.equal(harness.api.getState().sl, 3);
    assert.equal(disabledSlider.value, "3");

    const disabledInput = findId(root, "ccui-ui-disabledInput");
    disabledInput.value = "changed";
    disabledInput.dispatch("input");
    assert.equal(harness.api.getState().txt, "keep");
    assert.equal(disabledInput.value, "keep");

    const disabledSelect = findId(root, "ccui-ui-disabledSelect");
    disabledSelect.value = "q";
    disabledSelect.dispatch("change");
    assert.equal(harness.api.getState().sel, "p");
    assert.equal(disabledSelect.value, "p");

    // Flush the mode="b" save before testing dynamic disable toggle
    harness.advanceTimers(250);
    const modeSave = hostCall(harness, "save_state");
    assert.deepEqual({ ...modeSave.params.arguments.state }, { mode: "b" });
    hostReply(harness, modeSave, panels.saveState(opened.job, modeSave.params.arguments.state));
    await settle();

    // Dynamic disabled expression on tabs & radio (initially locked=true)
    const dynTabButtons = findAll(byUiId("dynTabs"), node => node.tagName === "BUTTON");
    const dynRadioFieldset = byUiId("dynRadio");
    const dynRadioInputs = findAll(dynRadioFieldset, node => node.tagName === "INPUT" && node.type === "radio");
    assert.equal(dynTabButtons.every(btn => btn.disabled && btn.getAttribute("aria-disabled") === "true"), true);
    assert.equal(dynRadioFieldset.disabled, true);
    assert.equal(dynRadioInputs.every(input => input.disabled), true);

    dynTabButtons[1].dispatch("click");
    dynRadioInputs[1].checked = true;
    dynRadioInputs[1].dispatch("change");
    assert.equal(harness.api.getState().dynMode, "x");
    assert.equal(dynRadioInputs[0].checked, true);
    assert.equal(dynRadioInputs[1].checked, false);

    // Unlock via checkbox -> both tabs & radio become enabled dynamically
    const lockChk = findId(root, "ccui-ui-lockToggle");
    lockChk.checked = false;
    lockChk.dispatch("change");
    assert.equal(dynTabButtons.every(btn => !btn.disabled && btn.getAttribute("aria-disabled") === null), true);
    assert.equal(dynRadioFieldset.disabled, false);
    assert.equal(dynRadioInputs.every(input => !input.disabled), true);

    // Now clicking tab "y" updates state and derived metric
    dynTabButtons[1].dispatch("click");
    assert.equal(harness.api.getState().dynMode, "y");
    assert.equal(findAll(byUiId("dynMetric"), node => node.className === "ui-metric-value")[0].textContent, "y");

    // And changing radio back to "x" works while unlocked
    dynRadioInputs[1].checked = false;
    dynRadioInputs[0].checked = true;
    dynRadioInputs[0].dispatch("change");
    assert.equal(harness.api.getState().dynMode, "x");

    // Re-lock -> disabled again and blocks interaction
    lockChk.checked = true;
    lockChk.dispatch("change");
    assert.equal(dynTabButtons.every(btn => btn.disabled && btn.getAttribute("aria-disabled") === "true"), true);
    assert.equal(dynRadioFieldset.disabled, true);
    assert.equal(dynRadioInputs.every(input => input.disabled), true);
    dynTabButtons[1].dispatch("click");
    assert.equal(harness.api.getState().dynMode, "x");
  } finally {
    harness.cleanup();
  }
});

test("CCUI #8: backend alignCcuiNumberInput and normalizeCcuiState clamp and snap numeric inputs across all constraint subsets", () => {
  // Full bounds + step
  const bounded = { id: "n", type: "input", key: "n", label: "N", inputType: "number", min: 0, max: 10, step: 2 };
  assert.equal(alignCcuiNumberInput(bounded, 4), 4);
  assert.equal(alignCcuiNumberInput(bounded, 12), 10);
  assert.equal(alignCcuiNumberInput(bounded, -2), 0);
  assert.equal(alignCcuiNumberInput(bounded, 3), 4);
  assert.equal(alignCcuiNumberInput(bounded, 1), 2);
  assert.equal(Object.is(alignCcuiNumberInput(bounded, -0), 0), true);

  // Decimal step precision (no IEEE-754 modulo drift)
  const dec = { id: "d", type: "input", key: "d", label: "D", inputType: "number", min: 0, max: 1, step: 0.1 };
  assert.equal(alignCcuiNumberInput(dec, 0.3), 0.3);
  assert.equal(alignCcuiNumberInput(dec, 0.35), 0.4);
  assert.equal(alignCcuiNumberInput(dec, 0.05), 0.1);
  assert.equal(alignCcuiNumberInput(dec, 1.2), 1);

  // Non-zero decimal min + step where max is unreachable on step grid
  const offsetDec = { id: "od", type: "input", key: "od", label: "OD", inputType: "number", min: 0.05, max: 1, step: 0.1 };
  assert.equal(alignCcuiNumberInput(offsetDec, 0.15), 0.15);
  assert.equal(alignCcuiNumberInput(offsetDec, 0.1), 0.15);
  assert.equal(alignCcuiNumberInput(offsetDec, 1), 0.95);

  // Partial constraints
  assert.equal(alignCcuiNumberInput({ min: 5 }, 3), 5);
  assert.equal(alignCcuiNumberInput({ min: 5 }, 7.3), 7.3);
  assert.equal(alignCcuiNumberInput({ max: 10 }, 12), 10);
  assert.equal(alignCcuiNumberInput({ max: 10 }, -99.5), -99.5);
  assert.equal(alignCcuiNumberInput({ step: 0.5 }, 1.5), 1.5);
  assert.equal(alignCcuiNumberInput({ step: 0.5 }, -1.5), -1.5);
  assert.equal(alignCcuiNumberInput({ step: 0.5 }, 1.25), 1.5);
  assert.equal(alignCcuiNumberInput({ step: 0.5 }, -1.25), -1);
  assert.equal(alignCcuiNumberInput({ step: 0.5 }, -1.3), -1.5);
  assert.equal(alignCcuiNumberInput({ max: 11, step: 3 }, 11), 9);
  assert.equal(alignCcuiNumberInput({ max: -2, step: 3 }, -2), -3);
  assert.equal(alignCcuiNumberInput({ max: -2, step: 3 }, 5), -3);

  // Negative range with step
  const neg = { id: "neg", type: "input", key: "neg", label: "Neg", inputType: "number", min: -10, max: -2, step: 2 };
  assert.equal(alignCcuiNumberInput(neg, -12), -10);
  assert.equal(alignCcuiNumberInput(neg, -6), -6);
  assert.equal(alignCcuiNumberInput(neg, -5), -4);
  assert.equal(alignCcuiNumberInput(neg, 0), -2);

  // Large exponent spread fallback and ±1e12 boundary guard
  assert.equal(alignCcuiNumberInput(bounded, 1e-30), 0);
  assert.equal(alignCcuiNumberInput({ step: 3 }, 999999999999.9), 999999999999);

  // normalizeCcuiState normalizes numbers and preserves empty string "" (PR #201)
  assert.deepEqual(normalizeCcuiState([bounded, dec, neg], { n: 12, d: 0.35, neg: -5 }), { n: 10, d: 0.4, neg: -4 });
  assert.deepEqual(normalizeCcuiState([bounded], { n: "" }), { n: "" });

  // End-to-end backend panels.open, validateCcuiUi, patch, and saveState (Scheme A)
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Number Constraints",
    ui: [
      { ...bounded, value: 12 },
      { ...dec, value: 0.3 },
    ],
  });
  assert.equal(opened.ui[0].value, 10);
  assert.deepEqual(opened.state, { n: 10, d: 0.3 });

  panels.saveState(opened.job, { n: -2, d: 0.35 });
  assert.deepEqual(panels.read(opened.job, 0).state, { n: 0, d: 0.4 });

  panels.saveState(opened.job, { n: 3 });
  assert.deepEqual(panels.read(opened.job, 0).state, { n: 4, d: 0.4 });

  // Empty string cleared value remains untouched by saveState
  panels.saveState(opened.job, { n: "" });
  assert.deepEqual(panels.read(opened.job, 0).state, { n: "", d: 0.4 });

  // Streamed patch narrowing max re-normalizes state
  const projection = panels.projection();
  panels.saveState(opened.job, { n: 8 });
  publish(projection, opened.job, { patch: { id: "n", set: { max: 6 } } });
  assert.equal(panels.read(opened.job, 0).state.n, 6);
});

test("CCUI #8: parseCcuiNumericValue and all numeric state entry points enforce unified numeric string rules", async () => {
  // Direct parser coverage
  assert.deepEqual(parseCcuiNumericValue(0), { ok: true, empty: false, value: 0 });
  const negZero = parseCcuiNumericValue(-0);
  assert.equal(negZero.ok, true);
  assert.equal(negZero.empty, false);
  assert.equal(Object.is(negZero.value, 0), true);
  assert.deepEqual(parseCcuiNumericValue(""), { ok: true, empty: true, value: "" });
  assert.deepEqual(parseCcuiNumericValue("99"), { ok: true, empty: false, value: 99 });
  assert.deepEqual(parseCcuiNumericValue(" 6 "), { ok: true, empty: false, value: 6 });
  assert.deepEqual(parseCcuiNumericValue("-2"), { ok: true, empty: false, value: -2 });
  assert.deepEqual(parseCcuiNumericValue("+3.5"), { ok: true, empty: false, value: 3.5 });
  assert.deepEqual(parseCcuiNumericValue(".5"), { ok: true, empty: false, value: 0.5 });
  assert.deepEqual(parseCcuiNumericValue("5."), { ok: true, empty: false, value: 5 });
  assert.deepEqual(parseCcuiNumericValue("1e2"), { ok: true, empty: false, value: 100 });
  const negZeroStr = parseCcuiNumericValue("-0");
  assert.equal(negZeroStr.ok, true);
  assert.equal(Object.is(negZeroStr.value, 0), true);
  for (const invalid of ["abc", "   ", "NaN", "Infinity", "-Infinity", "12px", "1e30", "1e500", "0x10", "0b10", "1_000", ".", "+", "-", true, false, null, undefined, {}, [], NaN, Infinity, 1e13]) {
    assert.deepEqual(parseCcuiNumericValue(invalid), { ok: false }, `expected rejection for ${String(invalid)}`);
  }

  // Exact reviewer repro: input[inputType="number"], min: 0, max: 10, step: 2
  const countInput = { id: "count", type: "input", key: "count", label: "Count", inputType: "number", min: 0, max: 10, step: 2 };
  const freeNumber = { id: "free", type: "input", key: "free", label: "Free", inputType: "number" };
  const steppedSlider = { id: "sl", type: "slider", key: "sl", label: "Slider", min: 0, max: 10, step: 2 };

  // 1. Initial literal node.value normalization & rejection
  const litNumber = validateCcuiUi([{ ...countInput, value: "99" }, { ...freeNumber, value: " 42.5 " }, { ...steppedSlider, value: "99" }]);
  assert.strictEqual(litNumber.nodes[0].value, 10);
  assert.strictEqual(litNumber.nodes[1].value, 42.5);
  assert.strictEqual(litNumber.nodes[2].value, 10);
  assert.strictEqual(validateCcuiUi([{ ...countInput, value: "" }]).nodes[0].value, "");
  assert.strictEqual(validateCcuiUi([{ ...steppedSlider, value: "3" }]).nodes[0].value, 4);
  for (const bad of ["abc", "   ", "1e30", "NaN", "12px", true, null]) {
    assert.throws(() => validateCcuiUi([{ ...countInput, value: bad }]), /finite number/i);
    assert.throws(() => validateCcuiUi([{ ...freeNumber, value: bad }]), /finite number/i);
    assert.throws(() => validateCcuiUi([{ ...steppedSlider, value: bad }]), /finite number/i);
  }
  // Empty string is rejected on slider literal value (only allowed on number input)
  assert.throws(() => validateCcuiUi([{ ...steppedSlider, value: "" }]), /finite number/i);

  // Static action.set validation on numeric control keys
  assert.doesNotThrow(() => validateCcuiUi([
    countInput,
    steppedSlider,
    { id: "b1", type: "button", label: "Set str", action: { set: { count: "99", sl: "11" } } },
    { id: "b2", type: "button", label: "Clear", action: { set: { count: "" } } },
    { id: "b3", type: "button", label: "Expr", action: { set: { count: { op: "add", args: [{ ref: "count" }, 2] } } } },
  ]));
  assert.throws(() => validateCcuiUi([countInput, { id: "bBad", type: "button", label: "Bad", action: { set: { count: "abc" } } }]), /finite number/i);
  assert.throws(() => validateCcuiUi([steppedSlider, { id: "bEmpty", type: "button", label: "Bad", action: { set: { sl: "" } } }]), /finite number/i);
  assert.throws(() => validateCcuiUi([steppedSlider, { id: "bBool", type: "button", label: "Bad", action: { set: { sl: true } } }]), /finite number/i);

  // 2. Initial state on panels.open
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Repro",
    ui: [countInput, freeNumber, steppedSlider],
    state: { count: "99", free: " 12.5 ", sl: "99" },
  });
  assert.strictEqual(opened.state.count, 10);
  assert.strictEqual(opened.state.free, 12.5);
  assert.strictEqual(opened.state.sl, 10);
  assert.deepEqual(panels.read(opened.job, 0).state, { count: 10, free: 12.5, sl: 10 });

  // Initial state "" clears number input, but is rejected on slider
  const clearedOpen = panels.open({ title: "Empty Initial", ui: [countInput], state: { count: "" } });
  assert.strictEqual(clearedOpen.state.count, "");
  assert.throws(() => panels.open({ title: "Bad Slider Empty", ui: [steppedSlider], state: { sl: "" } }), /finite number/i);
  for (const bad of ["abc", "   ", "1e30", "NaN", true]) {
    assert.throws(() => panels.open({ title: "Bad Initial", ui: [countInput], state: { count: bad } }), /finite number/i);
    assert.throws(() => panels.open({ title: "Bad Free", ui: [freeNumber], state: { free: bad } }), /finite number/i);
    assert.throws(() => panels.open({ title: "Bad Slider", ui: [steppedSlider], state: { sl: bad } }), /finite number/i);
  }

  // 3. saveState: numeric strings normalize identically to numbers; "" clears number input; non-numeric rejected without mutating state
  panels.saveState(opened.job, { count: "11", sl: "11" });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 10);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 10);

  panels.saveState(opened.job, { count: "3", sl: "3" });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 4);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 4);

  panels.saveState(opened.job, { count: "-2", sl: "-2" });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 0);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 0);

  panels.saveState(opened.job, { count: " 6 ", sl: " 6 ", free: "-0" });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 6);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 6);
  assert.strictEqual(Object.is(panels.read(opened.job, 0).state.free, 0), true);

  panels.saveState(opened.job, { sl: "1e-30" });
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 0);

  panels.saveState(opened.job, { count: "", free: "" });
  assert.strictEqual(panels.read(opened.job, 0).state.count, "");
  assert.strictEqual(panels.read(opened.job, 0).state.free, "");

  panels.saveState(opened.job, { count: "8", sl: "4" });
  const beforeInvalidSave = panels.read(opened.job, 0);
  for (const bad of ["abc", "   ", "1e30", "NaN", true]) {
    assert.throws(() => panels.saveState(opened.job, { count: bad }), /finite number/i);
    assert.throws(() => panels.saveState(opened.job, { free: bad }), /finite number/i);
    assert.throws(() => panels.saveState(opened.job, { sl: bad }), /finite number/i);
  }
  assert.throws(() => panels.saveState(opened.job, { sl: "" }), /finite number/i);
  const afterInvalidSave = panels.read(opened.job, 0);
  assert.deepEqual(afterInvalidSave.state, beforeInvalidSave.state);
  assert.equal(afterInvalidSave.revision, beforeInvalidSave.revision);

  // 4. Server streamed updates (state & patch) enforce identical rules and atomically ignore invalid records
  const projection = panels.projection();
  publish(projection, opened.job, { state: { count: "11", sl: "11" } });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 10);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 10);

  publish(projection, opened.job, { state: { count: "3", sl: "3" } });
  assert.strictEqual(panels.read(opened.job, 0).state.count, 4);
  assert.strictEqual(panels.read(opened.job, 0).state.sl, 4);

  publish(projection, opened.job, { state: { count: "" } });
  assert.strictEqual(panels.read(opened.job, 0).state.count, "");

  publish(projection, opened.job, { state: { count: "6" } });
  const beforeBadStream = panels.read(opened.job, 0);
  let expectedIgnored = beforeBadStream.ignored || 0;
  for (const badState of [{ count: "abc" }, { count: "   " }, { count: "1e30" }, { count: "NaN" }, { count: true }, { sl: "" }, { sl: "abc" }]) {
    publish(projection, opened.job, { state: badState });
    expectedIgnored += 1;
    const after = panels.read(opened.job, 0);
    assert.deepEqual(after.state, beforeBadStream.state);
    assert.equal(after.revision, beforeBadStream.revision);
    assert.equal(after.ignored, expectedIgnored);
  }

  publish(projection, opened.job, { patch: { id: "count", set: { value: "99" } } });
  assert.strictEqual(panels.read(opened.job, 0).ui[0].value, 10);
  publish(projection, opened.job, { patch: { id: "count", set: { value: "abc" } } });
  expectedIgnored += 1;
  assert.equal(panels.read(opened.job, 0).ignored, expectedIgnored);
  assert.strictEqual(panels.read(opened.job, 0).ui[0].value, 10);

  // 5. MCP open_panel + save_state end-to-end verification
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try {
    const mcpOpened = await mcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "MCP Repro", ui: [countInput], state: { count: "99" } },
    });
    assert.notEqual(mcpOpened.isError, true);
    assert.strictEqual(mcpOpened.structuredContent.state.count, 10);

    const mcpSaved = await mcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job: mcpOpened.structuredContent.job, state: { count: "11" } },
    });
    assert.notEqual(mcpSaved.isError, true);
    const mcpRead = await mcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: mcpOpened.structuredContent.job, since: 0 },
    });
    assert.strictEqual(mcpRead.structuredContent.state.count, 10);

    const mcpBadSave = await mcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job: mcpOpened.structuredContent.job, state: { count: "abc" } },
    });
    assert.equal(mcpBadSave.isError, true);
    const mcpReadAfterBad = await mcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: mcpOpened.structuredContent.job, since: 0 },
    });
    assert.strictEqual(mcpReadAfterBad.structuredContent.state.count, 10);

    const mcpClear = await mcp(handler, "tools/call", {
      name: "save_state",
      arguments: { job: mcpOpened.structuredContent.job, state: { count: "" } },
    });
    assert.notEqual(mcpClear.isError, true);
    const mcpReadCleared = await mcp(handler, "tools/call", {
      name: "read_updates",
      arguments: { job: mcpOpened.structuredContent.job, since: 0 },
    });
    assert.strictEqual(mcpReadCleared.structuredContent.state.count, "");
  } finally {
    handler.cleanup?.();
  }

  // 6. JSX Program normalizeCcuiRanges enforces the same slider numeric string rules
  const jsx = `
    const [v, setV] = useValue("v", 4);
    return <Slider label="V" valueKey="v" min={0} max={10} step={2} />;
  `;
  const jsxOpen = panels.open({ title: "JSX Repro", jsx, state: { v: "99" } });
  assert.strictEqual(jsxOpen.state.v, 10);
  panels.saveState(jsxOpen.job, { v: "3" });
  assert.strictEqual(panels.read(jsxOpen.job, 0).state.v, 4);
  assert.throws(() => panels.saveState(jsxOpen.job, { v: "" }), /finite number/i);
  assert.throws(() => panels.saveState(jsxOpen.job, { v: "abc" }), /finite number/i);
  assert.strictEqual(panels.read(jsxOpen.job, 0).state.v, 4);
  assert.throws(() => panels.open({ title: "JSX Bad", jsx, state: { v: "abc" } }), /finite number/i);
  assert.deepEqual(normalizeCcuiRanges([{ key: "v", min: 0, max: 10, step: 2 }], { v: "11" }), { v: 10 });
  assert.throws(() => normalizeCcuiRanges([{ key: "v", min: 0, max: 10, step: 2 }], { v: "" }), /finite number/i);
  assert.throws(() => normalizeCcuiRanges([{ key: "v", min: 0, max: 10, step: 2 }], { v: "abc" }), /finite number/i);
});

test("rejected saveState preserves state, revision, key quota, and retired keys atomically", () => {
  const panels = createCcuiPanels();

  // Scenario A: JSX Program panel with Slider + 63 existing keys.
  // A rejected save containing an invalid slider value AND a new draft key must NOT consume the 64th key slot.
  const jsx = `
    const [level, setLevel] = useValue("level", 4);
    return <Slider label="Level" valueKey="level" min={0} max={10} step={2} />;
  `;
  const prog = panels.open({ title: "Quota Program Panel", jsx, state: { level: 4 } });
  const seed = {};
  for (let i = 1; i <= 62; i++) seed[`k${i}`] = i;
  panels.saveState(prog.job, seed);
  const beforeProg = panels.read(prog.job, 0);
  assert.equal(Object.keys(beforeProg.state).length, 63);
  assert.equal(beforeProg.state.level, 4);

  assert.throws(
    () => panels.saveState(prog.job, { level: "not-a-number", badDraft64: "nope" }),
    /finite number/i,
  );
  const afterBadProg = panels.read(prog.job, 0);
  assert.deepEqual(afterBadProg.state, beforeProg.state);
  assert.equal(afterBadProg.revision, beforeProg.revision);
  assert.equal(Object.hasOwn(afterBadProg.state, "badDraft64"), false);

  // The 64th valid key must still succeed, and a 65th must still be rejected.
  const saved64 = panels.saveState(prog.job, { level: "11", valid64: "ok" });
  assert.equal(saved64.revision, beforeProg.revision + 1);
  const afterGoodProg = panels.read(prog.job, 0);
  assert.equal(afterGoodProg.state.level, 10);
  assert.equal(afterGoodProg.state.valid64, "ok");
  assert.equal(Object.keys(afterGoodProg.state).length, 64);
  assert.throws(() => panels.saveState(prog.job, { overflow65: "too-many" }), /exceeds 64 named keys/i);
  assert.equal(panels.read(prog.job, 0).revision, beforeProg.revision + 1);

  // Scenario B: Normal JSON UI panel with 63 active keys + retired keys.
  // A rejected save that includes a retired key and an invalid numeric value must NOT promote the retired key.
  const makeUi = (extraKeys) => [
    { id: "sl", type: "slider", label: "Count", key: "count", min: 0, max: 10, step: 2, value: 4 },
    ...extraKeys.map(k => ({ id: `n_${k}`, type: "input", label: k, key: k })),
  ];
  const activeExtras = Array.from({ length: 62 }, (_, i) => `a${i + 1}`);
  const jsonPanel = panels.open({
    title: "Quota JSON Panel",
    ui: makeUi(["ret1", "ret2"]),
  });
  const projection = panels.projection();
  // Replace UI so valueless ret1 and ret2 retire while count + a1..a62 occupy 63 active key slots.
  publish(projection, jsonPanel.job, {
    ui: makeUi(activeExtras),
  });
  const beforeJson = panels.read(jsonPanel.job, 0);
  assert.equal(beforeJson.state.count, 4);
  assert.equal(Object.hasOwn(beforeJson.state, "ret1"), false);
  assert.equal(Object.hasOwn(beforeJson.state, "ret2"), false);

  // Rejected save with invalid slider value + ret1 must keep state, revision, and quota intact (ret1 NOT promoted).
  assert.throws(
    () => panels.saveState(jsonPanel.job, { count: "abc", ret1: "should-not-promote" }),
    /finite number/i,
  );
  const afterBadJson = panels.read(jsonPanel.job, 0);
  assert.deepEqual(afterBadJson.state, beforeJson.state);
  assert.equal(afterBadJson.revision, beforeJson.revision);

  // Because ret1 was NOT promoted, ret2 can still be promoted into the 64th slot alongside a valid numeric update.
  const promotedRet2 = panels.saveState(jsonPanel.job, { count: "3", ret2: "promoted-ok" });
  assert.equal(promotedRet2.revision, beforeJson.revision + 1);
  const afterGoodJson = panels.read(jsonPanel.job, 0);
  assert.equal(afterGoodJson.state.count, 4);
  assert.equal(afterGoodJson.state.ret2, "promoted-ok");
  assert.equal(Object.hasOwn(afterGoodJson.state, "ret1"), false);

  // Now all 64 slots are occupied, so promoting ret1 must fail cleanly without mutating state or revision.
  assert.throws(() => panels.saveState(jsonPanel.job, { ret1: "overflow" }), /not declared/i);
  assert.equal(panels.read(jsonPanel.job, 0).revision, beforeJson.revision + 1);

  // Scenario C: Streaming JSX range transition with incompatible pre-existing scalar state ignores cleanly without crashing or half-mutating.
  const streamPanel = panels.open({
    title: "Stream Atomicity",
    ui: [{ id: "txt", type: "input", label: "Val", key: "val", value: "not-a-number" }],
  });
  const beforeStream = panels.read(streamPanel.job, 0);
  projection.event("response.output_text.delta", {
    delta: `\`\`\`ccui-jsx ${streamPanel.job}\nconst [val, setVal] = useValue("val", 4);\nreturn <Slider label="Val" valueKey="val" min={0} max={10} step={2} />;\n\`\`\`\n`,
  });
  const afterStream = panels.read(streamPanel.job, 0);
  assert.deepEqual(afterStream.ui, beforeStream.ui);
  assert.deepEqual(afterStream.state, beforeStream.state);
  assert.equal(afterStream.revision, beforeStream.revision);
  assert.equal(afterStream.ignored, 1);
  projection.finish("complete");
});
