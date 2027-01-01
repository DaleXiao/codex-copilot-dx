import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const slider = { id: "quantity", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 };
const findAll = (root, predicate) => !root ? [] : [...(predicate(root) ? [root] : []), ...(root.children || []).flatMap(child => findAll(child, predicate))];
const findId = (root, id) => findAll(root, node => node.id === id)[0];

function fence(job, raw) { return `\`\`\`ccui ${job}\n${JSON.stringify(raw)}\n\`\`\`\n`; }
function publish(projection, job, raw) { return projection.event("response.output_text.delta", { delta: fence(job, raw) }); }

async function mcp(handler, method, params) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, { method: "POST", url: CCUI_MCP_PATH, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:2026", "content-type": "application/json" } });
  const response = await invokeAdapterRequest({}, req, handler);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

async function panelHtml() {
  const handler = createAdapterHandler({ dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } } });
  try { return (await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" })).contents[0].text; }
  finally { handler.cleanup?.(); }
}

function createPanelHarness(html, { locale = "en-US", initialNow = 1_000_000 } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  let activeElement = null;
  let nowMs = initialNow;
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
    Date: Object.assign(function FakeDate(...args) { return new Date(...args); }, { now: () => nowMs }),
    Intl: { ...Intl, NumberFormat: function NumberFormat(locales, options) { return new Intl.NumberFormat(locales ?? locale, options); } },
    navigator: { language: locale },
    document: { documentElement: { lang: "en", scrollWidth: 320 }, get activeElement() { return activeElement; }, getElementById: id => elements.get(id) ?? null,
      querySelector: selector => selector === "main" ? main : null, createElement: tag => makeElement(tag), createElementNS: (_namespace, tag) => makeElement(tag) },
    parent, ResizeObserver: class { observe() {} },
    addEventListener(type, fn) { const list = windowListeners.get(type) ?? [];list.push(fn);windowListeners.set(type, list); },
    setTimeout(fn, ms) { const id = globalThis.setTimeout(() => { timers.delete(id);scheduled.delete(id);fn(); }, ms);timers.add(id);scheduled.set(id, { fn, ms });return id; },
    clearTimeout(id) { timers.delete(id);scheduled.delete(id);globalThis.clearTimeout(id); },
  });
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { apply, uiInteractiveKeys, uiSaveState, uiSetState, getRevision() { return revision; }, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; }, getAllowed() { return [...(uiAllowedKeys || [])]; }, getRetained() { return [...uiRetainedDraftKeys]; }, getSavedKeyRevisions() { return Object.fromEntries(savedKeyRevision); }, getPanel() { return panel; } };`, context);
  return {
    elements, sent, api: context.__ccuiTest,
    advanceClock(ms) { nowMs += ms; },
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) { for (const [id, timer] of scheduled) if (timer.ms === ms) { globalThis.clearTimeout(id);timers.delete(id);scheduled.delete(id);timer.fn(); } },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id);timers.clear();scheduled.clear(); },
  };
}

async function mountPanel(html, data) {
  const harness = createPanelHarness(html), init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });await Promise.resolve();
  return harness;
}

const hostReply = (harness, request, data) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });
const hostCall = (harness, name) => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name).at(-1);
const settle = () => new Promise(resolve => setImmediate(resolve));

test("CCUI rejects pure state patches on legacy panels and keeps mounted and remounted views identical (#7)", async () => {
  const html = await panelHtml();

  // 1. Legacy panel with range + calculation
  const panels = createCcuiPanels();
  const calcPanel = panels.open({
    title: "Legacy Calculator",
    range: { label: "Units", min: 1, max: 10, step: 1, value: 3 },
    calculation: { label: "Total", metricKey: "price", operation: "multiply" },
  });
  const projection = panels.projection();
  publish(projection, calcPanel.job, { key: "price", label: "Price", value: 19 });

  const mounted = await mountPanel(html, calcPanel);
  try {
    const first = hostCall(mounted, "read_updates");
    assert.equal(first.params.arguments.since, 0);
    hostReply(mounted, first, panels.read(calcPanel.job, first.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getRevision(), 1);
    assert.equal(mounted.elements.get("range-editor").hidden, false);
    assert.equal(mounted.elements.get("calculation").hidden, false);
    assert.equal(mounted.elements.get("rows").hidden, false);
    assert.equal(mounted.elements.get("ui-root").hidden, true);
    assert.equal(mounted.elements.get("calc-value").textContent, "57");

    // Stream a pure { state: ... } record onto the legacy panel
    publish(projection, calcPanel.job, { state: { extra: 42 } });

    const inc = panels.read(calcPanel.job, 1);
    assert.equal(inc.ignored, 1);
    assert.equal(inc.ui, undefined);
    assert.equal(inc.state, undefined);
    assert.equal(inc.revision, undefined);
    assert.deepEqual(panels.saveState(calcPanel.job, { extra: 42 }), { status: "unavailable" });

    const full = panels.read(calcPanel.job, 0);
    assert.equal(full.ignored, 1);
    assert.equal(full.ui, undefined);
    assert.equal(full.state, undefined);
    assert.equal(full.revision, undefined);
    assert.equal(full.patches.length, 1);

    mounted.advanceTimers(300);await settle();
    const second = hostCall(mounted, "read_updates");
    assert.equal(second.params.arguments.since, 1);
    hostReply(mounted, second, panels.read(calcPanel.job, second.params.arguments.since));
    await settle();
    assert.equal(mounted.elements.get("range-editor").hidden, false);
    assert.equal(mounted.elements.get("calculation").hidden, false);
    assert.equal(mounted.elements.get("rows").hidden, false);
    assert.equal(mounted.elements.get("ui-root").hidden, true);
    assert.equal(mounted.elements.get("calc-value").textContent, "57");

    // Remounted client reading from since: 0 must match the mounted client identically
    const remounted = await mountPanel(html, calcPanel);
    try {
      const read = hostCall(remounted, "read_updates");
      assert.equal(read.params.arguments.since, 0);
      hostReply(remounted, read, panels.read(calcPanel.job, read.params.arguments.since));
      await settle();
      assert.equal(remounted.elements.get("range-editor").hidden, false);
      assert.equal(remounted.elements.get("calculation").hidden, false);
      assert.equal(remounted.elements.get("rows").hidden, false);
      assert.equal(remounted.elements.get("ui-root").hidden, true);
      assert.equal(remounted.elements.get("calc-value").textContent, "57");
      assert.equal(remounted.elements.get("rows").children.length, 1);
    } finally { remounted.cleanup(); }
  } finally { mounted.cleanup(); }

  // 2. Passive legacy panel (no range, no calculation)
  const passivePanel = panels.open({ title: "Passive Legacy" });
  const passiveProjection = panels.projection();
  publish(passiveProjection, passivePanel.job, { key: "price", label: "Price", value: 10 });
  publish(passiveProjection, passivePanel.job, { state: { extra: 42 } });

  const passiveInc = panels.read(passivePanel.job, 1);
  assert.equal(passiveInc.ignored, 1);
  assert.equal(passiveInc.ui, undefined);
  assert.equal(passiveInc.state, undefined);
  const passiveFull = panels.read(passivePanel.job, 0);
  assert.equal(passiveFull.ignored, 1);
  assert.equal(passiveFull.ui, undefined);
  assert.equal(passiveFull.state, undefined);
  assert.deepEqual(panels.saveState(passivePanel.job, { extra: 42 }), { status: "unavailable" });

  const passiveMounted = await mountPanel(html, passivePanel);
  try {
    hostReply(passiveMounted, hostCall(passiveMounted, "read_updates"), panels.read(passivePanel.job, 0));
    await settle();
    assert.equal(passiveMounted.elements.get("rows").hidden, false);
    assert.equal(passiveMounted.elements.get("ui-root").hidden, true);
    assert.equal(passiveMounted.elements.get("rows").children[0].children[1].textContent, "10");
  } finally { passiveMounted.cleanup(); }
});

test("CCUI legacy-to-dynamic ui migration delivers migrated state and empty ui incrementally (#8)", async () => {
  const html = await panelHtml();

  // 1. Legacy row at rev 1, then migrate to dynamic metric referencing migrated row
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Migrate With State" });
  const projection = panels.projection();
  publish(projection, panel.job, { key: "price", label: "Price", value: 19 });

  const mounted = await mountPanel(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    assert.equal(first.params.arguments.since, 0);
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getRevision(), 1);
    assert.equal(mounted.elements.get("rows").hidden, false);

    const dynamicUi = [{ id: "m", type: "metric", label: "Price", value: { ref: "price" } }];
    publish(projection, panel.job, { ui: dynamicUi });

    const delta = panels.read(panel.job, 1);
    assert.equal(delta.revision, 2);
    assert.deepEqual(delta.ui, dynamicUi);
    assert.deepEqual(delta.state, { price: 19 });

    mounted.advanceTimers(300);await settle();
    const second = hostCall(mounted, "read_updates");
    assert.equal(second.params.arguments.since, 1);
    hostReply(mounted, second, delta);
    await settle();

    assert.equal(mounted.api.getRevision(), 2);
    assert.equal(mounted.elements.get("rows").hidden, true);
    assert.equal(mounted.elements.get("ui-root").hidden, false);
    assert.equal(mounted.api.getState().price, 19);
    assert.equal(findAll(mounted.elements.get("ui-root"), node => node.className === "ui-metric-value")[0].textContent, "19");
  } finally { mounted.cleanup(); }

  // 2. Legacy panel migrating to { ui: [] } emits ui: [] to mounted clients
  const emptyTarget = panels.open({
    title: "Migrate To Empty",
    range: { label: "Units", min: 1, max: 10, step: 1, value: 2 },
  });
  const emptyProj = panels.projection();
  publish(emptyProj, emptyTarget.job, { key: "price", label: "Price", value: 7 });

  const mountedEmpty = await mountPanel(html, emptyTarget);
  try {
    const first = hostCall(mountedEmpty, "read_updates");
    hostReply(mountedEmpty, first, panels.read(emptyTarget.job, first.params.arguments.since));
    await settle();
    assert.equal(mountedEmpty.api.getRevision(), 1);
    assert.equal(mountedEmpty.elements.get("range-editor").hidden, false);

    publish(emptyProj, emptyTarget.job, { ui: [] });
    const delta = panels.read(emptyTarget.job, 1);
    assert.equal(delta.revision, 2);
    assert.deepEqual(delta.ui, []);
    assert.deepEqual(delta.state, { price: 7 });

    mountedEmpty.advanceTimers(300);await settle();
    const second = hostCall(mountedEmpty, "read_updates");
    assert.equal(second.params.arguments.since, 1);
    hostReply(mountedEmpty, second, delta);
    await settle();

    assert.equal(mountedEmpty.api.getRevision(), 2);
    assert.equal(mountedEmpty.elements.get("range-editor").hidden, true);
    assert.equal(mountedEmpty.elements.get("rows").hidden, true);
    assert.equal(mountedEmpty.elements.get("ui-root").hidden, false);
    assert.equal(mountedEmpty.api.getState().price, 7);
  } finally { mountedEmpty.cleanup(); }

  // 3. Legacy panel without any rows migrating to { ui: [] } still bumps uiRevision
  const bareLegacy = panels.open({ title: "Bare Legacy" });
  const bareProj = panels.projection();
  publish(bareProj, bareLegacy.job, { ui: [] });
  const bareRead = panels.read(bareLegacy.job, 0);
  assert.equal(bareRead.revision, 1);
  assert.deepEqual(bareRead.ui, []);
  assert.deepEqual(bareRead.state, {});
});

test("CCUI prevents legacy metrics from overwriting interactive control keys while keeping data mirroring and explicit state updates (#12)", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const ui = [
    slider,
    { id: "priceMetric", type: "metric", label: "Price", value: { ref: "price" } },
    { id: "totalMetric", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "quantity" }, { ref: "price" }] } },
  ];
  const panel = panels.open({ title: "Quote", ui, state: { price: 5 } });
  const projection = panels.projection();

  const mounted = await mountPanel(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getState().quantity, 2);

    // User edits slider to 7 and saves to backend
    const field = findId(mounted.elements.get("ui-root"), "ccui-ui-quantity");
    field.value = "7";
    field.dispatch("input");
    mounted.api.uiSaveState();
    const save = hostCall(mounted, "save_state");
    assert.deepEqual({ ...save.params.arguments.state }, { quantity: 7 });
    hostReply(mounted, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.deepEqual([...mounted.api.getDirty()], []);
    assert.equal(panels.read(panel.job, 0).state.quantity, 7);

    // >1s passes so the recent-edit grace window has expired
    mounted.advanceClock(2500);

    // Model streams legacy metric with same key as interactive slider (rev 2; save_state was rev 1)
    publish(projection, panel.job, { key: "quantity", label: "Quantity", value: 3 });
    assert.equal(panels.read(panel.job, 0).state.quantity, 7);
    const afterSaveRead = panels.read(panel.job, 1);
    assert.equal(afterSaveRead.state, undefined);
    assert.equal(afterSaveRead.patches.length, 1);
    assert.equal(afterSaveRead.revision, 2);

    // Deliver the patch-only incremental read (no state field) to verify frontend apply(patch) protects interactive keys
    mounted.advanceTimers(300);await settle();
    const afterMetric = hostCall(mounted, "read_updates");
    hostReply(mounted, afterMetric, afterSaveRead);
    await settle();

    // Mounted frontend keeps saved choice 7 and advances revision cleanly
    assert.equal(mounted.api.getState().quantity, 7);
    assert.equal(findId(mounted.elements.get("ui-root"), "ccui-ui-quantity").value, "7");
    assert.equal(mounted.api.getRevision(), afterSaveRead.revision);

    // Remounted client also sees quantity === 7
    const remounted = await mountPanel(html, panel);
    try {
      const read = hostCall(remounted, "read_updates");
      hostReply(remounted, read, panels.read(panel.job, read.params.arguments.since));
      await settle();
      assert.equal(remounted.api.getState().quantity, 7);
      assert.equal(findId(remounted.elements.get("ui-root"), "ccui-ui-quantity").value, "7");
    } finally { remounted.cleanup(); }

    // Non-interactive legacy metric { key: "price" } STILL mirrors into panel.state and updates { ref: "price" }
    publish(projection, panel.job, { key: "price", label: "Price", value: 12 });
    assert.equal(panels.read(panel.job, 0).state.price, 12);

    mounted.advanceTimers(300);await settle();
    const afterPrice = hostCall(mounted, "read_updates");
    hostReply(mounted, afterPrice, panels.read(panel.job, afterPrice.params.arguments.since));
    await settle();

    assert.equal(mounted.api.getState().price, 12);
    const metricValues = findAll(mounted.elements.get("ui-root"), node => node.className === "ui-metric-value").map(node => node.textContent);
    assert.deepEqual(metricValues, ["12", "84"]);

    // Explicit dynamic { state: { quantity: 4 } } STILL updates quantity
    publish(projection, panel.job, { state: { quantity: 4 } });
    assert.equal(panels.read(panel.job, 0).state.quantity, 4);

    mounted.advanceTimers(300);await settle();
    const afterExplicit = hostCall(mounted, "read_updates");
    hostReply(mounted, afterExplicit, panels.read(panel.job, afterExplicit.params.arguments.since));
    await settle();

    assert.equal(mounted.api.getState().quantity, 4);
    assert.equal(findId(mounted.elements.get("ui-root"), "ccui-ui-quantity").value, "4");
    const updatedValues = findAll(mounted.elements.get("ui-root"), node => node.className === "ui-metric-value").map(node => node.textContent);
    assert.deepEqual(updatedValues, ["12", "48"]);
  } finally { mounted.cleanup(); }
});

test("CCUI protects all interactive controls, accordion fallback IDs, and button action targets from legacy metric mirroring (#12)", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const ui = [
    {
      id: "layout",
      type: "stack",
      children: [
        { id: "n1", type: "input", key: "inKey", label: "Input", value: "keep" },
        { id: "n2", type: "textarea", key: "taKey", label: "Area", value: "notes" },
        { id: "n3", type: "checkbox", key: "cbKey", label: "Check", value: true },
        { id: "n4", type: "switch", key: "swKey", label: "Switch", value: true },
        { id: "n5", type: "select", key: "selKey", label: "Select", options: ["a", "b"], value: "b" },
        { id: "n6", type: "tabs", key: "tabKey", label: "Tabs", options: ["t1", "t2"], value: "t2" },
        { id: "n7", type: "radio", key: "radKey", label: "Radio", options: ["r1", "r2"], value: "r2" },
        { id: "accFallback", type: "accordion", title: "Fallback", open: true, children: [] },
        { id: "n8", type: "accordion", key: "accExplicit", title: "Explicit", open: true, children: [] },
        { id: "n9", type: "button", label: "Act", action: { set: { btnSet: 9 }, toggle: "btnToggle" } },
        { id: "c1", type: "chart", key: "chartPoint", label: "Chart", data: [{ label: "A", value: 1 }, { label: "B", value: 2 }] },
        { id: "chartNoKey", type: "chart", label: "Static Chart", data: [{ label: "A", value: 1 }, { label: "B", value: 2 }] },
        { id: "m1", type: "metric", key: "revenue", label: "Revenue", value: { ref: "revenue" } },
      ],
    },
  ];
  const panel = panels.open({ title: "Controls", ui, state: { btnSet: 9, btnToggle: true, chartPoint: 1, revenue: 10 } });
  const projection = panels.projection();

  const protectedKeys = ["inKey", "taKey", "cbKey", "swKey", "selKey", "tabKey", "radKey", "accFallback", "accExplicit", "btnSet", "btnToggle", "chartPoint"];
  const before = { ...panels.read(panel.job, 0).state };

  const mounted = await mountPanel(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    for (const key of protectedKeys) publish(projection, panel.job, { key, label: key, value: 999 });
    publish(projection, panel.job, { key: "revenue", label: "Revenue", value: 55 });
    publish(projection, panel.job, { key: "chartNoKey", label: "Static Chart", value: 77 });

    const backendState = panels.read(panel.job, 0).state;
    for (const key of protectedKeys) assert.equal(backendState[key], before[key], `backend protected key ${key} should not be overwritten`);
    assert.equal(backendState.revenue, 55);
    assert.equal(backendState.chartNoKey, 77);

    mounted.advanceTimers(300);await settle();
    const second = hostCall(mounted, "read_updates");
    hostReply(mounted, second, panels.read(panel.job, second.params.arguments.since));
    await settle();

    const frontendState = mounted.api.getState();
    for (const key of protectedKeys) assert.equal(frontendState[key], before[key], `frontend protected key ${key} should not be overwritten`);
    assert.equal(frontendState.revenue, 55);
    assert.equal(frontendState.chartNoKey, 77);

    // Frontend uiInteractiveKeys also falls back to node.id when !node.key for all 9 controls, but NOT for chart
    const fallbackNodes = [
      { id: "slId", type: "slider", label: "S", min: 0, max: 10, step: 1, value: 3 },
      { id: "inId", type: "input", label: "I", value: "x" },
      { id: "taId", type: "textarea", label: "T", value: "y" },
      { id: "cbId", type: "checkbox", label: "C", value: true },
      { id: "swId", type: "switch", label: "W", value: true },
      { id: "selId", type: "select", label: "L", options: ["a", "b"], value: "b" },
      { id: "tabId", type: "tabs", label: "B", options: ["a", "b"], value: "b" },
      { id: "radId", type: "radio", label: "R", options: ["a", "b"], value: "b" },
      { id: "accId", type: "accordion", title: "A", open: true, children: [] },
      { id: "chartIdOnly", type: "chart", label: "No Key", data: [{ label: "A", value: 1 }] },
    ];
    const fallbackKeys = mounted.api.uiInteractiveKeys(fallbackNodes);
    for (const id of ["slId", "inId", "taId", "cbId", "swId", "selId", "tabId", "radId", "accId"]) {
      assert.equal(fallbackKeys.has(id), true, `uiInteractiveKeys should fall back to id for ${id}`);
    }
    assert.equal(fallbackKeys.has("chartIdOnly"), false, "chart without key should not fall back to id");
  } finally { mounted.cleanup(); }
});

test("CCUI protects selectable chart key from legacy metric mirroring across click, keyboard, save, and remount (#12)", async () => {
  const html = await panelHtml();
  const chartPoints = root => findAll(root, node => node.tagName === "G" && node.getAttribute("role") === "button");
  const metricById = (root, id) => {
    const node = findAll(root, el => el.getAttribute("data-ui-id") === id)[0];
    return findAll(node, el => el.className === "ui-metric-value")[0]?.textContent;
  };

  for (const interaction of ["click", "Enter", " "]) {
    const panels = createCcuiPanels();
    const ui = [
      {
        id: "c1",
        type: "chart",
        key: "point",
        label: "Trend",
        data: [
          { label: "First", value: 10 },
          { label: "Second", value: 20 },
        ],
      },
      { id: "selectedMetric", type: "metric", label: "Selected", value: { ref: "point" } },
      { id: "otherMetric", type: "metric", label: "Other", value: { ref: "other" } },
    ];
    const panel = panels.open({ title: `Chart (${interaction})`, ui, state: { other: 5 } });
    const projection = panels.projection();

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      const points = chartPoints(mounted.elements.get("ui-root"));
      assert.equal(points.length, 2);
      assert.equal(points[0].getAttribute("aria-pressed"), "false");
      assert.equal(points[1].getAttribute("aria-pressed"), "false");

      // Select point index 1 via click or Enter / Space keyboard handler
      if (interaction === "click") {
        points[1].dispatch("click");
      } else {
        let prevented = false;
        points[1].dispatch("keydown", { key: interaction, preventDefault() { prevented = true; } });
        assert.equal(prevented, true);
      }

      assert.equal(mounted.api.getState().point, 1);
      assert.equal(points[0].getAttribute("aria-pressed"), "false");
      assert.equal(points[1].getAttribute("aria-pressed"), "true");
      assert.equal(metricById(mounted.elements.get("ui-root"), "selectedMetric"), "1");

      // Persist selected point index via save_state
      mounted.api.uiSaveState();
      const save = hostCall(mounted, "save_state");
      assert.deepEqual({ ...save.params.arguments.state }, { point: 1 });
      const savedResult = panels.saveState(panel.job, save.params.arguments.state);
      hostReply(mounted, save, savedResult);
      await settle();
      assert.deepEqual([...mounted.api.getDirty()], []);
      assert.equal(panels.read(panel.job, 0).state.point, 1);

      // Expire the 1s recent-edit grace window before legacy metric arrives
      mounted.advanceClock(2500);

      // Publish legacy metric colliding with chart key "point"
      publish(projection, panel.job, { key: "point", label: "Metric", value: 0 });
      assert.equal(panels.read(panel.job, 0).state.point, 1);
      const afterLegacy = panels.read(panel.job, savedResult.revision);
      assert.equal(afterLegacy.state, undefined);
      assert.equal(afterLegacy.patches.length, 1);
      assert.equal(afterLegacy.patches[0].key, "point");
      assert.equal(afterLegacy.patches[0].label, "Metric");
      assert.equal(afterLegacy.patches[0].value, 0);

      mounted.advanceTimers(300);await settle();
      const pollAfterLegacy = hostCall(mounted, "read_updates");
      hostReply(mounted, pollAfterLegacy, afterLegacy);
      await settle();

      // Legacy row updates while live UI state and rendered chart preserve index 1
      const rowsEl = mounted.elements.get("rows");
      assert.equal(rowsEl.children.length, 1);
      assert.equal(rowsEl.children[0].children[0].textContent, "Metric");
      assert.equal(rowsEl.children[0].children[1].textContent, "0");
      assert.equal(mounted.api.getState().point, 1);
      assert.equal(points[0].getAttribute("aria-pressed"), "false");
      assert.equal(points[1].getAttribute("aria-pressed"), "true");
      assert.equal(metricById(mounted.elements.get("ui-root"), "selectedMetric"), "1");
      assert.equal(mounted.api.getRevision(), afterLegacy.revision);

      // Remount (since: 0) also preserves point === 1 and receives the legacy row
      const remounted = await mountPanel(html, panel);
      try {
        const read = hostCall(remounted, "read_updates");
        assert.equal(read.params.arguments.since, 0);
        hostReply(remounted, read, panels.read(panel.job, read.params.arguments.since));
        await settle();
        assert.equal(remounted.api.getState().point, 1);
        const remountedPoints = chartPoints(remounted.elements.get("ui-root"));
        assert.equal(remountedPoints.length, 2);
        assert.equal(remountedPoints[0].getAttribute("aria-pressed"), "false");
        assert.equal(remountedPoints[1].getAttribute("aria-pressed"), "true");
        assert.equal(metricById(remounted.elements.get("ui-root"), "selectedMetric"), "1");
        const remountedRows = remounted.elements.get("rows");
        assert.equal(remountedRows.children.length, 1);
        assert.equal(remountedRows.children[0].children[0].textContent, "Metric");
        assert.equal(remountedRows.children[0].children[1].textContent, "0");
      } finally { remounted.cleanup(); }

      // Ordinary non-interactive legacy metric still mirrors into state and updates dynamic UI
      publish(projection, panel.job, { key: "other", label: "Other", value: 42 });
      assert.equal(panels.read(panel.job, 0).state.other, 42);
      assert.equal(panels.read(panel.job, 0).state.point, 1);

      mounted.advanceTimers(300);await settle();
      const pollOther = hostCall(mounted, "read_updates");
      hostReply(mounted, pollOther, panels.read(panel.job, pollOther.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getState().other, 42);
      assert.equal(mounted.api.getState().point, 1);
      assert.equal(metricById(mounted.elements.get("ui-root"), "otherMetric"), "42");

      // Explicit dynamic { state: { point: 0 } } still updates chart selection to 0
      publish(projection, panel.job, { state: { point: 0 } });
      assert.equal(panels.read(panel.job, 0).state.point, 0);

      mounted.advanceTimers(300);await settle();
      const pollExplicit = hostCall(mounted, "read_updates");
      hostReply(mounted, pollExplicit, panels.read(panel.job, pollExplicit.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getState().point, 0);
      assert.equal(points[0].getAttribute("aria-pressed"), "true");
      assert.equal(points[1].getAttribute("aria-pressed"), "false");
      assert.equal(metricById(mounted.elements.get("ui-root"), "selectedMetric"), "0");
    } finally { mounted.cleanup(); }
  }
});

test("CCUI holds revision while an interactive edit is dirty and advances cleanly after save without overwriting (#12)", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Dirty Then Saved", ui: [slider], state: { quantity: 2 } });
  const projection = panels.projection();
  const mounted = await mountPanel(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getRevision(), 0);

    // Local dirty edit before save_state completes
    mounted.api.uiSetState("quantity", 7);
    assert.deepEqual([...mounted.api.getDirty()], ["quantity"]);

    // Conflicting legacy metric arrives while edit is still dirty
    publish(projection, panel.job, { key: "quantity", label: "Quantity", value: 3 });
    assert.equal(panels.read(panel.job, 0).state.quantity, 2);

    mounted.advanceTimers(300);await settle();
    const whileDirty = hostCall(mounted, "read_updates");
    hostReply(mounted, whileDirty, panels.read(panel.job, whileDirty.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getState().quantity, 7);
    assert.equal(mounted.api.getRevision(), 0);

    // Complete save_state, advance past 1s grace window, and poll again
    mounted.api.uiSaveState();
    const save = hostCall(mounted, "save_state");
    hostReply(mounted, save, panels.saveState(panel.job, save.params.arguments.state));
    await settle();
    assert.deepEqual([...mounted.api.getDirty()], []);
    assert.equal(panels.read(panel.job, 0).state.quantity, 7);

    mounted.advanceClock(2500);
    mounted.advanceTimers(300);await settle();
    const afterSave = hostCall(mounted, "read_updates");
    const afterRead = panels.read(panel.job, afterSave.params.arguments.since);
    hostReply(mounted, afterSave, afterRead);
    await settle();
    assert.equal(mounted.api.getState().quantity, 7);
    assert.equal(mounted.api.getRevision(), afterRead.revision);
  } finally { mounted.cleanup(); }
});

test("CCUI legacy-to-dynamic migration with combined { ui, state } echoing unchanged legacy value still delivers migrated state incrementally (#8)", () => {
  const panels = createCcuiPanels();
  const panel = panels.open({ title: "Legacy Combined Migration" });
  const projection = panels.projection();

  publish(projection, panel.job, { key: "price", label: "Price", value: 100 });
  const before = panels.read(panel.job, 0);
  assert.equal(before.patches.at(-1)?.revision, 1);

  // Combined { ui, state } where state echoes the unchanged legacy row value
  publish(projection, panel.job, {
    ui: [{ type: "metric", id: "m1", label: "Price", key: "price", value: { ref: "price" } }],
    state: { price: 100 },
  });

  const incremental = panels.read(panel.job, 1);
  assert.equal(incremental.revision, 2);
  assert.ok(Array.isArray(incremental.ui));
  assert.deepEqual(incremental.state, { price: 100 });
  assert.deepEqual(panels.read(panel.job, 0).state, { price: 100 });

  // Also verify combined { ui, state } with an updated value actually applies raw.state instead of short-circuiting
  const panel2 = panels.open({ title: "Legacy Combined Migration Override" });
  publish(projection, panel2.job, { key: "price", label: "Price", value: 100 });
  publish(projection, panel2.job, {
    ui: [{ type: "metric", id: "m1", label: "Price", key: "price", value: { ref: "price" } }],
    state: { price: 120 },
  });
  const incremental2 = panels.read(panel2.job, 1);
  assert.equal(incremental2.revision, 2);
  assert.deepEqual(incremental2.state, { price: 120 });
  assert.deepEqual(panels.read(panel2.job, 0).state, { price: 120 });
});

test("CCUI allows 64 legacy metric rows to migrate directly and in two steps to dynamic UI while keeping the 64-key dynamic budget", async () => {
  const html = await panelHtml();

  // 1. Direct migration: 64 legacy rows k0..k63 -> { ui: [metric ref newTotal], state: { newTotal: 42 } }
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Direct 64 Legacy Migration" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 64);
      assert.equal(mounted.elements.get("rows").children.length, 64);

      const newUi = [{ id: "mNew", type: "metric", label: "New Total", value: { ref: "newTotal" } }];
      publish(projection, panel.job, { ui: newUi, state: { newTotal: 42 } });

      const delta = panels.read(panel.job, 64);
      assert.equal(delta.ignored, undefined);
      assert.equal(delta.revision, 65);
      assert.deepEqual(delta.ui, newUi);
      assert.deepEqual(delta.state, { newTotal: 42 });
      assert.equal(panels.read(panel.job, 0).patches.length, 64);

      mounted.advanceTimers(300); await settle();
      const second = hostCall(mounted, "read_updates");
      hostReply(mounted, second, delta);
      await settle();

      assert.equal(mounted.api.getRevision(), 65);
      assert.equal(mounted.elements.get("rows").hidden, true);
      assert.equal(mounted.elements.get("ui-root").hidden, false);
      assert.deepEqual({ ...mounted.api.getState() }, { newTotal: 42 });
      assert.equal(findAll(mounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "42");

      // Remount matches mounted identically
      const remounted = await mountPanel(html, panel);
      try {
        const read = hostCall(remounted, "read_updates");
        hostReply(remounted, read, panels.read(panel.job, read.params.arguments.since));
        await settle();
        assert.deepEqual({ ...remounted.api.getState() }, { newTotal: 42 });
        assert.equal(findAll(remounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "42");
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 2. Mixed direct migration: 64 legacy rows k0..k63 -> reuses k0 AND introduces newTotal: 42
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Mixed 64 Legacy Migration" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i + 10 });

    const mixedUi = [
      { id: "mOld", type: "metric", label: "K0", value: { ref: "k0" } },
      { id: "mNew", type: "metric", label: "New Total", value: { ref: "newTotal" } },
    ];
    publish(projection, panel.job, { ui: mixedUi, state: { newTotal: 42 } });

    const delta = panels.read(panel.job, 64);
    assert.equal(delta.ignored, undefined);
    assert.equal(delta.revision, 65);
    assert.deepEqual(delta.state, { k0: 10, newTotal: 42 });
    assert.equal(panels.read(panel.job, 0).patches.length, 64);
  }

  // 3. Two-step migration: 64 legacy rows k0..k63 -> { ui: [] } -> { ui: [metric ref newTotal], state: { newTotal: 42 } }
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Two-Step 64 Legacy Migration" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 64);

      // Step 1: { ui: [] } seeds k0..k63 as evictable legacySeededKeys
      publish(projection, panel.job, { ui: [] });
      const step1 = panels.read(panel.job, 64);
      assert.equal(step1.ignored, undefined);
      assert.equal(step1.revision, 65);
      assert.deepEqual(step1.ui, []);
      assert.equal(Object.keys(step1.state).length, 64);

      mounted.advanceTimers(300); await settle();
      const poll1 = hostCall(mounted, "read_updates");
      hostReply(mounted, poll1, step1);
      await settle();
      assert.equal(mounted.api.getRevision(), 65);
      assert.equal(Object.keys(mounted.api.getState()).length, 64);

      // Step 2: { ui: [metric ref newTotal], state: { newTotal: 42 } } evicts 1 unreferenced legacy-seeded key cleanly
      const newUi = [{ id: "mNew", type: "metric", label: "New Total", value: { ref: "newTotal" } }];
      publish(projection, panel.job, { ui: newUi, state: { newTotal: 42 } });
      const step2 = panels.read(panel.job, 65);
      assert.equal(step2.ignored, undefined);
      assert.equal(step2.revision, 66);
      assert.deepEqual(step2.ui, newUi);
      assert.equal(step2.state.newTotal, 42);
      assert.equal(Object.keys(step2.state).length, 64);
      assert.equal(Object.hasOwn(step2.state, "k63"), false);
      // Evicted legacy-seeded key MUST NOT enter retiredKeys
      assert.throws(() => panels.saveState(panel.job, { k63: 999 }), /not declared/i);

      mounted.advanceTimers(300); await settle();
      const poll2 = hostCall(mounted, "read_updates");
      hostReply(mounted, poll2, step2);
      await settle();

      assert.equal(mounted.api.getRevision(), 66);
      assert.equal(mounted.api.getState().newTotal, 42);
      assert.equal(Object.keys(mounted.api.getState()).length, 64);
      assert.equal(Object.hasOwn(mounted.api.getState(), "k63"), false);
      assert.equal(findAll(mounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "42");

      // Remount matches mounted state exactly
      const remounted = await mountPanel(html, panel);
      try {
        const read = hostCall(remounted, "read_updates");
        hostReply(remounted, read, panels.read(panel.job, read.params.arguments.since));
        await settle();
        assert.deepEqual({ ...remounted.api.getState() }, { ...mounted.api.getState() });
        assert.equal(findAll(remounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "42");
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 4. Empty UI { ui: [] } with 64 legacySeededKeys allows raw.state to evict excess legacy-seeded keys
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Empty UI Eviction" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(projection, panel.job, { ui: [] });
    publish(projection, panel.job, { state: { newTotal: 42 } });
    const read = panels.read(panel.job, 0);
    assert.equal(read.ignored, undefined);
    assert.equal(read.state.newTotal, 42);
    assert.equal(Object.keys(read.state).length, 64);
  }

  // 5. Switching from JSX program back to JSON UI with 64 legacy rows in panel.rows does not overflow 64 keys
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "JSX Back To JSON With 64 Legacy Rows" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    projection.event("response.output_text.delta", {
      delta: `\`\`\`ccui-jsx ${panel.job}\nconst [progVal] = useValue("progVal", 1);\nreturn <Metric label="Prog" value={progVal} />;\n\`\`\`\n`,
    });
    panels.saveState(panel.job, { progVal: 7 });
    publish(projection, panel.job, {
      ui: [
        { id: "mProg", type: "metric", label: "Prog", value: { ref: "progVal" } },
        { id: "mNew", type: "metric", label: "New", value: { ref: "newTotal" } },
      ],
      state: { newTotal: 42 },
    });
    const read = panels.read(panel.job, 0);
    assert.equal(read.ignored, undefined);
    assert.deepEqual(read.state, { progVal: 7, newTotal: 42 });
  }

  // 6. Real 64-key dynamic state budget is STILL strictly enforced (direct dynamic & promoted legacy keys)
  {
    const panels = createCcuiPanels();
    const fullState = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`d${i}`, i]));
    const dynPanel = panels.open({ title: "Real 64 Dynamic", ui: [], state: fullState });
    const proj = panels.projection();
    publish(proj, dynPanel.job, {
      ui: [{ id: "mExtra", type: "metric", label: "Extra", value: { ref: "extra65" } }],
      state: { extra65: 1 },
    });
    const readDyn = panels.read(dynPanel.job, 0);
    assert.equal(readDyn.ignored, 1);
    assert.equal(Object.hasOwn(readDyn.state, "extra65"), false);

    // User-saved legacy key is promoted out of legacySeededKeys and protected from eviction
    const promoted = panels.open({ title: "Promoted Legacy Key" });
    const proj2 = panels.projection();
    for (let i = 0; i < 64; i++) publish(proj2, promoted.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(proj2, promoted.job, { ui: [] });
    panels.saveState(promoted.job, { k0: 999 });
    // 63 new UI keys + promoted k0 = 64 -> succeeds and preserves k0: 999
    const ui63 = Array.from({ length: 63 }, (_, i) => ({ id: `n${i}`, type: "metric", label: `N${i}`, value: { ref: `n${i}` } }));
    publish(proj2, promoted.job, { ui: ui63 });
    assert.equal(panels.read(promoted.job, 0).ignored, undefined);
    assert.equal(panels.read(promoted.job, 0).state.k0, 999);
    // 64 new UI keys + promoted k0 = 65 -> MUST be rejected
    const ui64 = Array.from({ length: 64 }, (_, i) => ({ id: `x${i}`, type: "metric", label: `X${i}`, value: { ref: `x${i}` } }));
    publish(proj2, promoted.job, { ui: ui64 });
    assert.equal(panels.read(promoted.job, 0).ignored, 1);
    assert.equal(panels.read(promoted.job, 0).state.k0, 999);
  }
});

