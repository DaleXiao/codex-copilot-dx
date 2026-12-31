import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const findAll = (root, predicate) => !root ? [] : [...(predicate(root) ? [root] : []), ...(root.children || []).flatMap(child => findAll(child, predicate))];
const findId = (root, id) => findAll(root, node => node.id === id)[0];
const findUiNode = (root, uiId) => findAll(root, node => node.getAttribute?.("data-ui-id") === uiId)[0];
const metricText = (root, uiId) => {
  const tile = findUiNode(root, uiId);
  assert.ok(tile, `metric node ${uiId} should be rendered`);
  const valueEl = findAll(tile, node => node.className === "ui-metric-value")[0];
  assert.ok(valueEl, `metric node ${uiId} should have a value element`);
  return valueEl.textContent;
};

function fence(job, raw) { return `\`\`\`ccui ${job}\n${JSON.stringify(raw)}\n\`\`\`\n`; }
function publish(projection, job, raw) { return projection.event("response.output_text.delta", { delta: fence(job, raw) }); }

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
      append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } },
      insertBefore(node, reference) {
        if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(item => item !== node);
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
        node.parentNode = this;
      },
      replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this); this.parentNode = null; },
      contains(node) { return node === this || this.children.some(child => child.contains?.(node)); },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      hasAttribute(name) { return attributes.has(name); },
      removeAttribute(name) { attributes.delete(name); },
      focus() { activeElement = this; },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); },
      dispatch(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); },
      getBoundingClientRect() { return { width: 320, height: 120 }; },
    };
    if (tag === "input") Object.defineProperty(el, "valueAsNumber", { get() { return Number(el.value); } });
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
    document: {
      documentElement: { lang: "en", scrollWidth: 320 },
      get activeElement() { return activeElement; },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => selector === "main" ? main : null,
      createElement: tag => makeElement(tag),
      createElementNS: (_namespace, tag) => makeElement(tag),
    },
    parent, ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? []; list.push(fn); windowListeners.set(type, list); },
    setTimeout(fn, ms) { const id = globalThis.setTimeout(() => { timers.delete(id); scheduled.delete(id); fn(); }, ms); timers.add(id); scheduled.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); scheduled.delete(id); globalThis.clearTimeout(id); },
  });
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { uiSaveState, uiSetState, uiAction, getRevision() { return revision; }, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; } };`, context);
  return {
    elements, sent, api: context.__ccuiTest,
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) { for (const [id, timer] of scheduled) if (timer.ms === ms) { globalThis.clearTimeout(id); timers.delete(id); scheduled.delete(id); timer.fn(); } },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); scheduled.clear(); },
  };
}

async function panelHtml() {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try { return (await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" })).contents[0].text; }
  finally { handler.cleanup?.(); }
}

async function mountDynamic(html, data) {
  const harness = createPanelHarness(html), init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} }); await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } }); await Promise.resolve();
  return harness;
}

const hostReply = (harness, request, data) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });
const hostCall = (harness, name) => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name).at(-1);
const settle = () => new Promise(resolve => setImmediate(resolve));

async function pollOnce(harness, panels, job) {
  const req = hostCall(harness, "read_updates");
  assert.ok(req, "expected a read_updates call");
  hostReply(harness, req, panels.read(job, req.params.arguments.since));
  await settle();
}

test("CCUI metric with explicit key reads uiState, ignores matching id without key, and keeps expressions reactive", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Metric Binding",
    ui: [
      { id: "mWithDefault", type: "metric", key: "price", label: "Price", value: 10, unit: "USD" },
      { id: "mNoDefault", type: "metric", key: "discount", label: "Discount" },
      { id: "price", type: "metric", label: "Static Price", value: 100 },
      { id: "discount", type: "metric", label: "Static Empty" },
      { id: "mExprWithKey", type: "metric", key: "total", label: "Total", value: { op: "multiply", args: [{ ref: "price" }, 2] } },
      { id: "btnSet", type: "button", label: "Set 42", action: { set: { price: 42, discount: 0 } } },
    ],
    state: { total: 999 },
  });
  const projection = panels.projection();
  const harness = await mountDynamic(html, panel);
  try {
    const root = harness.elements.get("ui-root");
    await pollOnce(harness, panels, panel.job);

    assert.equal(metricText(root, "mWithDefault"), "10 USD");
    assert.equal(metricText(root, "mNoDefault"), "");
    assert.equal(metricText(root, "price"), "100");
    assert.equal(metricText(root, "discount"), "");
    assert.equal(metricText(root, "mExprWithKey"), "20");

    publish(projection, panel.job, { state: { price: 25, discount: 15 } });
    harness.advanceTimers(300); await settle();
    await pollOnce(harness, panels, panel.job);

    assert.equal(metricText(root, "mWithDefault"), "25 USD");
    assert.equal(metricText(root, "mNoDefault"), "15");
    assert.equal(metricText(root, "price"), "100");
    assert.equal(metricText(root, "discount"), "");
    assert.equal(metricText(root, "mExprWithKey"), "50");

    const btn = findUiNode(root, "btnSet");
    btn.dispatch("click");
    await settle();

    assert.equal(metricText(root, "mWithDefault"), "42 USD");
    assert.equal(metricText(root, "mNoDefault"), "0");
    assert.equal(metricText(root, "price"), "100");
    assert.equal(metricText(root, "discount"), "");
    assert.equal(metricText(root, "mExprWithKey"), "84");
  } finally {
    harness.cleanup();
  }
});

test("CCUI patch on a metric node scalar value syncs panel.state, bumps stateRevision, and leaves controls untouched", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Patch Metric Sync",
    ui: [
      { id: "qty", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 },
      {
        id: "box",
        type: "stack",
        children: [
          { id: "m1", type: "metric", key: "price", label: "Price", value: 10 },
          { id: "mDeferred", type: "metric", key: "note", label: "Note" },
          { id: "mRef", type: "metric", label: "Ref Price", value: { ref: "price" } },
          { id: "mTotal", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "price" }, { ref: "quantity" }] } },
        ],
      },
    ],
  });
  const projection = panels.projection();

  assert.deepEqual(panels.saveState(panel.job, { quantity: 5 }), { status: "live", revision: 1 });

  const mounted = await mountDynamic(html, panel);
  try {
    const root = mounted.elements.get("ui-root");
    await pollOnce(mounted, panels, panel.job);
    assert.equal(mounted.api.getRevision(), 1);
    assert.equal(metricText(root, "m1"), "10");
    assert.equal(metricText(root, "mRef"), "10");
    assert.equal(metricText(root, "mTotal"), "50");

    assert.equal(publish(projection, panel.job, { patch: { id: "m1", set: { value: 25 } } }).delta, "");
    const incremental = panels.read(panel.job, 1);
    assert.equal(incremental.revision, 2);
    assert.deepEqual(incremental.state, { quantity: 5, price: 25 });

    mounted.advanceTimers(300); await settle();
    await pollOnce(mounted, panels, panel.job);
    assert.equal(mounted.api.getRevision(), 2);
    assert.equal(metricText(root, "m1"), "25");
    assert.equal(metricText(root, "mRef"), "25");
    assert.equal(metricText(root, "mTotal"), "125");

    assert.equal(publish(projection, panel.job, { patch: { id: "mDeferred", set: { value: "ready" } } }).delta, "");
    const deferredRead = panels.read(panel.job, 2);
    assert.equal(deferredRead.revision, 3);
    assert.deepEqual(deferredRead.state, { quantity: 5, price: 25, note: "ready" });

    assert.equal(publish(projection, panel.job, { patch: { id: "qty", set: { max: 20 } } }).delta, "");
    const sliderMaxRead = panels.read(panel.job, 3);
    assert.equal(sliderMaxRead.revision, 4);
    assert.equal(sliderMaxRead.state, undefined);
    assert.equal(panels.read(panel.job, 0).state.quantity, 5);

    assert.equal(publish(projection, panel.job, { patch: { id: "qty", set: { value: 1 } } }).delta, "");
    const sliderValRead = panels.read(panel.job, 4);
    assert.equal(sliderValRead.revision, 5);
    assert.equal(sliderValRead.state, undefined);
    assert.equal(panels.read(panel.job, 0).state.quantity, 5);

    assert.equal(publish(projection, panel.job, { patch: { id: "m1", set: { label: "Unit Price" } } }).delta, "");
    const labelOnlyRead = panels.read(panel.job, 5);
    assert.equal(labelOnlyRead.revision, 6);
    assert.equal(labelOnlyRead.state, undefined);

    assert.equal(publish(projection, panel.job, { patch: { id: "mDeferred", set: { value: false } } }).delta, "");
    const falsyBoolRead = panels.read(panel.job, 6);
    assert.equal(falsyBoolRead.revision, 7);
    assert.equal(falsyBoolRead.state.note, false);

    assert.equal(publish(projection, panel.job, { patch: { id: "mDeferred", set: { value: { ref: "price" } } } }).delta, "");
    const exprPatchRead = panels.read(panel.job, 7);
    assert.equal(exprPatchRead.revision, 8);
    assert.equal(exprPatchRead.state, undefined);
    assert.equal(panels.read(panel.job, 0).state.note, false);

    assert.equal(publish(projection, panel.job, { patch: { id: "m1", set: { value: 28 } }, state: { price: 30 } }).delta, "");
    const combinedRead = panels.read(panel.job, 8);
    assert.equal(combinedRead.revision, 9);
    assert.equal(combinedRead.state.price, 30);

    mounted.advanceTimers(300); await settle();
    await pollOnce(mounted, panels, panel.job);
    assert.equal(metricText(root, "m1"), "30");
    assert.equal(metricText(root, "mRef"), "30");
    assert.equal(metricText(root, "mTotal"), "150");
    assert.equal(metricText(root, "mDeferred"), "30");
    assert.equal(findId(root, "ccui-ui-qty").value, "5");
  } finally {
    mounted.cleanup();
  }

  const remounted = await mountDynamic(html, panel);
  try {
    const root = remounted.elements.get("ui-root");
    await pollOnce(remounted, panels, panel.job);
    assert.equal(metricText(root, "m1"), "30");
    assert.equal(metricText(root, "mRef"), "30");
    assert.equal(metricText(root, "mTotal"), "150");
    assert.equal(metricText(root, "mDeferred"), "30");
    assert.equal(findId(root, "ccui-ui-qty").value, "5");
  } finally {
    remounted.cleanup();
  }
});

test("CCUI control value expressions stay reactive until user edits, then user override persists", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Reactive Control Expressions",
    ui: [
      { id: "priceInput", type: "input", key: "customPrice", label: "Custom Price", value: { ref: "price" } },
      { id: "doubledSlider", type: "slider", key: "doubled", label: "Doubled", min: 0, max: 100, step: 1, value: { op: "multiply", args: [{ ref: "price" }, 2] } },
      { id: "defaultSlider", type: "slider", key: "fallbackQty", label: "Fallback", min: 3, max: 10, step: 1 },
      { id: "defaultCheck", type: "checkbox", key: "flag", label: "Flag" },
      { id: "defaultSelect", type: "select", key: "choice", label: "Choice", options: ["A", "B"] },
    ],
    state: { price: 10 },
  });
  assert.deepEqual(panel.state, { price: 10, fallbackQty: 3, flag: false, choice: "A" });

  const projection = panels.projection();
  const harness = await mountDynamic(html, panel);
  try {
    const root = harness.elements.get("ui-root");
    await pollOnce(harness, panels, panel.job);

    assert.equal(Object.hasOwn(harness.api.getState(), "customPrice"), false);
    assert.equal(Object.hasOwn(harness.api.getState(), "doubled"), false);
    assert.equal(harness.api.getState().fallbackQty, 3);
    assert.equal(harness.api.getState().flag, false);
    assert.equal(harness.api.getState().choice, "A");

    const inputEl = findId(root, "ccui-ui-priceInput");
    const sliderEl = findId(root, "ccui-ui-doubledSlider");
    assert.equal(inputEl.value, "10");
    assert.equal(sliderEl.value, "20");

    publish(projection, panel.job, { state: { price: 25 } });
    harness.advanceTimers(300); await settle();
    await pollOnce(harness, panels, panel.job);

    assert.equal(Object.hasOwn(harness.api.getState(), "customPrice"), false);
    assert.equal(Object.hasOwn(harness.api.getState(), "doubled"), false);
    assert.equal(inputEl.value, "25");
    assert.equal(sliderEl.value, "50");

    inputEl.value = "88";
    inputEl.dispatch("input");
    sliderEl.value = "64";
    sliderEl.dispatch("input");
    harness.api.uiSaveState();
    const save = hostCall(harness, "save_state");
    assert.ok(save, "expected save_state call after user edits");
    assert.deepEqual({ ...save.params.arguments.state }, { customPrice: "88", doubled: 64 });
    hostReply(harness, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();

    publish(projection, panel.job, { state: { price: 30 } });
    harness.advanceTimers(300); await settle();
    await pollOnce(harness, panels, panel.job);

    assert.equal(inputEl.value, "88");
    assert.equal(sliderEl.value, "64");
    assert.equal(harness.api.getState().price, 30);
    assert.equal(harness.api.getState().customPrice, "88");
    assert.equal(harness.api.getState().doubled, 64);
  } finally {
    harness.cleanup();
  }

  const remounted = await mountDynamic(html, panel);
  try {
    const root = remounted.elements.get("ui-root");
    await pollOnce(remounted, panels, panel.job);
    assert.equal(findId(root, "ccui-ui-priceInput").value, "88");
    assert.equal(findId(root, "ccui-ui-doubledSlider").value, "64");
  } finally {
    remounted.cleanup();
  }
});

test("CCUI downstream expressions read expression-backed controls without saving until user edits, and guard against cycles", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Derived Downstream Expressions",
    ui: [
      { id: "qtySlider", type: "slider", key: "quantity", label: "Quantity", min: 0, max: 100, step: 1, value: { ref: "price" } },
      { id: "mTotal", type: "metric", label: "Doubled Quantity", value: { op: "multiply", args: [{ ref: "quantity" }, 2] } },
      { id: "mSubtotal", type: "metric", key: "subtotal", label: "Subtotal", value: { op: "multiply", args: [{ ref: "price" }, 3] } },
      { id: "mGrand", type: "metric", label: "Grand", value: { op: "add", args: [{ ref: "subtotal" }, 1] } },
    ],
    state: { price: 10 },
  });
  const saveCalls = harness => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === "save_state");
  const projection = panels.projection();
  const harness = await mountDynamic(html, panel);
  try {
    const root = harness.elements.get("ui-root");
    await pollOnce(harness, panels, panel.job);

    const sliderEl = findId(root, "ccui-ui-qtySlider");
    assert.equal(sliderEl.value, "10");
    assert.equal(metricText(root, "mTotal"), "20");
    assert.equal(metricText(root, "mSubtotal"), "30");
    assert.equal(metricText(root, "mGrand"), "31");
    assert.equal(Object.hasOwn(harness.api.getState(), "quantity"), false);
    assert.deepEqual([...harness.api.getDirty()], []);
    assert.equal(saveCalls(harness).length, 0);

    publish(projection, panel.job, { state: { price: 25 } });
    harness.advanceTimers(300); await settle();
    await pollOnce(harness, panels, panel.job);
    harness.advanceTimers(250); await settle();

    assert.equal(sliderEl.value, "25");
    assert.equal(metricText(root, "mTotal"), "50");
    assert.equal(metricText(root, "mSubtotal"), "75");
    assert.equal(metricText(root, "mGrand"), "76");
    assert.equal(Object.hasOwn(harness.api.getState(), "quantity"), false);
    assert.deepEqual([...harness.api.getDirty()], []);
    assert.equal(saveCalls(harness).length, 0);

    sliderEl.value = "12";
    sliderEl.dispatch("input");
    assert.equal(metricText(root, "mTotal"), "24");
    harness.advanceTimers(250); await settle();

    const saves = saveCalls(harness);
    assert.equal(saves.length, 1);
    assert.deepEqual({ ...saves[0].params.arguments.state }, { quantity: 12 });
    hostReply(harness, saves[0], panels.saveState(panel.job, saves[0].params.arguments.state));
    await settle();

    publish(projection, panel.job, { state: { price: 40 } });
    harness.advanceTimers(300); await settle();
    await pollOnce(harness, panels, panel.job);

    assert.equal(sliderEl.value, "12");
    assert.equal(metricText(root, "mTotal"), "24");
    assert.equal(harness.api.getState().price, 40);
    assert.equal(harness.api.getState().quantity, 12);
  } finally {
    harness.cleanup();
  }

  const cyclePanel = panels.open({
    title: "Cyclic Derived Expressions",
    ui: [
      { id: "cycA", type: "slider", key: "a", label: "A", min: 1, max: 10, step: 1, value: { ref: "b" } },
      { id: "cycB", type: "slider", key: "b", label: "B", min: 2, max: 10, step: 1, value: { ref: "a" } },
      { id: "cycSelf", type: "input", key: "selfKey", label: "Self", value: { ref: "selfKey" } },
      { id: "mCycA", type: "metric", label: "A x 2", value: { op: "multiply", args: [{ ref: "a" }, 2] } },
      { id: "mCycSelf", type: "metric", label: "Self Mirror", value: { ref: "selfKey" } },
      { id: "mHealthy", type: "metric", label: "Healthy", value: { op: "add", args: [{ ref: "base" }, 1] } },
    ],
    state: { base: 5 },
  });
  const cycleHarness = await mountDynamic(html, cyclePanel);
  try {
    const root = cycleHarness.elements.get("ui-root");
    await pollOnce(cycleHarness, panels, cyclePanel.job);
    assert.equal(findId(root, "ccui-ui-cycA").value, "1");
    assert.equal(findId(root, "ccui-ui-cycB").value, "2");
    assert.equal(findId(root, "ccui-ui-cycSelf").value, "");
    assert.equal(metricText(root, "mCycA"), "");
    assert.equal(metricText(root, "mCycSelf"), "");
    assert.equal(metricText(root, "mHealthy"), "6");
    assert.equal(saveCalls(cycleHarness).length, 0);
  } finally {
    cycleHarness.cleanup();
  }
});

test("CCUI metric patch sharing key with an interactive control preserves saved control state while dedicated metric keys still sync", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Shared Interactive Key Protection",
    ui: [
      { id: "qtySlider", type: "slider", key: "qty", label: "Quantity", min: 1, max: 10, step: 1, value: 2 },
      { id: "m1", type: "metric", key: "qty", label: "Qty Metric", value: 2 },
      { id: "mDedicated", type: "metric", key: "revenue", label: "Revenue", value: 100 },
      { id: "revenue", type: "chart", kind: "bar", labels: ["Q1"], data: [{ label: "Q1", value: 100 }] },
      { id: "acc1", type: "accordion", title: "Details", open: false, children: [
        { id: "mAcc", type: "metric", key: "acc1", label: "Acc Open", value: false },
      ] },
      { id: "btnToggle", type: "button", label: "Toggle Flag", action: { toggle: "flag" } },
      { id: "mFlag", type: "metric", key: "flag", label: "Flag", value: false },
      { id: "btnSet", type: "button", label: "Set Mode", action: { set: { mode: "pro" } } },
      { id: "mMode", type: "metric", key: "mode", label: "Mode", value: "basic" },
      { id: "cInteractive", type: "chart", key: "selectedIdx", kind: "bar", labels: ["A", "B"], data: [{ label: "A", value: 1 }, { label: "B", value: 2 }] },
      { id: "mChartSel", type: "metric", key: "selectedIdx", label: "Selected", value: 0 },
    ],
  });
  const projection = panels.projection();

  assert.deepEqual(
    panels.saveState(panel.job, { qty: 7, acc1: true, flag: true, mode: "pro", selectedIdx: 1 }),
    { status: "live", revision: 1 },
  );

  const mounted = await mountDynamic(html, panel);
  try {
    const root = mounted.elements.get("ui-root");
    await pollOnce(mounted, panels, panel.job);
    assert.equal(findId(root, "ccui-ui-qtySlider").value, "7");
    assert.equal(metricText(root, "m1"), "7");
    assert.equal(metricText(root, "mDedicated"), "100");

    assert.equal(publish(projection, panel.job, { patch: { id: "m1", set: { value: 3 } } }).delta, "");
    const sharedPatchRead = panels.read(panel.job, 1);
    assert.equal(sharedPatchRead.revision, 2);
    assert.equal(sharedPatchRead.state, undefined);
    assert.equal(panels.read(panel.job, 0).state.qty, 7);

    mounted.advanceTimers(300); await settle();
    await pollOnce(mounted, panels, panel.job);
    assert.equal(findId(root, "ccui-ui-qtySlider").value, "7");
    assert.equal(metricText(root, "m1"), "7");
    assert.equal(mounted.api.getState().qty, 7);

    assert.equal(publish(projection, panel.job, { patch: { id: "mAcc", set: { value: false } } }).delta, "");
    assert.equal(publish(projection, panel.job, { patch: { id: "mFlag", set: { value: false } } }).delta, "");
    assert.equal(publish(projection, panel.job, { patch: { id: "mMode", set: { value: "basic" } } }).delta, "");
    assert.equal(publish(projection, panel.job, { patch: { id: "mChartSel", set: { value: 0 } } }).delta, "");
    const afterInteractivePatches = panels.read(panel.job, 0).state;
    assert.equal(afterInteractivePatches.acc1, true);
    assert.equal(afterInteractivePatches.flag, true);
    assert.equal(afterInteractivePatches.mode, "pro");
    assert.equal(afterInteractivePatches.selectedIdx, 1);

    const revBeforeDedicated = panels.read(panel.job, 0).revision;
    assert.equal(publish(projection, panel.job, { patch: { id: "mDedicated", set: { value: 250 } } }).delta, "");
    const dedicatedRead = panels.read(panel.job, revBeforeDedicated);
    assert.equal(dedicatedRead.revision, revBeforeDedicated + 1);
    assert.equal(dedicatedRead.state.revenue, 250);
    assert.equal(dedicatedRead.state.qty, 7);

    mounted.advanceTimers(300); await settle();
    await pollOnce(mounted, panels, panel.job);
    assert.equal(findId(root, "ccui-ui-qtySlider").value, "7");
    assert.equal(metricText(root, "m1"), "7");
    assert.equal(metricText(root, "mDedicated"), "250");
  } finally {
    mounted.cleanup();
  }

  const remounted = await mountDynamic(html, panel);
  try {
    const root = remounted.elements.get("ui-root");
    await pollOnce(remounted, panels, panel.job);
    assert.equal(findId(root, "ccui-ui-qtySlider").value, "7");
    assert.equal(metricText(root, "m1"), "7");
    assert.equal(metricText(root, "mDedicated"), "250");
    assert.equal(remounted.api.getState().qty, 7);
    assert.equal(remounted.api.getState().revenue, 250);
  } finally {
    remounted.cleanup();
  }
});
