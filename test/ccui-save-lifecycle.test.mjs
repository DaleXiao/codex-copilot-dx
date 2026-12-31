import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

const slider = { id: "quantity", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 };
const metric = { id: "total", type: "metric", label: "Total", value: { op: "multiply", args: [{ ref: "quantity" }, { ref: "price" }] } };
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

function createPanelHarness(html, { locale = "en-US" } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  let activeElement = null;
  let now = 1_700_000_000_000;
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
      blur() { if (activeElement === this) activeElement = null; },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); },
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
  const FakeDate = Object.assign(function (...args) { return args.length ? new Date(...args) : new Date(now); }, { now: () => now, parse: Date.parse, UTC: Date.UTC });
  FakeDate.prototype = Date.prototype;
  const context = vm.createContext({
    Date: FakeDate,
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
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { uiSaveState, uiFlushSave, uiSetState, uiAction, uiNormalizeStateValue, uiParseNumericValue, renderDynamic, getRevision() { return revision; }, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; }, getSavedKeyRevisions() { return Object.fromEntries(savedKeyRevision); } };`, context);
  return {
    elements, sent, api: context.__ccuiTest,
    advanceClock(ms) { now += ms; },
    scheduledMs() { return [...scheduled.values()].map(item => item.ms); },
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) {
      for (const [id, timer] of [...scheduled]) {
        if (timer.ms === ms) {
          globalThis.clearTimeout(id);
          timers.delete(id);
          scheduled.delete(id);
          timer.fn();
        }
      }
    },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); scheduled.clear(); },
  };
}

async function mountDynamic(html, data) {
  const harness = createPanelHarness(html);
  const init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });
  await Promise.resolve();
  return harness;
}

const hostReply = (harness, request, data) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });
const hostCalls = (harness, name) => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name);
const hostCall = (harness, name) => hostCalls(harness, name).at(-1);
const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

test("CCUI #4: stale read_updates (>1s after save_state) preserves saved choice and catches up once on complete", async () => {
  const html = await panelHtml();
  const harness = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000401",
    title: "Stale Snapshot",
    ui: [slider, metric],
    state: { quantity: 2, price: 5 },
  });
  try {
    const initialRead = hostCall(harness, "read_updates");
    assert.ok(initialRead);
    assert.equal(initialRead.params.arguments.since, 0);

    // User saves quantity=7 -> backend bumps to revision 2 while initialRead is still in flight.
    harness.api.uiSetState("quantity", 7);
    harness.api.uiSaveState();
    const saveReq = hostCall(harness, "save_state");
    assert.deepEqual({ ...saveReq.params.arguments.state }, { quantity: 7 });
    hostReply(harness, saveReq, { status: "complete", revision: 2 });
    await settle();
    assert.deepEqual(plain(harness.api.getDirty()), []);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), { quantity: 2 });
    // Global read cursor must NOT jump to savedRev (2).
    assert.equal(harness.api.getRevision(), 0);

    // Expire the 1000ms recentUiState window before the stale rev-1 snapshot arrives.
    harness.advanceClock(2500);
    hostReply(harness, initialRead, {
      patches: [],
      state: { quantity: 2, price: 10 },
      status: "complete",
      revision: 1,
    });
    await settle();

    // Saved key stays 7, non-saved key updates to 10, and follow() issues one catch-up read.
    assert.equal(harness.api.getState().quantity, 7);
    assert.equal(harness.api.getState().price, 10);
    assert.equal(harness.api.getRevision(), 1);
    const readsAfterStale = hostCalls(harness, "read_updates");
    assert.equal(readsAfterStale.length, 2);
    assert.equal(readsAfterStale[1].params.arguments.since, 1);

    // Catch-up read delivers any model update that raced between rev 1 and rev 2.
    hostReply(harness, readsAfterStale[1], {
      patches: [],
      ui: [slider, metric, { id: "raced", type: "badge", text: "Synced" }],
      state: { quantity: 7, price: 10 },
      status: "complete",
      revision: 2,
    });
    await settle();

    assert.equal(harness.api.getState().quantity, 7);
    assert.equal(harness.api.getState().price, 10);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), {});
    assert.equal(findAll(harness.elements.get("ui-root"), node => node.textContent === "Synced").length, 1);
    assert.equal(hostCalls(harness, "read_updates").length, 2);
  } finally {
    harness.cleanup();
  }

  // Catch-up must never loop more than once even if the catch-up reply is also stale.
  const bounded = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000402",
    title: "Bounded Catch-Up",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    const firstRead = hostCall(bounded, "read_updates");
    bounded.api.uiSetState("quantity", 8);
    bounded.api.uiSaveState();
    hostReply(bounded, hostCall(bounded, "save_state"), { status: "complete", revision: 2 });
    await settle();
    bounded.advanceClock(2500);
    hostReply(bounded, firstRead, { patches: [], state: { quantity: 2 }, status: "complete", revision: 1 });
    await settle();
    assert.equal(hostCalls(bounded, "read_updates").length, 2);
    hostReply(bounded, hostCalls(bounded, "read_updates")[1], { patches: [], state: { quantity: 2 }, status: "complete", revision: 1 });
    await settle();
    assert.equal(bounded.api.getState().quantity, 8);
    assert.equal(hostCalls(bounded, "read_updates").length, 2);
  } finally {
    bounded.cleanup();
  }
});

test("CCUI #4: save_state does not advance global read cursor so intervening model UI updates are still fetched", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({ title: "No Skip", ui: [slider], state: { quantity: 2 } });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    // Advance read cursor to revision 1 first (since > 0 is where backend filters ui by uiRevision > since).
    publish(projection, opened.job, { state: { quantity: 3 } });
    const read0 = hostCall(harness, "read_updates");
    hostReply(harness, read0, panels.read(opened.job, read0.params.arguments.since));
    await settle();
    assert.equal(harness.api.getRevision(), 1);
    assert.equal(harness.api.getState().quantity, 3);

    // Model pushes a UI update at revision 2 BEFORE client polls again.
    publish(projection, opened.job, {
      ui: [slider, { id: "model-note", type: "heading", text: "Model rev 2 UI" }],
    });
    assert.equal(panels.read(opened.job, 1).revision, 2);

    // User saves quantity=9 -> backend bumps panel revision to 3.
    harness.api.uiSetState("quantity", 9);
    harness.api.uiSaveState();
    const saveReq = hostCall(harness, "save_state");
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(harness.api.getRevision(), 1);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), { quantity: 3 });

    // Next poll uses since: 1 (NOT 3), so backend delivers the rev-2 UI update alongside rev-3 state.
    harness.advanceClock(2500);
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    assert.equal(read1.params.arguments.since, 1);
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();

    assert.equal(harness.api.getState().quantity, 9);
    assert.equal(harness.api.getRevision(), 3);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), {});
    assert.equal(findAll(harness.elements.get("ui-root"), node => node.textContent === "Model rev 2 UI").length, 1);
  } finally {
    harness.cleanup();
  }
});

test("CCUI #4: stale patches are skipped without blocking and newer post-save model updates still apply", async () => {
  const html = await panelHtml();
  const harness = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000403",
    title: "Stale Patch",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();

    harness.api.uiSetState("quantity", 7);
    harness.api.uiSaveState();
    hostReply(harness, hostCall(harness, "save_state"), { status: "live", revision: 2 });
    await settle();
    harness.advanceClock(2500);

    // Stale patch at revision 1 arrives >1s after save at revision 2.
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [{ revision: 1, key: "quantity", label: "Quantity", value: 3 }],
      status: "live",
      revision: 1,
    });
    await settle();
    assert.equal(harness.api.getState().quantity, 7);
    assert.equal(harness.api.getRevision(), 1);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), { quantity: 2 });

    // Newer model state at revision 3 (>= savedRev 2) clears savedKeyRevision and updates quantity.
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { quantity: 5 },
      status: "complete",
      revision: 3,
    });
    await settle();
    assert.equal(harness.api.getState().quantity, 5);
    assert.deepEqual(plain(harness.api.getSavedKeyRevisions()), {});
  } finally {
    harness.cleanup();
  }

  // uiClearProgram (program: null) and uiTakeover clear savedKeyRevision.
  const clearHarness = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000404",
    title: "Clear SavedKeyRevision",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(clearHarness, hostCall(clearHarness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();
    clearHarness.api.uiSetState("quantity", 6);
    clearHarness.api.uiSaveState();
    hostReply(clearHarness, hostCall(clearHarness, "save_state"), { status: "live", revision: 2 });
    await settle();
    assert.deepEqual(plain(clearHarness.api.getSavedKeyRevisions()), { quantity: 2 });

    clearHarness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { job: "00000000-0000-0000-0000-000000000404", title: "Takeover", revision: 3, ui: [slider], state: { quantity: 4 } } },
    });
    await settle();
    assert.deepEqual(plain(clearHarness.api.getSavedKeyRevisions()), {});
    assert.equal(clearHarness.api.getState().quantity, 4);

    clearHarness.api.uiSetState("quantity", 8);
    clearHarness.api.uiSaveState();
    hostReply(clearHarness, hostCall(clearHarness, "save_state"), { status: "live", revision: 4 });
    await settle();
    assert.deepEqual(plain(clearHarness.api.getSavedKeyRevisions()), { quantity: 4 });

    clearHarness.advanceTimers(300);
    await settle();
    hostReply(clearHarness, hostCall(clearHarness, "read_updates"), { patches: [], program: null, status: "complete", revision: 5 });
    await settle();
    assert.deepEqual(plain(clearHarness.api.getSavedKeyRevisions()), {});
  } finally {
    clearHarness.cleanup();
  }
});

test("CCUI #5: ui/resource-teardown flushes debounced dirty state, awaits in-flight saves, bounds hang, and ACKs clean teardown immediately", async () => {
  const html = await panelHtml();

  // (a) Debounced dirty edit (within 250ms) triggers immediate save_state and waits for reply before ACK.
  const debounced = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000501",
    title: "Debounced Teardown",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(debounced, hostCall(debounced, "read_updates"), { patches: [], status: "complete", revision: 0 });
    await settle();

    debounced.api.uiSetState("quantity", 6);
    assert.equal(hostCall(debounced, "save_state"), undefined);
    assert.equal(debounced.scheduledMs().includes(250), true);

    debounced.postFromParent({ jsonrpc: "2.0", id: 901, method: "ui/resource-teardown", params: {} });
    const saveReq = hostCall(debounced, "save_state");
    assert.ok(saveReq, "teardown should immediately flush debounced dirty state");
    assert.deepEqual({ ...saveReq.params.arguments.state }, { quantity: 6 });
    assert.equal(debounced.scheduledMs().includes(250), false);
    assert.equal(debounced.sent.some(msg => msg.id === 901), false);

    hostReply(debounced, saveReq, { status: "complete", revision: 1 });
    await settle();
    const ack = debounced.sent.find(msg => msg.id === 901);
    assert.deepEqual(plain(ack), { jsonrpc: "2.0", id: 901, result: {} });
    assert.equal(debounced.scheduledMs().includes(1500), false);
  } finally {
    debounced.cleanup();
  }

  // (b1) Single in-flight save_state is awaited without sending a duplicate save before teardown ACK.
  const inflightSingle = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000505",
    title: "In-flight Single Teardown",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(inflightSingle, hostCall(inflightSingle, "read_updates"), { patches: [], status: "complete", revision: 0 });
    await settle();

    inflightSingle.api.uiSetState("quantity", 5);
    inflightSingle.api.uiSaveState();
    const onlySave = hostCall(inflightSingle, "save_state");
    assert.equal(hostCalls(inflightSingle, "save_state").length, 1);

    inflightSingle.postFromParent({ jsonrpc: "2.0", id: 906, method: "ui/resource-teardown", params: {} });
    assert.equal(hostCalls(inflightSingle, "save_state").length, 1);
    assert.equal(inflightSingle.sent.some(msg => msg.id === 906), false);

    hostReply(inflightSingle, onlySave, { status: "complete", revision: 1 });
    await settle();
    assert.equal(hostCalls(inflightSingle, "save_state").length, 1);
    assert.deepEqual(plain(inflightSingle.sent.find(msg => msg.id === 906)), { jsonrpc: "2.0", id: 906, result: {} });
    assert.equal(inflightSingle.scheduledMs().includes(1500), false);
  } finally {
    inflightSingle.cleanup();
  }

  // (b2) In-flight save_state with a second edit while in-flight flushes the chained save before teardown ACK.
  const inflight = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000502",
    title: "In-flight Teardown",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(inflight, hostCall(inflight, "read_updates"), { patches: [], status: "complete", revision: 0 });
    await settle();

    inflight.api.uiSetState("quantity", 5);
    inflight.api.uiSaveState();
    const firstSave = hostCall(inflight, "save_state");
    assert.deepEqual({ ...firstSave.params.arguments.state }, { quantity: 5 });

    // User makes a second edit while first save is still in flight.
    inflight.api.uiSetState("quantity", 9);
    inflight.postFromParent({ jsonrpc: "2.0", id: 902, method: "ui/resource-teardown", params: {} });
    assert.equal(inflight.sent.some(msg => msg.id === 902), false);

    // First save resolves -> chained save for quantity=9 must fire before ACK.
    hostReply(inflight, firstSave, { status: "complete", revision: 1 });
    await settle();
    const saves = hostCalls(inflight, "save_state");
    assert.equal(saves.length, 2);
    assert.deepEqual({ ...saves[1].params.arguments.state }, { quantity: 9 });
    assert.equal(inflight.sent.some(msg => msg.id === 902), false);

    hostReply(inflight, saves[1], { status: "complete", revision: 2 });
    await settle();
    assert.deepEqual(plain(inflight.sent.find(msg => msg.id === 902)), { jsonrpc: "2.0", id: 902, result: {} });
    assert.equal(inflight.scheduledMs().includes(1500), false);
  } finally {
    inflight.cleanup();
  }

  // (c) Unresponsive host during teardown still ACKs after bounded 1500ms timeout without hanging.
  const unresponsive = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000503",
    title: "Timeout Teardown",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(unresponsive, hostCall(unresponsive, "read_updates"), { patches: [], status: "complete", revision: 0 });
    await settle();

    unresponsive.api.uiSetState("quantity", 4);
    unresponsive.postFromParent({ jsonrpc: "2.0", id: 903, method: "ui/resource-teardown", params: {} });
    assert.ok(hostCall(unresponsive, "save_state"));
    assert.equal(unresponsive.sent.some(msg => msg.id === 903), false);
    assert.equal(unresponsive.scheduledMs().includes(1500), true);

    unresponsive.advanceTimers(1500);
    await settle();
    assert.deepEqual(plain(unresponsive.sent.find(msg => msg.id === 903)), { jsonrpc: "2.0", id: 903, result: {} });
  } finally {
    unresponsive.cleanup();
  }

  // (d) Clean teardown with no dirty edits ACKs synchronously and immediately.
  const clean = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000504",
    title: "Clean Teardown",
    ui: [slider],
    state: { quantity: 2 },
  });
  try {
    hostReply(clean, hostCall(clean, "read_updates"), { patches: [], status: "complete", revision: 0 });
    await settle();

    clean.postFromParent({ jsonrpc: "2.0", id: 904, method: "ui/resource-teardown", params: {} });
    assert.deepEqual(plain(clean.sent.find(msg => msg.id === 904)), { jsonrpc: "2.0", id: 904, result: {} });
    assert.equal(hostCall(clean, "save_state"), undefined);
    assert.equal(clean.scheduledMs().includes(1500), false);
  } finally {
    clean.cleanup();
  }
});

test("CCUI #13: clearing numeric input with valueAsNumber=NaN sets empty string, clears metric, persists, and stays empty after blur/re-render", async () => {
  const panels = createCcuiPanels();
  const numberInput = { id: "price", type: "input", key: "price", label: "Price", inputType: "number", value: 25 };
  const doubled = { id: "double", type: "metric", label: "Double", value: { op: "multiply", args: [{ ref: "price" }, 2] } };
  const opened = panels.open({ title: "Number Input", ui: [numberInput, doubled] });
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const field = findId(root, "ccui-ui-price");
    const metricValue = () => findAll(root, node => node.className === "ui-metric-value")[0].textContent;
    assert.equal(field.value, "25");
    assert.equal(field.valueAsNumber, 25);
    assert.equal(metricValue(), "50");

    // Focus and clear the numeric input -> browser reports value === "" and valueAsNumber === NaN.
    field.focus();
    field.value = "";
    assert.equal(Number.isNaN(field.valueAsNumber), true);
    field.dispatch("input");

    assert.equal(harness.api.getState().price, "");
    assert.equal(metricValue(), "");
    assert.deepEqual(plain(harness.api.getDirty()), ["price"]);

    // Debounced save persists "" to backend.
    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual({ ...saveReq.params.arguments.state }, { price: "" });
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.price, "");
    assert.deepEqual(plain(harness.api.getDirty()), []);

    // Blur and re-render must keep the field empty instead of snapping back to stale 25.
    field.blur();
    harness.api.renderDynamic();
    assert.equal(field.value, "");
    assert.equal(metricValue(), "");

    // Typing a new valid number restores numeric state and dependent calculation.
    field.focus();
    field.value = "12.5";
    field.dispatch("input");
    assert.equal(harness.api.getState().price, 12.5);
    assert.equal(metricValue(), "25");

    field.value = "0";
    field.dispatch("input");
    assert.equal(harness.api.getState().price, 0);
    assert.equal(metricValue(), "0");
  } finally {
    harness.cleanup();
  }
});

test("CCUI advances read revision cleanly when a follow-up read confirms saved state even after skipping an older patch (#4)", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Confirm Saved Revision",
    ui: [{ id: "qty", type: "slider", key: "quantity", label: "Quantity", min: 1, max: 10, step: 1, value: 2 }],
    state: { quantity: 2 },
  });
  const harness = await mountDynamic(html, opened);
  try {
    const read0 = hostCall(harness, "read_updates");
    hostReply(harness, read0, panels.read(opened.job, 0));
    await settle();
    assert.equal(harness.api.getRevision(), 0);

    // User edits and saves -> backend revision bumps to 2 (after an earlier rev-1 patch).
    const slider = findId(harness.elements.get("ui-root"), "ccui-ui-qty");
    slider.value = "7";
    slider.dispatch("input");
    harness.api.uiSaveState();
    const saveReq = hostCall(harness, "save_state");
    hostReply(harness, saveReq, { status: "live", revision: 2 });
    await settle();

    // Advance past 1s grace window; follow-up read carries stale rev-1 patch + confirmed rev-2 state matching local 7.
    harness.advanceClock(2500);
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, {
      status: "live",
      revision: 2,
      ui: opened.ui,
      state: { quantity: 7 },
      patches: [{ revision: 1, key: "quantity", label: "Quantity", value: 3 }],
    });
    await settle();

    assert.equal(harness.api.getState().quantity, 7);
    assert.equal(harness.api.getRevision(), 2);
  } finally {
    harness.cleanup();
  }
});

test("CCUI #8: number input rejects invalid drafts without mutating state/metrics/save, preserves draft across re-render, supports clearing and external actions", async () => {
  const panels = createCcuiPanels();
  const countInput = { id: "count", type: "input", key: "count", label: "Count", inputType: "number", min: 0, max: 10, step: 2, value: 4 };
  const derived = { id: "scaled", type: "metric", label: "Scaled", value: { op: "multiply", args: [{ ref: "count" }, 10] } };
  const otherInput = { id: "note", type: "input", key: "note", label: "Note", value: "ok" };
  const setValidBtn = { id: "setEight", type: "button", label: "Set 8", action: { set: { count: 8 } } };
  const resetSameBtn = { id: "keepEight", type: "button", label: "Keep 8", action: { set: { count: 8 } } };
  const clampBtn = { id: "setNinetyNine", type: "button", label: "Set 99", action: { set: { count: 99 } } };
  const opened = panels.open({
    title: "Constrained Number Input",
    ui: [countInput, derived, otherInput, setValidBtn, resetSameBtn, clampBtn],
  });
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const field = findId(root, "ccui-ui-count");
    const hint = findId(root, "ccui-ui-count-hint");
    const metricValue = () => findAll(root, node => node.className === "ui-metric-value")[0].textContent;
    const byUiId = id => findAll(root, node => node.getAttribute("data-ui-id") === id)[0];

    assert.equal(field.value, "4");
    assert.equal(field.getAttribute("min"), "0");
    assert.equal(field.getAttribute("max"), "10");
    assert.equal(field.getAttribute("step"), "2");
    assert.equal(field.getAttribute("aria-invalid"), null);
    assert.equal(hint.hidden, true);
    assert.equal(metricValue(), "40");

    // Above max (12), below min (-2), off step (3), partial draft ("-")
    for (const draft of ["12", "-2", "3", "-"]) {
      field.focus();
      field.value = draft;
      field.dispatch("input");

      assert.equal(harness.api.getState().count, 4, `draft "${draft}" must not mutate uiState`);
      assert.equal(metricValue(), "40", `draft "${draft}" must not mutate derived metric`);
      assert.deepEqual(plain(harness.api.getDirty()), [], `draft "${draft}" must not mark dirty`);
      harness.advanceTimers(250);
      assert.equal(hostCall(harness, "save_state"), undefined, `draft "${draft}" must not call save_state`);
      assert.equal(field.getAttribute("aria-invalid"), "true");
      assert.equal(field.getAttribute("aria-describedby"), hint.id);
      assert.equal(hint.hidden, false);
      assert.match(hint.textContent, /0.*10/);

      // Re-rendering (even after blur or unrelated input edit) must NOT clobber the user's draft
      field.blur();
      harness.api.renderDynamic();
      assert.equal(field.value, draft);
      assert.equal(field.getAttribute("aria-invalid"), "true");
      assert.equal(hint.hidden, false);
    }

    // Real-browser incomplete input (value === "" with validity.badInput === true) is treated as invalid draft, NOT clear
    field.focus();
    field.value = "";
    field.validity = { badInput: true };
    field.dispatch("input");
    assert.equal(harness.api.getState().count, 4);
    assert.equal(metricValue(), "40");
    assert.equal(field.getAttribute("aria-invalid"), "true");
    assert.equal(hint.hidden, false);
    assert.deepEqual(plain(harness.api.getDirty()), []);
    field.validity = { badInput: false };

    // Valid input (6) clears aria-invalid and hint, updates state & metric, and triggers save_state
    field.value = "6";
    field.dispatch("input");
    assert.equal(field.getAttribute("aria-invalid"), null);
    assert.equal(field.getAttribute("aria-describedby"), null);
    assert.equal(hint.hidden, true);
    assert.equal(harness.api.getState().count, 6);
    assert.equal(metricValue(), "60");
    assert.deepEqual(plain(harness.api.getDirty()), ["count"]);

    harness.advanceTimers(250);
    const saveValid = hostCall(harness, "save_state");
    assert.ok(saveValid);
    assert.deepEqual({ ...saveValid.params.arguments.state }, { count: 6 });
    hostReply(harness, saveValid, panels.saveState(opened.job, saveValid.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.count, 6);
    assert.deepEqual(plain(harness.api.getDirty()), []);

    // Clearing to "" clears invalid state, sets uiState to "", saves "", and stays empty (PR #201 contract)
    field.value = "12";
    field.dispatch("input");
    assert.equal(field.getAttribute("aria-invalid"), "true");
    field.value = "";
    field.dispatch("input");
    assert.equal(field.getAttribute("aria-invalid"), null);
    assert.equal(hint.hidden, true);
    assert.equal(harness.api.getState().count, "");
    assert.equal(metricValue(), "");
    harness.advanceTimers(250);
    const saveEmpty = hostCall(harness, "save_state");
    assert.deepEqual({ ...saveEmpty.params.arguments.state }, { count: "" });
    hostReply(harness, saveEmpty, panels.saveState(opened.job, saveEmpty.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.count, "");
    field.blur();
    harness.api.renderDynamic();
    assert.equal(field.value, "");

    // External button action while invalid draft "12" is shown (even while focused) clears draft & updates to 8
    field.focus();
    field.value = "12";
    field.dispatch("input");
    assert.equal(field.getAttribute("aria-invalid"), "true");
    byUiId("setEight").dispatch("click");
    assert.equal(field.getAttribute("aria-invalid"), null);
    assert.equal(hint.hidden, true);
    assert.equal(field.value, "8");
    assert.equal(harness.api.getState().count, 8);
    assert.equal(metricValue(), "80");

    // External button setting the SAME value (8) while invalid draft "12" is shown still clears the draft
    field.focus();
    field.value = "12";
    field.dispatch("input");
    assert.equal(field.getAttribute("aria-invalid"), "true");
    byUiId("keepEight").dispatch("click");
    assert.equal(field.getAttribute("aria-invalid"), null);
    assert.equal(hint.hidden, true);
    assert.equal(field.value, "8");
    assert.equal(harness.api.getState().count, 8);

    // External button action setting out-of-range 99 normalizes to 10 (Scheme A)
    byUiId("setNinetyNine").dispatch("click");
    assert.equal(harness.api.getState().count, 10);
    assert.equal(field.value, "10");
  } finally {
    harness.cleanup();
  }
});

test("CCUI #8: number input handles decimal steps, partial constraints, negative ranges, and dynamic constraint patches", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Number Input Variants",
    ui: [
      { id: "dec", type: "input", key: "dec", label: "Decimal", inputType: "number", min: 0, max: 1, step: 0.1, value: 0.2 },
      { id: "minOnly", type: "input", key: "minOnly", label: "Min Only", inputType: "number", min: 5, value: 6 },
      { id: "maxOnly", type: "input", key: "maxOnly", label: "Max Only", inputType: "number", max: 10, value: 4 },
      { id: "stepOnly", type: "input", key: "stepOnly", label: "Step Only", inputType: "number", step: 0.5, value: 1 },
      { id: "negRange", type: "input", key: "negRange", label: "Negative", inputType: "number", min: -10, max: -2, step: 2, value: -6 },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");

    // Decimal step precision: 0.3 accepted (no float modulo bug), 0.35 rejected
    const dec = findId(root, "ccui-ui-dec");
    dec.value = "0.3";
    dec.dispatch("input");
    assert.equal(harness.api.getState().dec, 0.3);
    assert.equal(dec.getAttribute("aria-invalid"), null);

    dec.value = "0.35";
    dec.dispatch("input");
    assert.equal(harness.api.getState().dec, 0.3);
    assert.equal(dec.getAttribute("aria-invalid"), "true");
    assert.equal(findId(root, "ccui-ui-dec-hint").hidden, false);

    // Only min
    const minOnly = findId(root, "ccui-ui-minOnly");
    minOnly.value = "4";
    minOnly.dispatch("input");
    assert.equal(harness.api.getState().minOnly, 6);
    assert.equal(minOnly.getAttribute("aria-invalid"), "true");
    minOnly.value = "7.3";
    minOnly.dispatch("input");
    assert.equal(harness.api.getState().minOnly, 7.3);
    assert.equal(minOnly.getAttribute("aria-invalid"), null);

    // Only max
    const maxOnly = findId(root, "ccui-ui-maxOnly");
    maxOnly.value = "12";
    maxOnly.dispatch("input");
    assert.equal(harness.api.getState().maxOnly, 4);
    assert.equal(maxOnly.getAttribute("aria-invalid"), "true");
    maxOnly.value = "-5.5";
    maxOnly.dispatch("input");
    assert.equal(harness.api.getState().maxOnly, -5.5);
    assert.equal(maxOnly.getAttribute("aria-invalid"), null);

    // Only step
    const stepOnly = findId(root, "ccui-ui-stepOnly");
    stepOnly.value = "1.2";
    stepOnly.dispatch("input");
    assert.equal(harness.api.getState().stepOnly, 1);
    assert.equal(stepOnly.getAttribute("aria-invalid"), "true");
    stepOnly.value = "-1.5";
    stepOnly.dispatch("input");
    assert.equal(harness.api.getState().stepOnly, -1.5);
    assert.equal(stepOnly.getAttribute("aria-invalid"), null);

    // Negative range
    const negRange = findId(root, "ccui-ui-negRange");
    for (const bad of ["-12", "-5", "0"]) {
      negRange.value = bad;
      negRange.dispatch("input");
      assert.equal(harness.api.getState().negRange, -6);
      assert.equal(negRange.getAttribute("aria-invalid"), "true");
    }
    negRange.value = "-4";
    negRange.dispatch("input");
    assert.equal(harness.api.getState().negRange, -4);
    assert.equal(negRange.getAttribute("aria-invalid"), null);

    // Dynamic patch changing inputType to "text" clears invalid draft & hint, and removing max removes max attribute
    publish(projection, opened.job, {
      ui: [
        { id: "dec", type: "input", key: "dec", label: "Decimal", inputType: "text", value: "0.3" },
        { id: "maxOnly", type: "input", key: "maxOnly", label: "Max Only", inputType: "number", value: -5.5 },
      ],
    });
    harness.advanceTimers(300);
    await settle();
    const read = hostCall(harness, "read_updates");
    hostReply(harness, read, panels.read(opened.job, read.params.arguments.since));
    await settle();

    assert.equal(dec.getAttribute("aria-invalid"), null);
    assert.equal(findId(root, "ccui-ui-dec-hint").hidden, true);
    assert.equal(maxOnly.getAttribute("max"), null);
  } finally {
    harness.cleanup();
  }
});

test("CCUI #8: panel.html frontend normalizes numeric strings identically across hydration, action.set, read_updates, and preview while rejecting invalid values", async () => {
  const html = await panelHtml();
  const countInput = { id: "count", type: "input", key: "count", label: "Count", inputType: "number", min: 0, max: 10, step: 2, value: 4 };
  const steppedSlider = { id: "sl", type: "slider", key: "sl", label: "Slider", min: 0, max: 10, step: 2, value: 4 };
  const derived = { id: "scaled", type: "metric", label: "Scaled", value: { op: "multiply", args: [{ ref: "count" }, 10] } };
  const setStrBtn = { id: "setStr99", type: "button", label: "Set 99 str", action: { set: { count: "99", sl: "11" } } };
  const setStepBtn = { id: "setStr3", type: "button", label: "Set 3 str", action: { set: { count: "3", sl: " 6 " } } };
  const clearBtn = { id: "clearCount", type: "button", label: "Clear", action: { set: { count: "" } } };
  const ui = [countInput, steppedSlider, derived, setStrBtn, setStepBtn, clearBtn];

  // 1. Initial hydration with numeric strings normalizes to constrained numbers; invalid strings do not enter uiState
  const harness = await mountDynamic(html, {
    job: "00000000-0000-0000-0000-000000000801",
    title: "Frontend Numeric Strings",
    ui,
    state: { count: "99", sl: "11" },
  });
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();

    const root = harness.elements.get("ui-root");
    const field = findId(root, "ccui-ui-count");
    const sliderField = findId(root, "ccui-ui-sl");
    const metricValue = () => findAll(root, node => node.className === "ui-metric-value")[0].textContent;
    const byUiId = id => findAll(root, node => node.getAttribute("data-ui-id") === id)[0];

    assert.strictEqual(harness.api.getState().count, 10);
    assert.strictEqual(harness.api.getState().sl, 10);
    assert.equal(field.value, "10");
    assert.equal(sliderField.value, "10");
    assert.equal(metricValue(), "100");

    // 2. action.set with numeric strings normalizes to numbers and saves numeric values
    byUiId("setStr3").dispatch("click");
    assert.strictEqual(harness.api.getState().count, 4);
    assert.strictEqual(harness.api.getState().sl, 6);
    assert.equal(field.value, "4");
    assert.equal(sliderField.value, "6");
    assert.equal(metricValue(), "40");

    harness.advanceTimers(250);
    const save1 = hostCall(harness, "save_state");
    assert.ok(save1);
    assert.deepEqual(plain(save1.params.arguments.state), { count: 4, sl: 6 });
    hostReply(harness, save1, { status: "live", revision: 1 });
    await settle();

    // 3. action.set with "" clears number input and saves ""
    byUiId("clearCount").dispatch("click");
    assert.strictEqual(harness.api.getState().count, "");
    assert.equal(field.value, "");
    assert.equal(metricValue(), "");
    harness.advanceTimers(250);
    const saveClear = hostCall(harness, "save_state");
    assert.deepEqual(plain(saveClear.params.arguments.state), { count: "" });
    hostReply(harness, saveClear, { status: "live", revision: 2 });
    await settle();

    // 4. action.set with "99" / "11" restores normalized numbers 10
    byUiId("setStr99").dispatch("click");
    assert.strictEqual(harness.api.getState().count, 10);
    assert.strictEqual(harness.api.getState().sl, 10);
    harness.advanceTimers(250);
    const saveClamp = hostCall(harness, "save_state");
    assert.deepEqual(plain(saveClamp.params.arguments.state), { count: 10, sl: 10 });
    hostReply(harness, saveClamp, { status: "live", revision: 3 });
    await settle();

    // 5. Invalid values in uiSetState / uiAction are rejected without mutating state, marking dirty, or saving
    const saveCountBefore = hostCalls(harness, "save_state").length;
    for (const bad of ["abc", "   ", "1e30", "NaN", "12px", "0x4", true]) {
      assert.equal(harness.api.uiSetState("count", bad), false);
      assert.equal(harness.api.uiSetState("sl", bad), false);
    }
    assert.equal(harness.api.uiSetState("sl", ""), false);
    await harness.api.uiAction({ set: { count: "abc", sl: "" } });
    assert.strictEqual(harness.api.getState().count, 10);
    assert.strictEqual(harness.api.getState().sl, 10);
    assert.deepEqual(plain(harness.api.getDirty()), []);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, saveCountBefore);

    // 6. read_updates / uiMergeState normalizes numeric strings and ignores invalid values
    harness.advanceClock(2000);
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { count: "3", sl: "-2" },
      status: "live",
      revision: 4,
    });
    await settle();
    assert.strictEqual(harness.api.getState().count, 4);
    assert.strictEqual(harness.api.getState().sl, 0);

    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { count: "abc", sl: "" },
      status: "complete",
      revision: 5,
    });
    await settle();
    assert.strictEqual(harness.api.getState().count, 4);
    assert.strictEqual(harness.api.getState().sl, 0);

    // 7. Inline typing with hex/whitespace stays rejected as invalidDraft without mutating state
    for (const badDraft of ["0x4", "   ", "abc"]) {
      field.focus();
      field.value = badDraft;
      field.dispatch("input");
      assert.strictEqual(harness.api.getState().count, 4);
      assert.equal(field.getAttribute("aria-invalid"), "true");
    }
    // Clearing inline field to "" still works cleanly after invalid draft
    field.value = "";
    field.dispatch("input");
    assert.strictEqual(harness.api.getState().count, "");
    assert.equal(field.getAttribute("aria-invalid"), null);
  } finally {
    harness.cleanup();
  }

  // 8. Preview normalizes valid numeric strings and rejects invalid non-numeric state without clobbering prior preview
  const preview = createPanelHarness(html);
  const init = preview.sent.find(msg => msg.method === "ui/initialize");
  preview.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  await settle();
  try {
    preview.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input-partial",
      params: { arguments: { title: "Preview", ui: [countInput, steppedSlider], state: { count: "99", sl: "3" } } },
    });
    assert.strictEqual(preview.api.getState().count, 10);
    assert.strictEqual(preview.api.getState().sl, 4);

    preview.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input-partial",
      params: { arguments: { title: "Bad Preview", ui: [countInput, steppedSlider], state: { count: "abc", sl: "" } } },
    });
    assert.strictEqual(preview.api.getState().count, 10);
    assert.strictEqual(preview.api.getState().sl, 4);
  } finally {
    preview.cleanup();
  }
});
