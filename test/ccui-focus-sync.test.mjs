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
    let internalValue = "";
    const isTextLike = tag === "input" || tag === "textarea";
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, open: false, checked: false,
      textContent: "", min: "", max: "", step: "", children: [], parentNode: null,
      selectionStart: 0, selectionEnd: 0, valueWrites: 0,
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
      setSelectionRange(start, end = start) {
        const len = String(this.value).length;
        this.selectionStart = Math.max(0, Math.min(len, start));
        this.selectionEnd = Math.max(0, Math.min(len, end));
      },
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
    if (isTextLike) {
      // Model browser DOM behavior: assigning `.value` resets caret to the end.
      Object.defineProperty(el, "value", {
        get() { return internalValue; },
        set(v) {
          internalValue = String(v);
          el.valueWrites++;
          el.selectionStart = internalValue.length;
          el.selectionEnd = internalValue.length;
        },
        enumerable: true,
        configurable: true,
      });
    } else {
      el.value = "";
    }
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

async function pollOnce(harness, panels, job) {
  harness.advanceTimers(300);
  await settle();
  const readReq = hostCall(harness, "read_updates");
  hostReply(harness, readReq, panels.read(job, readReq.params.arguments.since));
  await settle();
}

test("CCUI focus sync: focused-but-unedited text input receives model updates and retains focus & caret across active typing and unrelated patches", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Text Focus Sync",
    ui: [
      { id: "name", type: "input", key: "name", label: "Name", value: "before" },
      { id: "empty", type: "input", key: "empty", label: "Empty" },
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
    const field = findId(root, "ccui-ui-name");
    const emptyField = findId(root, "ccui-ui-empty");
    assert.equal(field.value, "before");
    assert.equal(emptyField.value, "");

    // User only focuses the input without editing
    field.focus();
    assert.strictEqual(harness.context.document.activeElement, field);

    // Model streams state: { name: "after" }
    publish(projection, opened.job, { state: { name: "after" } });
    await pollOnce(harness, panels, opened.job);

    assert.equal(harness.api.getState().name, "after");
    assert.equal(field.value, "after", "focused-but-unedited text input must sync immediately to model update");
    assert.strictEqual(findId(root, "ccui-ui-name"), field, "DOM element identity must be preserved");
    assert.strictEqual(harness.context.document.activeElement, field, "focus must remain on text input");

    // User edits mid-string with caret at index 3 -> own input & unrelated model patch must preserve caret & focus
    field.value = "aftX-er";
    field.setSelectionRange(4, 4);
    field.dispatch("input");
    assert.equal(harness.api.getState().name, "aftX-er");
    assert.strictEqual(harness.context.document.activeElement, field);
    assert.equal(field.selectionStart, 4, "own input must not jump caret");
    assert.equal(field.selectionEnd, 4);

    publish(projection, opened.job, { state: { other: 5 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(harness.api.getState().other, 5);
    assert.strictEqual(harness.context.document.activeElement, field);
    assert.equal(field.selectionStart, 4, "unrelated model patch must not jump caret");
    assert.equal(field.selectionEnd, 4);

    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { name: "aftX-er" });
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.name, "aftX-er");

    // Initially empty input focused without editing also syncs to model update
    emptyField.focus();
    publish(projection, opened.job, { state: { empty: "populated" } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(emptyField.value, "populated");
    assert.strictEqual(harness.context.document.activeElement, emptyField);
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: focused-but-unedited textarea receives model updates, preserves caret on edits/unrelated patches, and reflects action.set", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Textarea Focus Sync",
    ui: [
      { id: "notes", type: "textarea", key: "notes", label: "Notes", value: "before" },
      { id: "other", type: "metric", label: "Other", value: { ref: "other" } },
      { id: "resetBtn", type: "button", label: "Reset", action: { set: { notes: "reset" } } },
    ],
    state: { other: 0 },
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
    await pollOnce(harness, panels, opened.job);

    assert.equal(field.value, "after", "focused-but-unedited textarea must sync immediately to model update");
    assert.strictEqual(findId(root, "ccui-ui-notes"), field);
    assert.strictEqual(harness.context.document.activeElement, field);

    // User inserts in middle with caret at 3 -> caret preserved across input & unrelated model patch
    field.value = "af!ter";
    field.setSelectionRange(3, 3);
    field.dispatch("input");
    assert.equal(field.selectionStart, 3);
    assert.equal(field.selectionEnd, 3);

    publish(projection, opened.job, { state: { other: 7 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(field.selectionStart, 3, "unrelated model patch must preserve textarea caret");
    assert.equal(field.selectionEnd, 3);

    harness.advanceTimers(250);
    const saveReq = hostCall(harness, "save_state");
    assert.ok(saveReq);
    assert.deepEqual(plain(saveReq.params.arguments.state), { notes: "af!ter" });
    hostReply(harness, saveReq, panels.saveState(opened.job, saveReq.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.notes, "af!ter");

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
    await pollOnce(harness, panels, opened.job);

    assert.equal(field.value, "B", "focused select must update immediately to model value");
    assert.strictEqual(harness.context.document.activeElement, field);

    field.blur();
    assert.equal(field.value, "B", "select must remain synced after blur");
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: JSON number input syncs when unedited, preserves intermediate text & caret, canonicalizes on blur, preserves #8 invalid draft, and isolates IME preedit", async () => {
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
    await pollOnce(harness, panels, opened.job);
    assert.equal(numField.value, "42");

    // Reset to 1, then type intermediate "1.0" with caret at index 2
    publish(projection, opened.job, { state: { num: 1 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(numField.value, "1");

    numField.value = "1.0";
    numField.setSelectionRange(2, 2);
    numField.dispatch("input");
    assert.equal(numField.value, "1.0", "own input event must not rewrite intermediate text 1.0");
    assert.equal(numField.selectionStart, 2, "own input must retain caret on intermediate numeric text");
    assert.equal(harness.api.getState().num, 1);

    // Unrelated model patch { other: 9 } must NOT clobber "1.0" or caret while focused
    publish(projection, opened.job, { state: { other: 9 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(harness.api.getState().other, 9);
    assert.equal(numField.value, "1.0", "unrelated model patch must not clobber intermediate text 1.0");
    assert.equal(numField.selectionStart, 2);

    // Blur canonicalizes non-invalid "1.0" -> "1"
    numField.blur();
    assert.equal(numField.value, "1", "blur should canonicalize non-invalid number input");

    // 2. #8 invalid draft must be preserved across blur and unrelated model patches with 0 saves
    const savesBeforeDraft = hostCalls(harness, "save_state").length;
    boundedField.focus();
    boundedField.value = "12";
    boundedField.setSelectionRange(1, 1);
    boundedField.dispatch("input");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");
    assert.equal(boundedHint.hidden, false);
    assert.equal(boundedField.selectionStart, 1);
    assert.equal(harness.api.getState().bounded, 4);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeDraft, "invalid numeric draft must not schedule save_state");

    boundedField.blur();
    assert.equal(boundedField.value, "12", "blur must not destroy #8 invalid numeric draft");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");

    publish(projection, opened.job, { state: { other: 10 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(boundedField.value, "12");
    assert.equal(boundedField.getAttribute("aria-invalid"), "true");

    // Model updating bounded itself clears the invalid draft and syncs DOM
    publish(projection, opened.job, { state: { bounded: 6 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(boundedField.value, "6");
    assert.equal(boundedField.getAttribute("aria-invalid"), null);
    assert.equal(boundedHint.hidden, true);

    // 3. IME preedit on numeric input stays local (no aria-invalid, no save) and reconciles on cancel
    boundedField.focus();
    boundedField.dispatch("compositionstart");
    boundedField.value = "12";
    boundedField.dispatch("input", { isComposing: true });
    assert.equal(boundedField.getAttribute("aria-invalid"), null, "preedit must not trigger numeric draft validation");
    assert.equal(harness.api.getState().bounded, 6);
    publish(projection, opened.job, { state: { bounded: 8 } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeDraft, "preedit must produce zero saves");
    assert.equal(boundedField.value, "12");
    assert.equal(harness.api.getState().bounded, 8);

    // Cancel composition -> restores latest bound model value (8) with 0 saves
    boundedField.value = "6";
    boundedField.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(boundedField.value, "8");
    assert.equal(harness.api.getState().bounded, 8);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeDraft);
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: JSON IME preedit stays local on cancel (0 saves, field & state show latest model value) and commits exactly once for both event orders", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "IME Sync",
    ui: [
      { id: "cancelInput", type: "input", key: "cancelKey", label: "Cancel Input", value: "before" },
      { id: "cancelArea", type: "textarea", key: "cancelAreaKey", label: "Cancel Area", value: "before area" },
      { id: "commitOrder1", type: "input", key: "commitKey1", label: "Commit Order 1", value: "before" },
      { id: "commitOrder2", type: "textarea", key: "commitKey2", label: "Commit Order 2", value: "before" },
    ],
  });
  const projection = panels.projection();
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), panels.read(opened.job, 0));
    await settle();

    const root = harness.elements.get("ui-root");
    const cancelInput = findId(root, "ccui-ui-cancelInput");
    const cancelArea = findId(root, "ccui-ui-cancelArea");
    const commit1 = findId(root, "ccui-ui-commitOrder1");
    const commit2 = findId(root, "ccui-ui-commitOrder2");

    // 1a. Deferred model update + composing preedit on <input> + debounce advance + cancel -> 0 saves, both field & state show model value
    cancelInput.focus();
    cancelInput.dispatch("compositionstart");
    cancelInput.value = "beforeni";
    cancelInput.setSelectionRange(8, 8);
    cancelInput.dispatch("input", { isComposing: true });
    assert.equal(harness.api.getState().cancelKey, "before", "preedit must not enter uiState");
    assert.deepEqual(plain(harness.api.getDirty()), [], "preedit must not mark state dirty");

    publish(projection, opened.job, { state: { cancelKey: "after" } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(harness.api.getState().cancelKey, "after", "model update must still land in uiState during composition");
    assert.equal(cancelInput.value, "beforeni", "DOM preedit must not be clobbered mid-IME");
    assert.equal(cancelInput.selectionStart, 8, "caret must stay intact mid-IME");

    // Advancing the 250ms debounce during composition must produce 0 saves
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "composing input must produce zero preedit saves");

    // Cancel composition (browser restores preCompValue & fires compositionend with data: "")
    cancelInput.value = "before";
    cancelInput.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "cancelling composition must produce zero saves");
    assert.equal(cancelInput.value, "after", "cancelled IME must reconcile field to latest model value");
    assert.equal(harness.api.getState().cancelKey, "after", "cancelled IME must keep latest model value in state");
    assert.deepEqual(plain(harness.api.getDirty()), []);
    assert.strictEqual(harness.context.document.activeElement, cancelInput);

    // 1b. Same deferred-model + composing + debounce + cancel on <textarea>
    cancelArea.focus();
    cancelArea.dispatch("compositionstart");
    cancelArea.value = "before area shijie";
    cancelArea.dispatch("input", { isComposing: true });
    publish(projection, opened.job, { state: { cancelAreaKey: "after area" } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "composing textarea must produce zero preedit saves");
    assert.equal(cancelArea.value, "before area shijie");
    assert.equal(harness.api.getState().cancelAreaKey, "after area");

    cancelArea.value = "before area";
    cancelArea.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0);
    assert.equal(cancelArea.value, "after area");
    assert.equal(harness.api.getState().cancelAreaKey, "after area");

    // 2. Commit Order 1 (Chrome/Safari: compositionstart -> input({ isComposing: true }) -> compositionend)
    commit1.focus();
    commit1.dispatch("compositionstart");
    commit1.value = "beforeni";
    commit1.dispatch("input", { isComposing: true });
    publish(projection, opened.job, { state: { commitKey1: "model-overwrite" } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "no preedit save before Order 1 commit");

    commit1.value = "before你好";
    commit1.setSelectionRange(8, 8);
    commit1.dispatch("input", { isComposing: true });
    assert.equal(harness.api.getState().commitKey1, "model-overwrite", "isComposing input must wait for compositionend");
    commit1.dispatch("compositionend", { data: "你好" });
    assert.equal(commit1.value, "before你好");
    assert.equal(commit1.selectionStart, 8, "Order 1 commit must preserve caret");
    assert.equal(harness.api.getState().commitKey1, "before你好");

    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 1, "Order 1 commit must persist committed value exactly once");
    const save1 = hostCall(harness, "save_state");
    assert.deepEqual(plain(save1.params.arguments.state), { commitKey1: "before你好" });
    hostReply(harness, save1, panels.saveState(opened.job, save1.params.arguments.state));
    await settle();

    // Subsequent genuine non-composing edit after Order 1 commit still persists
    commit1.value = "before你好!";
    commit1.dispatch("input", { isComposing: false });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 2);
    const save1Followup = hostCall(harness, "save_state");
    assert.deepEqual(plain(save1Followup.params.arguments.state), { commitKey1: "before你好!" });
    hostReply(harness, save1Followup, panels.saveState(opened.job, save1Followup.params.arguments.state));
    await settle();

    // 3. Commit Order 2 (Firefox/W3C: compositionstart -> compositionend -> input({ isComposing: false })) on textarea
    const savesBeforeOrder2 = hostCalls(harness, "save_state").length;
    commit2.focus();
    commit2.dispatch("compositionstart");
    commit2.value = "beforesj";
    commit2.dispatch("input", { isComposing: true });
    publish(projection, opened.job, { state: { commitKey2: "model-overwrite" } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeOrder2, "no preedit save before Order 2 commit");

    commit2.value = "before世界";
    commit2.setSelectionRange(8, 8);
    commit2.dispatch("compositionend", { data: "世界" });
    assert.equal(commit2.value, "before世界");
    assert.equal(commit2.selectionStart, 8, "Order 2 commit must preserve caret");
    assert.equal(harness.api.getState().commitKey2, "before世界");

    // Flush save, then fire the paired post-compositionend input({ isComposing: false }) -> must NOT re-commit or save twice
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeOrder2 + 1, "Order 2 commit must persist once");
    const save2 = hostCall(harness, "save_state");
    assert.deepEqual(plain(save2.params.arguments.state), { commitKey2: "before世界" });
    hostReply(harness, save2, panels.saveState(opened.job, save2.params.arguments.state));
    await settle();

    commit2.dispatch("input", { isComposing: false });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeOrder2 + 1, "paired post-compositionend input must not trigger a second save");
    assert.equal(commit2.value, "before世界");
    assert.equal(harness.api.getState().commitKey2, "before世界");

    // Subsequent genuine edit after Order 2 commit works normally
    commit2.value = "before世界!";
    commit2.dispatch("input", { isComposing: false });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeOrder2 + 2);
    assert.deepEqual(plain(hostCall(harness, "save_state").params.arguments.state), { commitKey2: "before世界!" });
  } finally {
    harness.cleanup();
  }
});

test("CCUI focus sync: JSON blur during composition discards preedit with zero saves (with and without deferred model update)", async () => {
  const panels = createCcuiPanels();
  const opened = panels.open({
    title: "Blur During Composition",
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

    // 1. Input blur during composition WITHOUT model update: preedit discarded, 0 saves, reverts to "before"
    nameField.focus();
    nameField.dispatch("compositionstart");
    nameField.value = "beforeni";
    nameField.dispatch("input", { isComposing: true });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0);

    nameField.blur();
    // Even if a trailing compositionend arrives after blur, it must not commit
    nameField.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "blur during composition without model update must produce zero saves");
    assert.equal(nameField.value, "before");
    assert.equal(harness.api.getState().name, "before");

    // 2. Input blur during composition WITH deferred model update: 0 saves, both field & state show "after"
    nameField.focus();
    nameField.dispatch("compositionstart");
    nameField.value = "beforenihao";
    nameField.dispatch("input", { isComposing: true });
    publish(projection, opened.job, { state: { name: "after" } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0);
    assert.equal(nameField.value, "beforenihao");
    assert.equal(harness.api.getState().name, "after");

    nameField.blur();
    nameField.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "blur during composition with deferred model update must produce zero saves");
    assert.equal(nameField.value, "after", "blur must reconcile deferred sync on input");
    assert.equal(harness.api.getState().name, "after");

    // 3. Textarea blur during composition WITH deferred model update: 0 saves, both field & state show "new bio"
    bioField.focus();
    bioField.dispatch("compositionstart");
    bioField.value = "old bio shijie";
    bioField.dispatch("input", { isComposing: true });
    publish(projection, opened.job, { state: { bio: "new bio" } });
    await pollOnce(harness, panels, opened.job);
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0);
    assert.equal(bioField.value, "old bio shijie");

    bioField.blur();
    bioField.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "blur during composition on textarea must produce zero saves");
    assert.equal(bioField.value, "new bio", "blur must reconcile deferred sync on textarea");
    assert.equal(harness.api.getState().bio, "new bio");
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

test("CCUI v2 JSX focus sync: focused <Input>, <Textarea>, <NumberInput> sync immediately when unedited, retain caret/focus across streaming, isolate invalid numeric drafts, and protect dirty edits", async () => {
  const jsxV1 = `
    const [name, setName] = useValue("name", "before");
    const [notes, setNotes] = useValue("notes", "before notes");
    const [qty, setQty] = useValue("qty", 2);
    const [other, setOther] = useValue("other", 0);
    return (
      <Stack gap={8}>
        <Input label="Name" valueKey="name" />
        <Textarea label="Notes" valueKey="notes" />
        <NumberInput label="Qty" valueKey="qty" min={1} max={20} step={1} />
        <Text>{String(other)}</Text>
      </Stack>
    );
  `;
  const jsxV2 = `
    const [name, setName] = useValue("name", "before");
    const [notes, setNotes] = useValue("notes", "before notes");
    const [qty, setQty] = useValue("qty", 2);
    const [other, setOther] = useValue("other", 0);
    return (
      <Stack gap={8}>
        <Alert title="Stream">Inserted above inputs</Alert>
        <Input label="Name" valueKey="name" />
        <Textarea label="Notes" valueKey="notes" />
        <NumberInput label="Qty" valueKey="qty" min={1} max={20} step={1} />
        <Text>{String(other)}</Text>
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
    await pollOnce(harness, panels, opened.job);

    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "text")[0], nameInput);
    assert.strictEqual(harness.context.document.activeElement, nameInput);
    assert.equal(nameInput.value, "after", "focused JSX <Input> must sync immediately to model update");

    // User edits mid-string with caret at 3 -> caret & focus retained across own input and unrelated model patch
    nameInput.value = "af!ter";
    nameInput.setSelectionRange(3, 3);
    nameInput.dispatch("input");
    assert.equal(nameInput.selectionStart, 3, "JSX <Input> own input must retain caret");
    publish(projection, opened.job, { state: { other: 1 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(nameInput.selectionStart, 3, "JSX <Input> unrelated model update must retain caret");
    assert.strictEqual(harness.context.document.activeElement, nameInput);

    harness.advanceTimers(250);
    const save1 = hostCall(harness, "save_state");
    assert.ok(save1);
    assert.deepEqual(plain(save1.params.arguments.state), { name: "af!ter" });
    hostReply(harness, save1, panels.saveState(opened.job, save1.params.arguments.state));
    await settle();
    assert.equal(panels.read(opened.job, 0).state.name, "af!ter");

    // 2. Focus <Textarea> without editing -> model updates state.notes = "after notes" -> DOM updates immediately
    notesArea.focus();
    publish(projection, opened.job, { state: { notes: "after notes" } });
    await pollOnce(harness, panels, opened.job);

    assert.strictEqual(harness.context.document.activeElement, notesArea);
    assert.equal(notesArea.value, "after notes", "focused JSX <Textarea> must sync immediately to model update");
    notesArea.value = "after! notes";
    notesArea.setSelectionRange(6, 6);
    notesArea.dispatch("input");
    assert.equal(notesArea.selectionStart, 6);
    harness.advanceTimers(250);
    const save2 = hostCall(harness, "save_state");
    assert.deepEqual(plain(save2.params.arguments.state), { notes: "after! notes" });
    hostReply(harness, save2, panels.saveState(opened.job, save2.params.arguments.state));
    await settle();

    // 3. Focused <NumberInput> syncs when unedited, preserves intermediate "7.0" & caret across streaming JSX update, and canonicalizes on blur
    numInput.focus();
    publish(projection, opened.job, { state: { qty: 7 } });
    await pollOnce(harness, panels, opened.job);
    assert.equal(numInput.value, "7", "focused JSX <NumberInput> must sync immediately to model update");

    numInput.value = "7.0";
    numInput.setSelectionRange(2, 2);
    numInput.dispatch("input");
    assert.equal(numInput.value, "7.0");
    assert.equal(numInput.selectionStart, 2);

    harness.advanceTimers(300);
    await settle();
    const r3 = hostCall(harness, "read_updates");
    hostReply(harness, r3, { patches: [], status: "live", revision: 9, program: c2.program });
    await settle();

    assert.strictEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "number")[0], numInput);
    assert.strictEqual(harness.context.document.activeElement, numInput);
    assert.equal(numInput.value, "7.0", "unchanged streaming JSX props must not clobber intermediate 7.0");
    assert.equal(numInput.selectionStart, 2, "unchanged streaming JSX update must retain caret");
    numInput.blur();
    assert.equal(numInput.value, "7", "blur on JSX NumberInput must canonicalize 7.0 -> 7");

    // 4. Invalid numeric drafts in JSX <NumberInput> must not mutate state or schedule saves
    const savesBeforeInvalidNum = hostCalls(harness, "save_state").length;
    numInput.focus();
    for (const badDraft of ["-", "abc", ""]) {
      numInput.value = badDraft;
      numInput.dispatch("input");
      harness.advanceTimers(250);
      assert.equal(harness.api.getState().qty, 7, `invalid JSX numeric draft "${badDraft}" must not mutate state`);
      assert.equal(hostCalls(harness, "save_state").length, savesBeforeInvalidNum, `invalid JSX numeric draft "${badDraft}" must not schedule save_state`);
      assert.equal(numInput.value, badDraft, `focused JSX NumberInput must keep invalid draft "${badDraft}"`);
    }
    // Unrelated model update preserves focused invalid draft
    numInput.value = "-";
    numInput.dispatch("input");
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 10, state: { other: 2 } });
    await settle();
    assert.equal(numInput.value, "-", "unrelated model update must preserve focused invalid JSX numeric draft");
    // External model update for qty clears draft and syncs immediately
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 11, state: { qty: 11 } });
    await settle();
    assert.equal(numInput.value, "11", "model update for qty must replace invalid JSX numeric draft");
    assert.equal(harness.api.getState().qty, 11);
    // badInput validity flag also produces 0 saves and reconciles on blur
    numInput.validity = { badInput: true };
    numInput.value = "";
    numInput.dispatch("input");
    harness.advanceTimers(250);
    assert.equal(harness.api.getState().qty, 11);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeInvalidNum);
    numInput.validity = { badInput: false };
    numInput.blur();
    assert.equal(numInput.value, "11");

    // 5. Truly dirty edit in JSX <Input> remains protected against model overwrites while dirty
    nameInput.focus();
    nameInput.value = "jsx-dirty";
    nameInput.dispatch("input");
    assert.deepEqual(plain(harness.api.getDirty()), ["name"]);
    harness.advanceTimers(300);
    await settle();
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "complete", revision: 12, state: { name: "model-blocked" } });
    await settle();
    assert.equal(harness.api.getState().name, "jsx-dirty");
    assert.equal(nameInput.value, "jsx-dirty", "dirty JSX <Input> must not be overwritten by model state");
  } finally {
    harness.cleanup();
  }
});

test("CCUI v2 JSX focus sync: IME preedit stays local on cancel & blur (0 saves, field & state show latest model value) and commits once for both event orders", async () => {
  const jsx = `
    const [cancelText, setCancelText] = useValue("cancelText", "before");
    const [order1Text, setOrder1Text] = useValue("order1Text", "before");
    const [order2Notes, setOrder2Notes] = useValue("order2Notes", "before");
    const [blurText, setBlurText] = useValue("blurText", "before");
    const [blurArea, setBlurArea] = useValue("blurArea", "old bio");
    const [order1Commits, setOrder1Commits] = useState(0);
    const [order2Commits, setOrder2Commits] = useState(0);
    return (
      <Stack gap={8}>
        <Input label="Cancel" valueKey="cancelText" />
        <Input label="Order1" value={order1Text} onChange={v => { setOrder1Text(v); setOrder1Commits(order1Commits + 1); }} />
        <Textarea label="Order2" value={order2Notes} onChange={v => { setOrder2Notes(v); setOrder2Commits(order2Commits + 1); }} />
        <Input label="BlurInput" valueKey="blurText" />
        <Textarea label="BlurArea" valueKey="blurArea" />
        <Text>{String("o1:" + order1Commits + ",o2:" + order2Commits)}</Text>
      </Stack>
    );
  `;
  const compiled = compileCcuiJsx(jsx, { final: true });
  assert.equal(compiled.ok, true, compiled.error);

  const panels = createCcuiPanels();
  const opened = panels.open({ title: "JSX IME Sync", jsx });
  const harness = await mountDynamic(await panelHtml(), opened);
  try {
    hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: 0 });
    await settle();

    const root = harness.elements.get("ui-root");
    const textInputs = findAll(root, n => n.tagName === "INPUT" && n.type === "text");
    const textareas = findAll(root, n => n.tagName === "TEXTAREA");
    const statusText = () => findAll(root, n => n.tagName === "P").at(-1)?.textContent;
    assert.equal(textInputs.length, 3);
    assert.equal(textareas.length, 2);
    const [cancelInput, order1Input, blurInput] = textInputs;
    const [order2Area, blurArea] = textareas;

    let rev = 1;
    const deliverModelState = async statePatch => {
      harness.advanceTimers(300);
      await settle();
      hostReply(harness, hostCall(harness, "read_updates"), { patches: [], status: "live", revision: rev++, state: statePatch });
      await settle();
    };

    // 1. Deferred model update + composing preedit + debounce advance + cancel -> 0 saves, field & state both show latest model value
    cancelInput.focus();
    cancelInput.dispatch("compositionstart");
    cancelInput.value = "beforeni";
    cancelInput.setSelectionRange(8, 8);
    cancelInput.dispatch("input", { isComposing: true });
    assert.equal(harness.api.getState().cancelText, "before", "JSX preedit must not mutate state");
    assert.deepEqual(plain(harness.api.getDirty()), []);

    await deliverModelState({ cancelText: "after-model" });
    assert.equal(harness.api.getState().cancelText, "after-model");
    assert.equal(cancelInput.value, "beforeni", "JSX preedit must not be clobbered mid-IME");
    assert.equal(cancelInput.selectionStart, 8);

    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "JSX composing input must produce zero preedit saves");

    cancelInput.value = "before";
    cancelInput.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "JSX cancelled composition must produce zero saves");
    assert.equal(cancelInput.value, "after-model", "JSX cancelled composition must reconcile field to latest model value");
    assert.equal(harness.api.getState().cancelText, "after-model");
    assert.strictEqual(harness.context.document.activeElement, cancelInput);

    // 2. Commit Order 1 (Chrome/Safari: compositionstart -> input({ isComposing: true }) -> compositionend)
    order1Input.focus();
    order1Input.dispatch("compositionstart");
    order1Input.value = "beforeni";
    order1Input.dispatch("input", { isComposing: true });
    await deliverModelState({ order1Text: "model-overwrite" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 0, "no preedit save before JSX Order 1 commit");
    assert.equal(statusText(), "o1:0,o2:0", "onChange must not fire during JSX composition");

    order1Input.value = "before你好";
    order1Input.setSelectionRange(8, 8);
    order1Input.dispatch("input", { isComposing: true });
    assert.equal(statusText(), "o1:0,o2:0", "isComposing input must not invoke JSX onChange");
    order1Input.dispatch("compositionend", { data: "你好" });
    assert.equal(statusText(), "o1:1,o2:0", "JSX Order 1 commit must invoke onChange exactly once");
    assert.equal(order1Input.value, "before你好");
    assert.equal(order1Input.selectionStart, 8);
    assert.equal(harness.api.getState().order1Text, "before你好");

    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 1, "JSX Order 1 commit must persist once");
    const jsxSave1 = hostCall(harness, "save_state");
    assert.deepEqual(plain(jsxSave1.params.arguments.state), { order1Text: "before你好" });
    hostReply(harness, jsxSave1, { status: "live", revision: rev++ });
    await settle();

    // 3. Commit Order 2 (Firefox/W3C: compositionstart -> compositionend -> input({ isComposing: false })) on <Textarea>
    order2Area.focus();
    order2Area.dispatch("compositionstart");
    order2Area.value = "beforesj";
    order2Area.dispatch("input", { isComposing: true });
    await deliverModelState({ order2Notes: "model-overwrite" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 1, "no preedit save before JSX Order 2 commit");
    assert.equal(statusText(), "o1:1,o2:0");

    order2Area.value = "before世界";
    order2Area.setSelectionRange(8, 8);
    order2Area.dispatch("compositionend", { data: "世界" });
    assert.equal(statusText(), "o1:1,o2:1", "JSX Order 2 compositionend must invoke onChange once");
    assert.equal(order2Area.value, "before世界");
    assert.equal(order2Area.selectionStart, 8);
    assert.equal(harness.api.getState().order2Notes, "before世界");

    // Flush save, then fire paired input({ isComposing: false }) -> must NOT re-invoke onChange or save twice
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 2, "JSX Order 2 commit must persist once");
    const jsxSave2 = hostCall(harness, "save_state");
    assert.deepEqual(plain(jsxSave2.params.arguments.state), { order2Notes: "before世界" });
    hostReply(harness, jsxSave2, { status: "live", revision: rev++ });
    await settle();

    order2Area.dispatch("input", { isComposing: false });
    harness.advanceTimers(250);
    assert.equal(statusText(), "o1:1,o2:1", "paired post-compositionend input must not invoke JSX onChange a second time");
    assert.equal(hostCalls(harness, "save_state").length, 2, "paired post-compositionend input must not schedule a second save");

    // Follow-up regular edit after Order 2 commit works normally
    order2Area.value = "before世界!";
    order2Area.dispatch("input", { isComposing: false });
    assert.equal(statusText(), "o1:1,o2:2");
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, 3);
    const jsxSave2Followup = hostCall(harness, "save_state");
    assert.deepEqual(plain(jsxSave2Followup.params.arguments.state), { order2Notes: "before世界!" });
    hostReply(harness, jsxSave2Followup, { status: "live", revision: rev++ });
    await settle();

    // 4. Blur during composition on JSX <Input> WITHOUT model update -> 0 saves, reverts to bound value
    const savesBeforeBlur = hostCalls(harness, "save_state").length;
    blurInput.focus();
    blurInput.dispatch("compositionstart");
    blurInput.value = "beforeni";
    blurInput.dispatch("input", { isComposing: true });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur);

    blurInput.blur();
    blurInput.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur, "JSX blur during composition without model update must produce zero saves");
    assert.equal(blurInput.value, "before");
    assert.equal(harness.api.getState().blurText, "before");

    // 5. Blur during composition on JSX <Input> and <Textarea> WITH deferred model update -> 0 saves, reconciles to latest model value
    blurInput.focus();
    blurInput.dispatch("compositionstart");
    blurInput.value = "beforenihao";
    blurInput.dispatch("input", { isComposing: true });
    await deliverModelState({ blurText: "blur-input-synced" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur);
    assert.equal(blurInput.value, "beforenihao");

    blurInput.blur();
    blurInput.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur, "JSX <Input> blur during composition must produce zero saves");
    assert.equal(blurInput.value, "blur-input-synced");
    assert.equal(harness.api.getState().blurText, "blur-input-synced");

    blurArea.focus();
    blurArea.dispatch("compositionstart");
    blurArea.value = "old bio preedit";
    blurArea.dispatch("input", { isComposing: true });
    await deliverModelState({ blurArea: "blur-area-synced" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur);
    assert.equal(blurArea.value, "old bio preedit");

    blurArea.blur();
    blurArea.dispatch("compositionend", { data: "" });
    harness.advanceTimers(250);
    assert.equal(hostCalls(harness, "save_state").length, savesBeforeBlur, "JSX <Textarea> blur during composition must produce zero saves");
    assert.equal(blurArea.value, "blur-area-synced");
    assert.equal(harness.api.getState().blurArea, "blur-area-synced");
  } finally {
    harness.cleanup();
  }
});
