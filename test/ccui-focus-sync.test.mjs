import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { compileCcuiJsx } from "../src/ccui/compiler.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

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
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, open: false, checked: false,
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
      focus() {
        if (activeElement === this) return;
        const prev = activeElement;
        activeElement = this;
        if (prev) prev.dispatch("blur");
        this.dispatch("focus");
      },
      blur() {
        if (activeElement !== this) return;
        activeElement = null;
        this.dispatch("blur");
      },
      addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); },
      dispatch(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); },
      getBoundingClientRect() { return { width: 480, height: 200 }; },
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
    navigator: { language: locale, clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { lang: "en", scrollWidth: 480, style: { setProperty() {} } },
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
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { uiSaveState, uiSetState, renderDynamic, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; } };`, context);
  return {
    elements, sent, context, api: context.__ccuiTest,
    advanceClock(ms) { now += ms; },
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

test("CCUI focus sync: focused-but-unedited text input receives model updates and subsequent user append uses updated value", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Text Focus Sync",
    ui: [
      { id: "name", type: "input", key: "name", label: "Name", value: "before" },
      { id: "empty", type: "input", key: "empty", label: "Empty" },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const field = findId(root, "ccui-ui-name");
    const emptyField = findId(root, "ccui-ui-empty");
    assert.equal(field.value, "before");
    assert.equal(emptyField.value, "");

    // User only focuses the input without editing
    field.focus();
    assert.strictEqual(harness.context.document.activeElement, field);

    // Model streams state: { name: "after" }
    publish(projection, opened.job, { state: { name: "after" } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();

    assert.equal(harness.api.getState().name, "after");
    assert.equal(field.value, "after", "focused-but-unedited text input must sync immediately to model update");
    assert.strictEqual(harness.context.document.activeElement, field, "focus must remain on text input");

    // User appends "!" -> must save "after!" (NOT stale "before!")
    field.value = field.value + "!";
    field.dispatch("input");
    assert.equal(harness.api.getState().name, "after!");
    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { name: "after!" });
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.name, "after!");

    // Initially empty input focused without editing also syncs to model update
    emptyField.focus();
    publish(projection, opened.job, { state: { empty: "populated" } });
    harness.advanceTimers(300);
    await settle();
    const read2 = hostCall(harness, "read_updates");
    hostReply(harness, read2, panels.read(opened.job, read2.params.arguments.since));
    await settle();
    assert.equal(emptyField.value, "populated");
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: focused-but-unedited textarea receives model updates and subsequent user append uses updated value", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Textarea Focus Sync",
    ui: [
      { id: "notes", type: "textarea", key: "notes", label: "Notes", value: "before" },
      { id: "resetBtn", type: "button", label: "Reset", action: { set: { notes: "reset" } } },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const field = findId(root, "ccui-ui-notes");
    assert.equal(field.value, "before");

    // Focus textarea without editing
    field.focus();
    assert.strictEqual(harness.context.document.activeElement, field);

    // Model streams state: { notes: "after" }
    publish(projection, opened.job, { state: { notes: "after" } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();

    assert.equal(field.value, "after", "focused-but-unedited textarea must sync immediately to model update");
    assert.strictEqual(harness.context.document.activeElement, field);

    // User appends "!" -> saves "after!"
    field.value = field.value + "!";
    field.dispatch("input");
    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { notes: "after!" });
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.notes, "after!");

    // External action.set updates focused textarea immediately
    const resetBtn = findAll(root, node => node.getAttribute("data-ui-id") === "resetBtn")[0];
    resetBtn.dispatch("click");
    assert.equal(field.value, "reset");
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: focused select receives model updates immediately and stays synced across blur", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Select Focus Sync",
    ui: [{ id: "choice", type: "select", key: "choice", label: "Choice", options: ["A", "B", "C"], value: "A" }],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const field = findId(harness.elements.get("ui-root"), "ccui-ui-choice");
    assert.equal(field.value, "A");

    field.focus();
    assert.strictEqual(harness.context.document.activeElement, field);

    publish(projection, opened.job, { state: { choice: "B" } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();

    assert.equal(field.value, "B", "focused select must update immediately to model value");
    assert.strictEqual(harness.context.document.activeElement, field);

    field.blur();
    assert.equal(field.value, "B", "select must remain synced after blur");
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: number input syncs when unedited, preserves intermediate text on unrelated patches, canonicalizes on blur, and preserves #8 invalid draft", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Number Focus Sync",
    ui: [
      { id: "num", type: "input", key: "num", label: "Num", inputType: "number", value: 1 },
      { id: "bounded", type: "input", key: "bounded", label: "Bounded", inputType: "number", min: 0, max: 10, step: 2, value: 4 },
      { id: "other", type: "metric", label: "Other", value: { ref: "other" } },
    ],
    state: { other: 0 },
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const numField = findId(root, "ccui-ui-num");
    const boundedField = findId(root, "ccui-ui-bounded");
    const boundedHint = findId(root, "ccui-ui-bounded-hint");
    assert.equal(numField.value, "1");

    // 1. Focused-but-unedited number input receives model update -> 42
    numField.focus();
    publish(projection, opened.job, { state: { num: 42 } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();
    assert.equal(numField.value, "42");

    // Reset to 1, then type intermediate "1.0" mid-input
    publish(projection, opened.job, { state: { num: 1 } });
    harness.advanceTimers(300);
    await settle();
    const read2 = hostCall(harness, "read_updates");
    hostReply(harness, read2, panels.read(opened.job, read2.params.arguments.since));
    await settle();
    assert.equal(numField.value, "1");

    numField.value = "1.0";
    numField.dispatch("input");
    assert.equal(numField.value, "1.0", "own input event must not rewrite intermediate text 1.0");
    assert.equal(harness.api.getState().num, 1);

    // Unrelated model patch { other: 9 } must NOT clobber "1.0" while focused
    publish(projection, opened.job, { state: { other: 9 } });
    harness.advanceTimers(300);
    await settle();
    const read3 = hostCall(harness, "read_updates");
    hostReply(harness, read3, panels.read(opened.job, read3.params.arguments.since));
    await settle();
    assert.equal(harness.api.getState().other, 9);
    assert.equal(numField.value, "1.0", "unrelated model patch must not clobber intermediate text 1.0");

    // Blur canonicalizes non-invalid "1.0" -> "1"
    numField.blur();
    assert.equal(numField.value, "1", "blur should canonicalize non-invalid number input");

    // 2. #8 invalid draft must still be preserved across blur and unrelated model patches
    boundedField.focus();
    boundedField.value = "12";
    boundedField.dispatch("input");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");
    assert.equal(boundedHint.hidden, false);
    assert.equal(harness.api.getState().bounded, 4);

    boundedField.blur();
    assert.equal(boundedField.value, "12", "blur must not destroy #8 invalid numeric draft");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");

    publish(projection, opened.job, { state: { other: 10 } });
    harness.advanceTimers(300);
    await settle();
    const read4 = hostCall(harness, "read_updates");
    hostReply(harness, read4, panels.read(opened.job, read4.params.arguments.since));
    await settle();
    assert.equal(boundedField.value, "12");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");

    // Model updating bounded itself clears the invalid draft and syncs DOM
    publish(projection, opened.job, { state: { bounded: 6 } });
    harness.advanceTimers(300);
    await settle();
    const read5 = hostCall(harness, "read_updates");
    hostReply(harness, read5, panels.read(opened.job, read5.params.arguments.since));
    await settle();
    assert.equal(boundedField.value, "6");
    assert.equal(boundedField.getAttribute("aria-invalid"), null);
    assert.equal(boundedHint.hidden, true);
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: IME composition defers model updates, cancelled composition syncs, committed composition keeps user edit", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "IME Sync",
    ui: [
      { id: "cancelField", type: "input", key: "cancelKey", label: "Cancel", value: "before" },
      { id: "commitOrder1", type: "input", key: "commitKey1", label: "Commit 1", value: "before" },
      { id: "commitOrder2", type: "textarea", key: "commitKey2", label: "Commit 2", value: "before" },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const cancelField = findId(root, "ccui-ui-cancelField");
    const commit1 = findId(root, "ccui-ui-commitOrder1");
    const commit2 = findId(root, "ccui-ui-commitOrder2");

    // 1. Cancelled IME composition: model update deferred mid-IME, then synced on compositionend
    cancelField.focus();
    cancelField.dispatch("compositionstart");
    publish(projection, opened.job, { state: { cancelKey: "after" } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();

    assert.equal(harness.api.getState().cancelKey, "after");
    assert.equal(cancelField.value, "before", "DOM must NOT be clobbered mid-IME composition");

    // User cancels IME (text remains preCompValue "before")
    cancelField.dispatch("compositionend");
    assert.equal(cancelField.value, "after", "cancelled IME composition must sync to deferred model value");

    // 2. Committed IME composition (Order I: input fires before compositionend)
    commit1.focus();
    commit1.dispatch("compositionstart");
    publish(projection, opened.job, { state: { commitKey1: "model-overwrite" } });
    harness.advanceTimers(300);
    await settle();
    const read2 = hostCall(harness, "read_updates");
    hostReply(harness, read2, panels.read(opened.job, read2.params.arguments.since));
    await settle();
    assert.equal(commit1.value, "before");

    commit1.value = "before你好";
    commit1.dispatch("input");
    commit1.dispatch("compositionend");
    assert.equal(commit1.value, "before你好", "committed IME edit (input -> compositionend) must be preserved");
    assert.equal(harness.api.getState().commitKey1, "before你好");

    // 3. Committed IME composition (Order II: compositionend fires before input, Safari-like) on textarea
    commit2.focus();
    commit2.dispatch("compositionstart");
    publish(projection, opened.job, { state: { commitKey2: "model-overwrite" } });
    harness.advanceTimers(300);
    await settle();
    const read3 = hostCall(harness, "read_updates");
    hostReply(harness, read3, panels.read(opened.job, read3.params.arguments.since));
    await settle();
    assert.equal(commit2.value, "before");

    commit2.value = "before世界";
    commit2.dispatch("compositionend");
    assert.equal(commit2.value, "before世界", "compositionend must not clobber changed IME text");
    commit2.dispatch("input");
    assert.equal(commit2.value, "before世界");
    assert.equal(harness.api.getState().commitKey2, "before世界");

    // Flush save and verify committed edits persist
    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { commitKey1: "before你好", commitKey2: "before世界" });
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: dirtyUiState and recentUiState still block model overwrites of actively edited inputs, then allow newer updates after grace window", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Dirty Protection",
    ui: [{ id: "name", type: "input", key: "name", label: "Name", value: "before" }],
  });
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();

    const field = findId(harness.elements.get("ui-root"), "ccui-ui-name");
    field.focus();
    field.value = "user-edit";
    field.dispatch("input");
    assert.equal(harness.api.getState().name, "user-edit");
    assert.deepEqual(plain(harness.api.getDirty()), ["name"]);

    // Model sends stale update while dirty -> must NOT overwrite DOM or state
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { name: "model-stale" },
      status: "live",
      revision: 1,
    });
    await settle();
    assert.equal(harness.api.getState().name, "user-edit");
    assert.equal(field.value, "user-edit");

    // Flush save_state (revision 2) -> dirty clears, recentUiState still protects within 1000ms
    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    hostReply(harness, saveReq, { status: "live", revision: 2 });
    await settle();
    assert.deepEqual(plain(harness.api.getDirty()), []);

    harness.advanceClock(500);
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { name: "model-racing" },
      status: "live",
      revision: 2,
    });
    await settle();
    assert.equal(harness.api.getState().name, "user-edit");
    assert.equal(field.value, "user-edit", "recentUiState window must still protect active user edit");

    // After 1000ms grace window expires, newer model revision 3 applies and updates still-focused DOM
    harness.advanceClock(1500);
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), {
      patches: [],
      state: { name: "model-next" },
      status: "complete",
      revision: 3,
    });
    await settle();
    assert.equal(harness.api.getState().name, "model-next");
    assert.equal(field.value, "model-next");
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: blur reconciles deferred IME sync to latest uiState for input and textarea", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Blur Fallback",
    ui: [
      { id: "name", type: "input", key: "name", label: "Name", value: "before" },
      { id: "bio", type: "textarea", key: "bio", label: "Bio", value: "old bio" },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const nameField = findId(root, "ccui-ui-name");
    const bioField = findId(root, "ccui-ui-bio");

    // Input: compositionstart -> model updates -> blur directly without compositionend
    nameField.focus();
    nameField.dispatch("compositionstart");
    publish(projection, opened.job, { state: { name: "after" } });
    harness.advanceTimers(300);
    await settle();
    const read1 = hostCall(harness, "read_updates");
    hostReply(harness, read1, panels.read(opened.job, read1.params.arguments.since));
    await settle();
    assert.equal(nameField.value, "before");

    nameField.blur();
    assert.equal(nameField.value, "after", "blur must reconcile deferred sync on input");

    // Textarea: compositionstart -> model updates -> blur directly without compositionend
    bioField.focus();
    bioField.dispatch("compositionstart");
    publish(projection, opened.job, { state: { bio: "new bio" } });
    harness.advanceTimers(300);
    await settle();
    const read2 = hostCall(harness, "read_updates");
    hostReply(harness, read2, panels.read(opened.job, read2.params.arguments.since));
    await settle();
    assert.equal(bioField.value, "old bio");

    bioField.blur();
    assert.equal(bioField.value, "new bio", "blur must reconcile deferred sync on textarea");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 JSX focus sync: focused <Input> and <Textarea> receive model updates, preserve focus/DOM identity on streaming, and respect IME & dirty protection", async () => {
  const jsxV1 = `
    const [name, setName] = useValue("name", "before");
    const [notes, setNotes] = useValue("notes", "before notes");
    const [qty, setQty] = useValue("qty", 2);
    return (
      <Stack gap={8}>
        <Input label="Name" valueKey="name" />
        <Textarea label="Notes" valueKey="notes" />
        <NumberInput label="Qty" valueKey="qty" min={1} max={20} step={1} />
      </Stack>
    );
  `;
  const jsxV2 = `
    const [name, setName] = useValue("name", "before");
    const [notes, setNotes] = useValue("notes", "before notes");
    const [qty, setQty] = useValue("qty", 2);
    return (
      <Stack gap={8}>
        <Alert title="Stream">Inserted above inputs</Alert>
        <Input label="Name" valueKey="name" />
        <Textarea label="Notes" valueKey="notes" />
        <NumberInput label="Qty" valueKey="qty" min={1} max={20} step={1} />
      </Stack>
    );
  `;
  const c1 = compileCcuiJsx(jsxV1, { final: false });
  const c2 = compileCcuiJsx(jsxV2, { final: true });
  assert.equal(c1.ok, true, c1.error);
  assert.equal(c2.ok, true, c2.error);

  const panels = createCcuiPanels();
  const opened = panels.open({ title: "JSX Focus Sync", jsx: jsxV1 });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const nameInput = findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0];
    const notesArea = findAll(root, n => n.tagName === "TEXTAREA")[0];
    const numInput = findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0];
    assert.ok(nameInput && notesArea && numInput);
    assert.equal(nameInput.value, "before");
    assert.equal(notesArea.value, "before notes");
    assert.equal(numInput.value, "2");

    // 1. Focus <Input> without editing -> model updates state.name = "after" -> DOM updates immediately
    nameInput.focus();
    publish(projection, opened.job, { state: { name: "after" } });
    harness.advanceTimers(300);
    await settle();
    const r1 = hostCall(harness, "read_updates");
    hostReply(harness, r1, panels.read(opened.job, r1.params.arguments.since));
    await settle();

    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0], nameInput);
    assert.strictEqual(harness.context.document.activeElement, nameInput);
    assert.equal(nameInput.value, "after", "focused JSX <Input> must sync immediately to model update");

    // User appends "!" -> saves "after!"
    nameInput.value = nameInput.value + "!";
    nameInput.dispatch("input");
    harness.advanceTimers(250);
    const save1 = hostCall(harness, "save_state");
    assert.ok(save1);
    assert.deepEqual(plain(save1.params.arguments.state), { name: "after!" });
    hostReply(harness, save1, panels.saveState(opened.job, save1.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.name, "after!");

    // 2. Focus <Textarea> without editing -> model updates state.notes = "after notes" -> DOM updates immediately
    notesArea.focus();
    publish(projection, opened.job, { state: { notes: "after notes" } });
    harness.advanceTimers(300);
    await settle();
    const r2 = hostCall(harness, "read_updates");
    hostReply(harness, r2, panels.read(opened.job, r2.params.arguments.since));
    await settle();

    assert.strictEqual(harness.context.document.activeElement, notesArea);
    assert.equal(notesArea.value, "after notes", "focused JSX <Textarea> must sync immediately to model update");
    notesArea.value = notesArea.value + "!";
    notesArea.dispatch("input");
    harness.advanceTimers(250);
    const save2 = hostCall(harness, "save_state");
    assert.deepEqual(plain(save2.params.arguments.state), { notes: "after notes!" });
    hostReply(harness, save2, panels.saveState(opened.job, save2.params.arguments.state));
    await settle();

    // 3. Unchanged streaming JSX update inserting <Alert> above preserves DOM identity, focus, and intermediate "2.0"
    numInput.focus();
    numInput.value = "2.0";
    numInput.dispatch("input");
    assert.equal(numInput.value, "2.0");

    harness.advanceTimers(300);
    await settle();
    const r3 = hostCall(harness, "read_updates");
    hostReply(harness, r3, { patches: [], status: "live", revision: 9, program: c2.program });
    await settle();

    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0], numInput);
    assert.strictEqual(harness.context.document.activeElement, numInput);
    assert.equal(numInput.value, "2.0", "unchanged streaming JSX props must not clobber intermediate 2.0");
    numInput.blur();
    assert.equal(numInput.value, "2", "blur on JSX NumberInput must canonicalize 2.0 -> 2");

    // 4. JSX IME composition: deferred during composing, synced on cancelled compositionend & blur, preserved on commit
    harness.advanceClock(2000);
    nameInput.focus();
    nameInput.dispatch("compositionstart");
    harness.advanceTimers(300);
    await settle();
    const r4 = hostCall(harness, "read_updates");
    hostReply(harness, r4, { patches: [], status: "live", revision: 10, state: { name: "ime-model" } });
    await settle();
    assert.equal(nameInput.value, "after!", "JSX <Input> must not clobber mid-IME composition");

    // Cancelled compositionend syncs to "ime-model"
    nameInput.dispatch("compositionend");
    assert.equal(nameInput.value, "ime-model", "JSX cancelled compositionend must sync deferred model value");

    // Committed composition (compositionend before input) keeps user's committed text
    nameInput.dispatch("compositionstart");
    harness.advanceTimers(300);
    await settle();
    const r5 = hostCall(harness, "read_updates");
    hostReply(harness, r5, { patches: [], status: "live", revision: 11, state: { name: "ime-model-2" } });
    await settle();
    assert.equal(nameInput.value, "ime-model");

    nameInput.value = "ime-model你好";
    nameInput.dispatch("compositionend");
    assert.equal(nameInput.value, "ime-model你好");
    nameInput.dispatch("input");
    assert.equal(nameInput.value, "ime-model你好");
    assert.equal(harness.api.getState().name, "ime-model你好");

    // Blur fallback during deferred IME composition on <Textarea>
    harness.advanceClock(2000);
    notesArea.focus();
    notesArea.dispatch("compositionstart");
    harness.advanceTimers(300);
    await settle();
    const r6 = hostCall(harness, "read_updates");
    hostReply(harness, r6, { patches: [], status: "live", revision: 12, state: { notes: "blur-synced" } });
    await settle();
    assert.equal(notesArea.value, "after notes!");

    notesArea.blur();
    assert.equal(notesArea.value, "blur-synced", "JSX blur must reconcile deferred sync");

    // 5. Truly dirty edit in JSX <Input> remains protected against model overwrites while dirty
    nameInput.focus();
    nameInput.value = "jsx-dirty";
    nameInput.dispatch("input");
    assert.deepEqual(plain(harness.api.getDirty()), ["name"]);
    harness.advanceTimers(300);
    await settle();
    const r7 = hostCall(harness, "read_updates");
    hostReply(harness, r7, { patches: [], status: "complete", revision: 13, state: { name: "model-blocked" } });
    await settle();
    assert.equal(harness.api.getState().name, "jsx-dirty");
    assert.equal(nameInput.value, "jsx-dirty", "dirty JSX <Input> must not be overwritten by model state");
  } finally {
    harness.cleanup();
  }
});