test("CCUI mounted client applies state-only legacy-seeded eviction, preserves pending/saved edits, and atomically rejects over-64 state", async () => {
  const html = await panelHtml();

  // 1. State-only eviction after { ui: [] } advances mounted client from rev 65 -> rev 66 and converges with remount (since: 0)
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "State-Only Eviction" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(projection, panel.job, { ui: [] });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      assert.equal(first.params.arguments.since, 0);
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 65);
      assert.equal(Object.keys(mounted.api.getState()).length, 64);
      assert.equal(mounted.api.getAllowed().length, 64);

      // State-only update evicts one legacy-seeded key (k0) and adds new_key at rev 66; incremental read omits `ui`
      publish(projection, panel.job, { state: { new_key: 42 } });
      const inc = panels.read(panel.job, 65);
      assert.equal(inc.ignored, undefined);
      assert.equal(inc.revision, 66);
      assert.equal(inc.ui, undefined);
      assert.equal(inc.state.new_key, 42);
      assert.equal(Object.keys(inc.state).length, 64);
      assert.equal(Object.hasOwn(inc.state, "k0"), false);

      mounted.advanceTimers(300); await settle();
      const second = hostCall(mounted, "read_updates");
      assert.equal(second.params.arguments.since, 65);
      hostReply(mounted, second, inc);
      await settle();

      assert.equal(mounted.api.getRevision(), 66);
      assert.equal(mounted.api.getState().new_key, 42);
      assert.equal(Object.hasOwn(mounted.api.getState(), "k0"), false);
      assert.equal(Object.keys(mounted.api.getState()).length, 64);
      assert.equal(mounted.api.getAllowed().length, 64);
      assert.equal(mounted.api.getAllowed().includes("new_key"), true);
      assert.equal(mounted.api.getAllowed().includes("k0"), false);

      // Next poll uses cursor 66
      mounted.advanceTimers(300); await settle();
      assert.equal(hostCall(mounted, "read_updates").params.arguments.since, 66);

      // Remounted client (since: 0) converges identically
      const remounted = await mountPanel(html, panel);
      try {
        const read = hostCall(remounted, "read_updates");
        assert.equal(read.params.arguments.since, 0);
        hostReply(remounted, read, panels.read(panel.job, read.params.arguments.since));
        await settle();
        assert.equal(remounted.api.getRevision(), 66);
        assert.deepEqual({ ...remounted.api.getState() }, { ...mounted.api.getState() });
        assert.deepEqual([...remounted.api.getAllowed()].sort(), [...mounted.api.getAllowed()].sort());
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 2. Legitimate pending (dirtyUiState) edit survives state-only eviction of another legacy-seeded key and saves cleanly
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Dirty Survives State-Only Eviction" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(projection, panel.job, { ui: [] });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 65);

      // User has a pending unsaved edit on k5
      mounted.api.uiSetState("k5", 999);
      assert.deepEqual([...mounted.api.getDirty()], ["k5"]);

      // Server evicts k0 and adds new_key: 42 at rev 66 (k5 is still 5 on backend)
      publish(projection, panel.job, { state: { new_key: 42 } });
      mounted.advanceTimers(300); await settle();
      const poll = hostCall(mounted, "read_updates");
      hostReply(mounted, poll, panels.read(panel.job, poll.params.arguments.since));
      await settle();

      assert.equal(mounted.api.getState().new_key, 42);
      assert.equal(mounted.api.getState().k5, 999);
      assert.equal(Object.hasOwn(mounted.api.getState(), "k0"), false);
      assert.deepEqual([...mounted.api.getDirty()], ["k5"]);

      // Debounce saves k5: 999 -> rev 67; follow-up poll confirms k5 and advances revision to 67
      mounted.advanceTimers(250); await settle();
      const save = hostCall(mounted, "save_state");
      assert.ok(save);
      assert.deepEqual({ ...save.params.arguments.state }, { k5: 999 });
      hostReply(mounted, save, panels.saveState(panel.job, save.params.arguments.state));
      await settle();
      assert.deepEqual([...mounted.api.getDirty()], []);

      mounted.advanceTimers(300); await settle();
      const confirm = hostCall(mounted, "read_updates");
      hostReply(mounted, confirm, panels.read(panel.job, confirm.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 67);
      assert.equal(mounted.api.getState().k5, 999);
      assert.equal(mounted.api.getState().new_key, 42);
    } finally { mounted.cleanup(); }
  }

  // 3. Confirmed savedKeyRevision edit survives stale state-only eviction snapshot
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Saved Survives State-Only Eviction" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(projection, panel.job, { ui: [] });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(mounted.api.getRevision(), 65);

      // Server evicts k0 and adds new_key at rev 66 (snapshot captured before user's save)
      publish(projection, panel.job, { state: { new_key: 42 } });
      const staleRev66 = panels.read(panel.job, 65);
      assert.equal(staleRev66.revision, 66);
      assert.equal(staleRev66.state.k5, 5);

      // User edits and saves k5: 777 at rev 67 before receiving rev 66
      mounted.api.uiSetState("k5", 777);
      mounted.api.uiSaveState();
      const save = hostCall(mounted, "save_state");
      hostReply(mounted, save, panels.saveState(panel.job, save.params.arguments.state));
      await settle();
      assert.equal(mounted.api.getSavedKeyRevisions().k5, 67);

      // Deliver older rev 66 state-only eviction snapshot -> evicts k0, applies new_key, keeps saved k5: 777
      mounted.advanceTimers(300); await settle();
      const poll66 = hostCall(mounted, "read_updates");
      hostReply(mounted, poll66, staleRev66);
      await settle();
      assert.equal(mounted.api.getRevision(), 66);
      assert.equal(mounted.api.getState().new_key, 42);
      assert.equal(mounted.api.getState().k5, 777);
      assert.equal(Object.hasOwn(mounted.api.getState(), "k0"), false);
      assert.equal(mounted.api.getSavedKeyRevisions().k5, 67);

      // Next poll delivers rev 67 -> confirms k5 and clears savedKeyRevision
      mounted.advanceTimers(300); await settle();
      const poll67 = hostCall(mounted, "read_updates");
      assert.equal(poll67.params.arguments.since, 66);
      hostReply(mounted, poll67, panels.read(panel.job, 66));
      await settle();
      assert.equal(mounted.api.getRevision(), 67);
      assert.equal(mounted.api.getState().k5, 777);
      assert.deepEqual({ ...mounted.api.getSavedKeyRevisions() }, {});
    } finally { mounted.cleanup(); }
  }

  // 4. Over-64 authoritative state is rejected atomically on state-only path without evicting drafts
  {
    // 4a: 65 keys in state-only snapshot on { ui: [] }
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Over 64 Snapshot Reject" });
    const projection = panels.projection();
    for (let i = 0; i < 64; i++) publish(projection, panel.job, { key: `k${i}`, label: `K${i}`, value: i });
    publish(projection, panel.job, { ui: [] });

    const mounted = await mountPanel(html, panel);
    try {
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      mounted.api.uiSetState("k1", 111);

      const over65 = Object.fromEntries([...Array.from({ length: 64 }, (_, i) => [`k${i}`, i]), ["extra65", 65]]);
      mounted.advanceTimers(300); await settle();
      const poll = hostCall(mounted, "read_updates");
      hostReply(mounted, poll, { patches: [], status: "live", revision: 66, state: over65 });
      await settle();

      assert.equal(mounted.api.getRevision(), 65);
      assert.equal(mounted.api.getState().k1, 111);
      assert.equal(Object.hasOwn(mounted.api.getState(), "extra65"), false);
      assert.deepEqual([...mounted.api.getDirty()], ["k1"]);
      assert.equal(mounted.api.getAllowed().length, 64);
    } finally { mounted.cleanup(); }

    // 4b: 63 UI keys + 1 retained dirty draft + 2 new keys in state-only snapshot (63 + 2 = 65 > 64)
    const panels2 = createCcuiPanels();
    const panel2 = panels2.open({
      title: "JSON UI Over-64 Atomic Reject",
      ui: [{ id: "memo", type: "input", key: "memo", label: "Memo" }],
    });
    const proj2 = panels2.projection();
    const mounted2 = await mountPanel(html, panel2);
    try {
      const first = hostCall(mounted2, "read_updates");
      hostReply(mounted2, first, panels2.read(panel2.job, first.params.arguments.since));
      await settle();

      mounted2.api.uiSetState("memo", "keep intact");
      const refs63 = Array.from({ length: 63 }, (_, i) => ({ id: `m${i}`, type: "metric", label: `M${i}`, value: { ref: `k${i}` } }));
      publish(proj2, panel2.job, { ui: refs63 });
      mounted2.advanceTimers(300); await settle();
      const layoutPoll = hostCall(mounted2, "read_updates");
      hostReply(mounted2, layoutPoll, panels2.read(panel2.job, layoutPoll.params.arguments.since));
      await settle();
      assert.equal(mounted2.api.getRevision(), 1);
      assert.deepEqual([...mounted2.api.getRetained()], ["memo"]);

      mounted2.advanceTimers(300); await settle();
      const overPoll = hostCall(mounted2, "read_updates");
      hostReply(mounted2, overPoll, { patches: [], status: "live", revision: 2, state: { fresh1: 1, fresh2: 2 } });
      await settle();

      assert.equal(mounted2.api.getRevision(), 1);
      assert.equal(mounted2.api.getState().memo, "keep intact");
      assert.equal(mounted2.api.getState().fresh1, undefined);
      assert.equal(mounted2.api.getState().fresh2, undefined);
      assert.equal(mounted2.api.getAllowed().length, 64);
      assert.equal(mounted2.api.getAllowed().includes("memo"), true);
      assert.deepEqual([...mounted2.api.getDirty()], ["memo"]);
      assert.deepEqual([...mounted2.api.getRetained()], ["memo"]);
    } finally { mounted2.cleanup(); }
  }
});
