import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { createCcuiPanels } from "../src/ccui/panels.mjs";
import { ccuiUiState, evaluateCcuiExpression, normalizeCcuiState, reconcileCcuiChoiceState, validateCcuiUi } from "../src/ccui/ui.mjs";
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

function createPanelHarness(html, { locale = "en-US", initialNow = 1_000_000 } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  let activeElement = null;
  let nowMs = initialNow;
  const makeElement = (tag, id = "") => {
    const attributes = new Map(), classes = new Set();
    const el = {
      tagName: tag.toUpperCase(), id, className: "", dataset: {}, hidden: false, disabled: false, checked: false,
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
  const FakeDate = Object.assign(function (...args) { return args.length ? new Date(...args) : new Date(nowMs); }, { now: () => nowMs, parse: Date.parse, UTC: Date.UTC });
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
  vm.runInContext(`${scriptMatch[1]}\nglobalThis.__ccuiTest = { apply, uiSaveState, uiSetState, uiAction, uiShareText, uiPreviewValid, uiApplyPanel, uiMergeState, getRevision() { return revision; }, getState() { return Object.fromEntries(uiState); }, getDirty() { return [...dirtyUiState]; }, getSavedKeyRevisions() { return Object.fromEntries(savedKeyRevision); } };`, context);
  return {
    elements, sent, api: context.__ccuiTest,
    advanceClock(ms) { nowMs += ms; },
    postFromParent(data) { for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data }); },
    advanceTimers(ms) {
      for (const [id, timer] of [...scheduled]) {
        if (timer.ms === ms) { globalThis.clearTimeout(id); timers.delete(id); scheduled.delete(id); timer.fn(); }
      }
    },
    cleanup() { for (const id of timers) globalThis.clearTimeout(id); timers.clear(); scheduled.clear(); },
  };
}

async function mountDynamic(html, data) {
  const harness = createPanelHarness(html), init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} }); await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } }); await Promise.resolve();
  return harness;
}

const hostReply = (harness, request, data) => harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });
const hostCalls = (harness, name) => harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name);
const hostCall = (harness, name) => hostCalls(harness, name).at(-1);
const settle = () => new Promise(resolve => setImmediate(resolve));

test("CCUI choice reconciliation and validation helpers handle fallbacks, falsy options, multi-control keys, and rejection", () => {
  const selectAC = { id: "c", type: "select", key: "choice", label: "Choice", options: ["A", "C"] };
  assert.deepEqual(reconcileCcuiChoiceState([selectAC], { choice: "B" }), { choice: "A" });
  assert.deepEqual(reconcileCcuiChoiceState([{ ...selectAC, value: "C" }], { choice: "B" }), { choice: "C" });
  // Stale literal node.value ("B") is ignored in favor of options[0] ("A")
  assert.deepEqual(reconcileCcuiChoiceState([{ ...selectAC, value: "B" }], { choice: "B" }), { choice: "A" });
  // Valid selection is preserved even if node.value points to another valid option
  assert.deepEqual(reconcileCcuiChoiceState([{ ...selectAC, value: "A" }], { choice: "C" }), { choice: "C" });
  // Expression-backed control with absent state key does not invent state
  assert.deepEqual(reconcileCcuiChoiceState([{ ...selectAC, value: { ref: "other" } }], { other: "A" }), { other: "A" });
  // Falsy valid options (0, false, "") work properly
  const falsyNodes = [
    { id: "n", type: "select", key: "num", label: "Num", options: [{ label: "Zero", value: 0 }, { label: "One", value: 1 }], value: 0 },
    { id: "b", type: "radio", key: "bool", label: "Bool", options: [{ label: "No", value: false }, { label: "Yes", value: true }], value: false },
    { id: "e", type: "tabs", key: "empty", label: "Empty", options: [{ label: "None", value: "" }, { label: "Some", value: "x" }], value: "" },
  ];
  assert.deepEqual(reconcileCcuiChoiceState(falsyNodes, { num: 9, bool: "nope", empty: "gone" }), { num: 0, bool: false, empty: "" });
  assert.throws(() => normalizeCcuiState([selectAC], { choice: "B" }), /available options/i);
  assert.throws(() => normalizeCcuiState(falsyNodes, { num: "0" }), /available options/i);
  assert.deepEqual(normalizeCcuiState(falsyNodes, { num: 0, bool: false, empty: "" }), { num: 0, bool: false, empty: "" });

  // Multiple choice controls sharing one key use common options consistently
  const shared = [
    { id: "t", type: "tabs", key: "mode", label: "Tabs", options: ["a", "b"] },
    { id: "r", type: "radio", key: "mode", label: "Radio", options: ["c", "b"] },
  ];
  const reconciledShared = reconcileCcuiChoiceState(shared, { mode: "a" });
  assert.deepEqual(reconciledShared, { mode: "b" });
  assert.deepEqual(normalizeCcuiState(shared, reconciledShared), { mode: "b" });
  assert.throws(() => normalizeCcuiState(shared, { mode: "a" }), /available options/i);

  // ccuiUiState reconciles stale literal node.value on open while still rejecting invalid explicit initial state
  assert.deepEqual({ ...ccuiUiState([{ ...selectAC, value: "B" }]).state }, { choice: "A" });
  assert.throws(() => ccuiUiState([selectAC], { choice: "B" }), /available options/i);
});

test("CCUI reconciles removed option across select, tabs, and radio on patch, ui replace, metrics, Share, and remount", async () => {
  const html = await panelHtml();
  for (const type of ["select", "tabs", "radio"]) {
    const panels = createCcuiPanels();
    const control = { id: "ctrl", type, key: "choice", label: "Choice", options: ["A", "B"], value: "B" };
    const ui = [
      {
        id: "wrap",
        type: "stack",
        children: [
          control,
          { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
          { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
        ],
      },
    ];
    const panel = panels.open({ title: `Choice (${type})`, ui });
    assert.deepEqual(panel.state, { choice: "B" });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      // User confirms/saves "B"
      panels.saveState(panel.job, { choice: "B" });
      const revBeforePatch = panels.read(panel.job, 0).revision;
      assert.equal(mounted.api.getState().choice, "B");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "B");

      // 1. Patch removes "B" (while node STILL carries old literal value: "B") -> reconciles to options[0] ("A")
      publish(projection, panel.job, { patch: { id: "ctrl", set: { options: ["A", "C"] } } });
      const inc = panels.read(panel.job, revBeforePatch);
      assert.equal(inc.revision, revBeforePatch + 1);
      assert.ok(Array.isArray(inc.ui), `${type}: incremental read should include updated ui`);
      assert.deepEqual(inc.state, { choice: "A" }, `${type}: incremental read must bump stateRevision and deliver reconciled state`);
      assert.equal(panels.read(panel.job, 0).ignored, undefined);

      // Mounted frontend applies update -> control, state, linked metric, and Share all emit "A"
      mounted.advanceTimers(300); await settle();
      const pollPatch = hostCall(mounted, "read_updates");
      hostReply(mounted, pollPatch, panels.read(panel.job, pollPatch.params.arguments.since));
      await settle();

      assert.equal(mounted.api.getState().choice, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);
      assert.doesNotMatch(mounted.api.uiShareText(), /choice=B/);
      if (type === "select") {
        const selectEl = findId(root, "ccui-ui-ctrl");
        assert.equal(selectEl.value, "A");
        assert.deepEqual(selectEl.children.map(o => o.value), ["A", "C"]);
      } else if (type === "tabs") {
        const tabBtns = findAll(root, n => n.tagName === "BUTTON" && n.getAttribute("role") === "tab");
        assert.deepEqual(tabBtns.map(b => b.textContent), ["A", "C"]);
        assert.equal(tabBtns[0].getAttribute("aria-selected"), "true");
        assert.equal(tabBtns[1].getAttribute("aria-selected"), "false");
      } else {
        const radios = findAll(root, n => n.tagName === "INPUT" && n.type === "radio");
        assert.deepEqual(radios.map(r => r.value), ["A", "C"]);
        assert.equal(radios[0].checked, true);
        assert.equal(radios[1].checked, false);
      }

      // Explicit Share button sends choice: "A" in model context
      const sharing = mounted.api.uiAction({ share: true });
      const ctxMsg = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
      assert.deepEqual({ ...ctxMsg.params.structuredContent.ccui.state }, { choice: "A" });
      mounted.postFromParent({ jsonrpc: "2.0", id: ctxMsg.id, result: {} });
      await sharing;

      // Remounted client (since: 0) matches mounted client identically
      const remounted = await mountDynamic(html, panel);
      try {
        const rRead = hostCall(remounted, "read_updates");
        hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
        await settle();
        const rRoot = remounted.elements.get("ui-root");
        assert.equal(remounted.api.getState().choice, "A");
        assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "A");
        assert.match(remounted.api.uiShareText(), /choice=A/);
      } finally { remounted.cleanup(); }

      // 2. Replacing ui removing "A" with explicit valid fallback value: "D" -> reconciles to "D"
      const revBeforeReplace = panels.read(panel.job, 0).revision;
      publish(projection, panel.job, {
        ui: [
          { id: "ctrl", type, key: "choice", label: "Choice", options: ["C", "D"], value: "D" },
          { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
        ],
      });
      const incReplace = panels.read(panel.job, revBeforeReplace);
      assert.deepEqual(incReplace.state, { choice: "D" });

      mounted.advanceTimers(300); await settle();
      const pollReplace = hostCall(mounted, "read_updates");
      hostReply(mounted, pollReplace, panels.read(panel.job, pollReplace.params.arguments.since));
      await settle();

      assert.equal(mounted.api.getState().choice, "D");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "D");
      assert.match(mounted.api.uiShareText(), /choice=D/);

      // 3. Patching options while keeping "D" preserves valid selection even if node.value is "C"
      const revBeforeKeep = panels.read(panel.job, 0).revision;
      publish(projection, panel.job, { patch: { id: "ctrl", set: { options: ["C", "D", "E"], value: "C" } } });
      const incKeep = panels.read(panel.job, revBeforeKeep);
      assert.equal(incKeep.state, undefined);
      assert.equal(panels.read(panel.job, 0).state.choice, "D");
    } finally { mounted.cleanup(); }
  }
});

test("CCUI rejects stale saveState and invalid raw.state atomically after option removal without leaking quota or retiredKeys", () => {
  const panels = createCcuiPanels();
  const makeInputs = keys => keys.map(k => ({ id: `in_${k}`, type: "input", key: k, label: k }));
  const panel = panels.open({
    title: "Atomic Choice Guard",
    ui: [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"], value: "B" },
      ...makeInputs(["ret1", "ret2"]),
    ],
  });
  const projection = panels.projection();

  // Replace UI so ret1 & ret2 retire while sel + a1..a62 occupy 63 slots (1 spare slot) and "B" is removed
  const active62 = Array.from({ length: 62 }, (_, i) => `a${i + 1}`);
  publish(projection, panel.job, {
    ui: [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "C"] },
      ...makeInputs(active62),
    ],
  });
  const before = panels.read(panel.job, 0);
  assert.equal(before.state.choice, "A");

  // Stale in-flight saveState with removed option "B" + retired key ret1 MUST fail atomically
  assert.throws(() => panels.saveState(panel.job, { choice: "B", ret1: "should-not-promote" }), /available options/i);
  const afterBadSave = panels.read(panel.job, 0);
  assert.deepEqual(afterBadSave.state, before.state);
  assert.equal(afterBadSave.revision, before.revision);

  // Invalid raw.state with removed option "B" MUST be ignored without mutating state
  publish(projection, panel.job, { state: { choice: "B" } });
  const afterBadRaw = panels.read(panel.job, 0);
  assert.equal(afterBadRaw.ignored, 1);
  assert.deepEqual(afterBadRaw.state, before.state);
  assert.equal(afterBadRaw.revision, before.revision);

  // Because ret1 was NOT promoted on failed saveState, ret2 still fits in the 64th slot with valid choice "C"
  const okSave = panels.saveState(panel.job, { choice: "C", ret2: "promoted" });
  assert.equal(okSave.revision, before.revision + 1);
  assert.equal(panels.read(panel.job, 0).state.choice, "C");
  assert.equal(panels.read(panel.job, 0).state.ret2, "promoted");
  assert.throws(() => panels.saveState(panel.job, { ret1: "overflow" }), /not declared/i);
});

test("CCUI reconciles unsaved dirty choice on mounted frontend without firing doomed save_state or blocking backend state", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Dirty Choice Reconcile",
    ui: [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"] },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    ],
  });
  const projection = panels.projection();
  const mounted = await mountDynamic(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    // User picks "B" locally; 250ms save debounce has NOT fired yet
    const selectEl = findId(mounted.elements.get("ui-root"), "ccui-ui-sel");
    selectEl.value = "B";
    selectEl.dispatch("change");
    assert.equal(mounted.api.getState().choice, "B");
    assert.deepEqual([...mounted.api.getDirty()], ["choice"]);
    assert.equal(hostCall(mounted, "save_state"), undefined);

    // Before debounce fires, model removes "B" (backend had "A", so backend does NOT even emit state)
    publish(projection, panel.job, { patch: { id: "sel", set: { options: ["A", "C"] } } });
    const revAfterPatch = panels.read(panel.job, 0).revision;
    mounted.advanceTimers(300); await settle();
    const poll = hostCall(mounted, "read_updates");
    hostReply(mounted, poll, panels.read(panel.job, poll.params.arguments.since));
    await settle();

    // Mounted frontend reconciles "B" -> "A", clears dirty state, and updates metric + Share
    assert.equal(mounted.api.getState().choice, "A");
    assert.deepEqual([...mounted.api.getDirty()], []);
    assert.equal(findAll(mounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "A");
    assert.match(mounted.api.uiShareText(), /choice=A/);

    // Debounce timer fires -> NO doomed save_state({ choice: "B" }) and NO warning notice
    mounted.advanceTimers(250); await settle();
    assert.equal(hostCall(mounted, "save_state"), undefined);
    assert.equal(mounted.elements.get("ui-notice").hidden, true);

    // Within <1s window, user picks "C" unsaved, then model replaces options to ["A", "D"] WITH explicit state { choice: "D" }
    mounted.api.uiSetState("choice", "C");
    assert.deepEqual([...mounted.api.getDirty()], ["choice"]);
    publish(projection, panel.job, {
      patch: { id: "sel", set: { options: ["A", "D"] } },
      state: { choice: "D" },
    });
    mounted.advanceTimers(300); await settle();
    const poll2 = hostCall(mounted, "read_updates");
    hostReply(mounted, poll2, panels.read(panel.job, poll2.params.arguments.since));
    await settle();

    assert.equal(mounted.api.getState().choice, "D");
    assert.deepEqual([...mounted.api.getDirty()], []);
    assert.equal(mounted.api.getRevision(), revAfterPatch + 1);
    assert.equal(findAll(mounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "D");
  } finally { mounted.cleanup(); }
});

test("CCUI preserves saved choice state when the choice control is completely removed from ui", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const panel = panels.open({
    title: "Remove Control Preserve State",
    ui: [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"] },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    ],
  });
  panels.saveState(panel.job, { choice: "B" });
  const projection = panels.projection();

  const mounted = await mountDynamic(html, panel);
  try {
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();
    assert.equal(mounted.api.getState().choice, "B");

    // Replace UI completely removing the select control while keeping a metric referencing "choice"
    publish(projection, panel.job, {
      ui: [
        { id: "done", type: "heading", text: "Summary" },
        { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
      ],
    });
    assert.equal(panels.read(panel.job, 0).state.choice, "B");

    mounted.advanceTimers(300); await settle();
    const poll = hostCall(mounted, "read_updates");
    hostReply(mounted, poll, panels.read(panel.job, poll.params.arguments.since));
    await settle();

    assert.equal(mounted.api.getState().choice, "B");
    assert.equal(findAll(mounted.elements.get("ui-root"), n => n.className === "ui-metric-value")[0].textContent, "B");
    assert.match(mounted.api.uiShareText(), /choice=B/);
  } finally { mounted.cleanup(); }
});

test("CCUI atomically rejects disjoint choice intersections across server and client and reconciles compatible shared replacements", async () => {
  const html = await panelHtml();

  // Direct UI validation rejects disjoint shared choice controls (pair, triple, and strict-type mismatch)
  const disjointPair = [
    { id: "t", type: "tabs", key: "mode", label: "Tabs", options: ["A", "B"] },
    { id: "r", type: "radio", key: "mode", label: "Radio", options: ["C", "D"] },
  ];
  assert.throws(() => validateCcuiUi(disjointPair), /common option/i);
  assert.throws(() => validateCcuiUi([
    { id: "c1", type: "select", key: "mode", label: "One", options: ["A", "B"] },
    { id: "c2", type: "tabs", key: "mode", label: "Two", options: ["B", "C"] },
    { id: "c3", type: "radio", key: "mode", label: "Three", options: ["C", "A"] },
  ]), /common option/i);
  assert.throws(() => validateCcuiUi([
    { id: "n1", type: "select", key: "num", label: "Num", options: [{ label: "1", value: 1 }] },
    { id: "n2", type: "radio", key: "num", label: "Str", options: [{ label: "1", value: "1" }] },
  ]), /common option/i);

  const panels = createCcuiPanels();
  assert.throws(() => panels.open({ title: "Disjoint Open", ui: disjointPair }), /common option/i);

  // Start with two controls sharing common option "B"
  const initialUi = [
    { id: "t", type: "tabs", key: "mode", label: "Tabs", options: ["A", "B"], value: "B" },
    { id: "r", type: "radio", key: "mode", label: "Radio", options: ["B", "C"] },
    { id: "m", type: "metric", label: "Mode", value: { ref: "mode" } },
    { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
  ];
  const panel = panels.open({ title: "Shared Choices", ui: initialUi });
  assert.deepEqual(panel.state, { mode: "B" });
  const projection = panels.projection();

  const mounted = await mountDynamic(html, panel);
  try {
    const root = mounted.elements.get("ui-root");
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    const checkSelected = expected => {
      const tabBtns = findAll(root, n => n.tagName === "BUTTON" && n.getAttribute("role") === "tab");
      const activeTabs = tabBtns.filter(b => b.getAttribute("aria-selected") === "true").map(b => b.textContent);
      const radios = findAll(root, n => n.tagName === "INPUT" && n.type === "radio");
      const checkedRadios = radios.filter(r => r.checked).map(r => r.value);
      assert.deepEqual(activeTabs, [expected]);
      assert.deepEqual(checkedRadios, [expected]);
      assert.equal(mounted.api.getState().mode, expected);
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, expected);
      assert.match(mounted.api.uiShareText(), new RegExp(`mode=${expected}`));
    };
    checkSelected("B");

    // 1. Incompatible patch removes the common option "B" from tabs -> rejected atomically on backend
    publish(projection, panel.job, { patch: { id: "t", set: { options: ["A", "D"] } } });
    const afterBadPatch = panels.read(panel.job, 0);
    assert.equal(afterBadPatch.ignored, 1);
    assert.equal(afterBadPatch.revision, 0);
    assert.deepEqual(afterBadPatch.state, { mode: "B" });

    // 2. Incompatible ui replacement with disjoint options -> rejected atomically on backend
    publish(projection, panel.job, { ui: disjointPair, state: { mode: "A" } });
    const afterBadUi = panels.read(panel.job, 0);
    assert.equal(afterBadUi.ignored, 2);
    assert.equal(afterBadUi.revision, 0);
    assert.deepEqual(afterBadUi.state, { mode: "B" });

    // 3. Client-side defensive parity: uiPreviewValid, uiApplyPanel, and synthetic read_updates all reject disjoint UI
    assert.equal(mounted.api.uiPreviewValid(disjointPair), false);
    assert.equal(mounted.api.uiApplyPanel({ ui: disjointPair }), false);
    mounted.advanceTimers(300); await settle();
    const badPoll = hostCall(mounted, "read_updates");
    hostReply(mounted, badPoll, { patches: [], status: "live", revision: 99, ui: disjointPair, state: { mode: "A" } });
    await settle();
    assert.equal(mounted.api.getRevision(), 0);
    checkSelected("B");
    assert.throws(() => panels.saveState(panel.job, { mode: "A" }), /available options/i);
    assert.deepEqual(panels.saveState(panel.job, { mode: "B" }), { status: "live", revision: 0 });

    // 4. Compatible update replacing both controls with a new common option "E" reconciles cleanly
    const compatibleUi = [
      { id: "t", type: "tabs", key: "mode", label: "Tabs", options: ["D", "E"] },
      { id: "r", type: "radio", key: "mode", label: "Radio", options: ["E", "F"] },
      { id: "m", type: "metric", label: "Mode", value: { ref: "mode" } },
      { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
    ];
    assert.equal(mounted.api.uiPreviewValid(compatibleUi), true);
    publish(projection, panel.job, { ui: compatibleUi });
    const inc = panels.read(panel.job, 0);
    assert.equal(inc.ignored, 2);
    assert.equal(inc.revision, 1);
    assert.deepEqual(inc.state, { mode: "E" });

    mounted.advanceTimers(300); await settle();
    const okPoll = hostCall(mounted, "read_updates");
    hostReply(mounted, okPoll, panels.read(panel.job, okPoll.params.arguments.since));
    await settle();

    assert.equal(mounted.api.getRevision(), 1);
    checkSelected("E");
    assert.throws(() => panels.saveState(panel.job, { mode: "B" }), /available options/i);
    assert.deepEqual(panels.saveState(panel.job, { mode: "E" }), { status: "live", revision: 1 });

    // Explicit Share emits mode: "E"
    const sharing = mounted.api.uiAction({ share: true });
    const ctxMsg = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
    assert.deepEqual({ ...ctxMsg.params.structuredContent.ccui.state }, { mode: "E" });
    mounted.postFromParent({ jsonrpc: "2.0", id: ctxMsg.id, result: {} });
    await sharing;

    // Remounted client (since: 0) converges identically on "E"
    const remounted = await mountDynamic(html, panel);
    try {
      const rRead = hostCall(remounted, "read_updates");
      hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
      await settle();
      const rRoot = remounted.elements.get("ui-root");
      assert.equal(remounted.api.getState().mode, "E");
      assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "E");
      assert.match(remounted.api.uiShareText(), /mode=E/);
      const rTabs = findAll(rRoot, n => n.tagName === "BUTTON" && n.getAttribute("role") === "tab");
      assert.deepEqual(rTabs.filter(b => b.getAttribute("aria-selected") === "true").map(b => b.textContent), ["E"]);
      const rRadios = findAll(rRoot, n => n.tagName === "INPUT" && n.type === "radio");
      assert.deepEqual(rRadios.filter(r => r.checked).map(r => r.value), ["E"]);
    } finally { remounted.cleanup(); }
  } finally { mounted.cleanup(); }
});

test("CCUI reconciles absent expression-backed choice defaults when options or referenced state become invalid without mutating referenced state", async () => {
  const html = await panelHtml();

  // Pure expression evaluator covers operations, derived references, depth cap, and cycle protection
  assert.equal(evaluateCcuiExpression({ op: "if", args: [{ op: "and", args: [{ op: "gt", args: [{ ref: "x" }, 2] }, { op: "not", args: [{ op: "eq", args: [{ ref: "y" }, 0] }] }] }, { op: "clamp", args: [{ op: "round", args: [{ op: "divide", args: [{ op: "add", args: [10, 5] }, 4] }, 1] }, 0, 10] }, 0] }, { x: 3, y: 1 }, []), 3.8);
  assert.equal(evaluateCcuiExpression({ op: "or", args: [{ op: "lt", args: [5, 3] }, { op: "lte", args: [3, 3] }] }, {}, []), true);
  assert.equal(evaluateCcuiExpression({ op: "gte", args: [{ op: "subtract", args: [10, 4] }, { op: "min", args: [6, 9] }] }, {}, []), true);
  assert.equal(evaluateCcuiExpression({ op: "max", args: [{ op: "multiply", args: [2, 3] }, 4] }, {}, []), 6);
  const cyclicNodes = [
    { id: "c1", type: "select", key: "a", label: "A", options: ["X", "Y"], value: { ref: "b" } },
    { id: "c2", type: "select", key: "b", label: "B", options: ["X", "Y"], value: { ref: "a" } },
  ];
  assert.equal(evaluateCcuiExpression({ ref: "a" }, {}, cyclicNodes), undefined);
  const reconciledCycle = reconcileCcuiChoiceState(cyclicNodes, {});
  assert.deepEqual(reconciledCycle, { a: "X" });
  assert.equal(evaluateCcuiExpression({ ref: "b" }, reconciledCycle, cyclicNodes), "X");

  // Unit checks: valid absent expression stays absent; invalid absent expression reconciles without mutating preset; explicit invalid initial still throws
  const exprSelectAB = { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"], value: { ref: "preset" } };
  const exprSelectAC = { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "C"], value: { ref: "preset" } };
  assert.deepEqual({ ...ccuiUiState([exprSelectAB], { preset: "B" }).state }, { preset: "B" });
  assert.deepEqual({ ...ccuiUiState([exprSelectAC], { preset: "B" }).state }, { preset: "B", choice: "A" });
  assert.throws(() => ccuiUiState([exprSelectAC], { choice: "B" }), /available options/i);

  // 1. Options change invalidating absent expression default across select, tabs, and radio
  for (const type of ["select", "tabs", "radio"]) {
    const panels = createCcuiPanels();
    const ui = [
      { id: "ctrl", type, key: "choice", label: "Choice", options: ["A", "B"], value: { ref: "preset" } },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
      { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
    ];
    const panel = panels.open({ title: `Expr Choice (${type})`, ui, state: { preset: "B" } });
    assert.deepEqual(panel.state, { preset: "B" });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      // Initial valid expression default renders "B" across control & linked metric without inventing explicit choice or mutating preset
      assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
      assert.equal(mounted.api.getState().preset, "B");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "B");
      if (type === "select") assert.equal(findId(root, "ccui-ui-ctrl").value, "B");
      else if (type === "tabs") assert.deepEqual(findAll(root, n => n.tagName === "BUTTON" && n.getAttribute("role") === "tab").filter(b => b.getAttribute("aria-selected") === "true").map(b => b.textContent), ["B"]);
      else assert.deepEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "radio").filter(r => r.checked).map(r => r.value), ["B"]);

      // Change options to ["A", "C"] -> backend reconciles absent choice to "A", bumps stateRevision, keeps preset === "B"
      publish(projection, panel.job, { patch: { id: "ctrl", set: { options: ["A", "C"] } } });
      const inc = panels.read(panel.job, 0);
      assert.equal(inc.ignored, undefined);
      assert.equal(inc.revision, 1);
      assert.deepEqual(inc.state, { preset: "B", choice: "A" });

      mounted.advanceTimers(300); await settle();
      const poll = hostCall(mounted, "read_updates");
      hostReply(mounted, poll, panels.read(panel.job, poll.params.arguments.since));
      await settle();

      assert.equal(mounted.api.getRevision(), 1);
      assert.equal(mounted.api.getState().choice, "A");
      assert.equal(mounted.api.getState().preset, "B");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);
      assert.match(mounted.api.uiShareText(), /preset=B/);
      if (type === "select") assert.equal(findId(root, "ccui-ui-ctrl").value, "A");
      else if (type === "tabs") assert.deepEqual(findAll(root, n => n.tagName === "BUTTON" && n.getAttribute("role") === "tab").filter(b => b.getAttribute("aria-selected") === "true").map(b => b.textContent), ["A"]);
      else assert.deepEqual(findAll(root, n => n.tagName === "INPUT" && n.type === "radio").filter(r => r.checked).map(r => r.value), ["A"]);

      // save_state rejects removed "B" and accepts "C" without mutating preset
      assert.throws(() => panels.saveState(panel.job, { choice: "B" }), /available options/i);

      // Share button emits choice: "A", preset: "B"
      const sharing = mounted.api.uiAction({ share: true });
      const ctxMsg = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
      assert.deepEqual({ ...ctxMsg.params.structuredContent.ccui.state }, { preset: "B", choice: "A" });
      mounted.postFromParent({ jsonrpc: "2.0", id: ctxMsg.id, result: {} });
      await sharing;

      // Remount (since: 0) matches identically
      const remounted = await mountDynamic(html, panel);
      try {
        const rRead = hostCall(remounted, "read_updates");
        hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
        await settle();
        const rRoot = remounted.elements.get("ui-root");
        assert.deepEqual({ ...remounted.api.getState() }, { preset: "B", choice: "A" });
        assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "A");
        assert.match(remounted.api.uiShareText(), /choice=A/);
        assert.match(remounted.api.uiShareText(), /preset=B/);
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 2. State-only `preset` update to an invalid option ("Z") while `choice` is absent reconciles choice -> "A" without modifying preset
  {
    const panels = createCcuiPanels();
    const ui = [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"], value: { ref: "preset" } },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    ];
    const panel = panels.open({ title: "State-Only Preset Invalidation", ui, state: { preset: "B" } });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      // Valid preset update ("A") keeps choice absent and reactive
      publish(projection, panel.job, { state: { preset: "A" } });
      assert.deepEqual(panels.read(panel.job, 0).state, { preset: "A" });
      mounted.advanceTimers(300); await settle();
      const pollValid = hostCall(mounted, "read_updates");
      hostReply(mounted, pollValid, panels.read(panel.job, pollValid.params.arguments.since));
      await settle();
      assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
      assert.equal(findId(root, "ccui-ui-sel").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");

      // Invalid preset update ("Z") materializes choice: "A" while preserving preset: "Z"
      publish(projection, panel.job, { state: { preset: "Z" } });
      const incInvalid = panels.read(panel.job, 1);
      assert.equal(incInvalid.revision, 2);
      assert.deepEqual(incInvalid.state, { preset: "Z", choice: "A" });

      mounted.advanceTimers(300); await settle();
      const pollInvalid = hostCall(mounted, "read_updates");
      hostReply(mounted, pollInvalid, incInvalid);
      await settle();

      assert.equal(mounted.api.getRevision(), 2);
      assert.deepEqual({ ...mounted.api.getState() }, { preset: "Z", choice: "A" });
      assert.equal(findId(root, "ccui-ui-sel").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);
      assert.match(mounted.api.uiShareText(), /preset=Z/);

      // Remount matches identically
      const remounted = await mountDynamic(html, panel);
      try {
        const rRead = hostCall(remounted, "read_updates");
        hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
        await settle();
        assert.deepEqual({ ...remounted.api.getState() }, { preset: "Z", choice: "A" });
        assert.equal(findId(remounted.elements.get("ui-root"), "ccui-ui-sel").value, "A");
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 3. Frontend uiMergeState reconciles absent expression choice even when a state-only payload omits `choice`, AND combined patch+state updating preset stays reactive
  {
    const panels = createCcuiPanels();
    const ui = [
      { id: "sel", type: "select", key: "choice", label: "Choice", options: ["A", "B"], value: { ref: "preset" } },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    ];
    const panel = panels.open({ title: "Combined Patch + Preset", ui, state: { preset: "B" } });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      // Combined patch changing options to ["A", "C"] AND state updating preset to "C" keeps choice absent and reactive at "C"
      publish(projection, panel.job, {
        patch: { id: "sel", set: { options: ["A", "C"] } },
        state: { preset: "C" },
      });
      const incCombined = panels.read(panel.job, 0);
      assert.deepEqual(incCombined.state, { preset: "C" });

      mounted.advanceTimers(300); await settle();
      const pollCombined = hostCall(mounted, "read_updates");
      hostReply(mounted, pollCombined, incCombined);
      await settle();
      assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
      assert.equal(mounted.api.getState().preset, "C");
      assert.equal(findId(root, "ccui-ui-sel").value, "C");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "C");

      // Direct client-only uiMergeState({ preset: "Z" }) reconciles absent choice to "A" without touching preset
      assert.equal(mounted.api.uiMergeState({ preset: "Z" }), true);
      assert.deepEqual({ ...mounted.api.getState() }, { preset: "Z", choice: "A" });
    } finally { mounted.cleanup(); }
  }
});

test("CCUI resolves one effective value for multiple choice controls sharing a key with distinct or diverging expression defaults", async () => {
  const html = await panelHtml();

  // Unit checks: diverging valid defaults -> first valid in document order; invalid first + valid second -> second; both invalid -> allowed[0]; falsy valid preserved; identical valid stays absent
  const dualSelectUi = [
    { id: "sel1", type: "select", key: "choice", label: "Choice 1", options: ["A", "B"], value: { ref: "p1" } },
    { id: "sel2", type: "select", key: "choice", label: "Choice 2", options: ["A", "B"], value: { ref: "p2" } },
    { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
  ];
  assert.deepEqual(reconcileCcuiChoiceState(dualSelectUi, { p1: "A", p2: "B" }), { p1: "A", p2: "B", choice: "A" });
  assert.deepEqual(reconcileCcuiChoiceState(dualSelectUi, { p1: "Z", p2: "B" }), { p1: "Z", p2: "B", choice: "B" });
  assert.deepEqual(reconcileCcuiChoiceState(dualSelectUi, { p1: "Z", p2: "Y" }), { p1: "Z", p2: "Y", choice: "A" });
  assert.deepEqual(reconcileCcuiChoiceState(dualSelectUi, { p1: "A", p2: "A" }), { p1: "A", p2: "A" });
  const dualFalsyUi = [
    { id: "f1", type: "select", key: "num", label: "Num 1", options: [{ label: "One", value: 1 }, { label: "Zero", value: 0 }], value: { ref: "p1" } },
    { id: "f2", type: "select", key: "num", label: "Num 2", options: [{ label: "One", value: 1 }, { label: "Zero", value: 0 }], value: { ref: "p2" } },
  ];
  assert.deepEqual(reconcileCcuiChoiceState(dualFalsyUi, { p1: 0, p2: 1 }), { p1: 0, p2: 1, num: 0 });
  assert.deepEqual(reconcileCcuiChoiceState(dualFalsyUi, { p1: 9, p2: 0 }), { p1: 9, p2: 0, num: 0 });
  assert.deepEqual({ ...ccuiUiState(dualSelectUi, { p1: "A", p2: "B" }).state }, { p1: "A", p2: "B", choice: "A" });
  assert.deepEqual({ ...ccuiUiState(dualSelectUi, { p1: "Z", p2: "B" }).state }, { p1: "Z", p2: "B", choice: "B" });

  // 1. Distinct valid expression defaults (p1="A", p2="B"): server open, uiPreview + first mount (including uiTakeover), user switch -> "B" + save_state, Share, and remount
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Dual Select Distinct", ui: dualSelectUi, state: { p1: "A", p2: "B" } });
    assert.deepEqual(panel.state, { p1: "A", p2: "B", choice: "A" });
    assert.deepEqual(panels.read(panel.job, 0).state, { p1: "A", p2: "B", choice: "A" });

    // Start with uiPreview (tool-input omits resolved choice), then takeover with same ui signature
    const mounted = createPanelHarness(html);
    try {
      const init = mounted.sent.find(msg => msg.method === "ui/initialize");
      mounted.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
      await Promise.resolve();

      mounted.postFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { title: "Dual Select Distinct", ui: dualSelectUi, state: { p1: "A", p2: "B" } } },
      });
      await Promise.resolve();

      const root = mounted.elements.get("ui-root");
      assert.deepEqual({ ...mounted.api.getState() }, { p1: "A", p2: "B", choice: "A" });
      assert.equal(findId(root, "ccui-ui-sel1").value, "A");
      assert.equal(findId(root, "ccui-ui-sel2").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);

      // Even if a takeover payload omits choice while uiSignature already matches, uiTakeover still reconciles before first read
      mounted.postFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: { ...panel, state: { p1: "A", p2: "B" } } },
      });
      await Promise.resolve();
      assert.deepEqual({ ...mounted.api.getState() }, { p1: "A", p2: "B", choice: "A" });
      assert.equal(findId(root, "ccui-ui-sel1").value, "A");
      assert.equal(findId(root, "ccui-ui-sel2").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");

      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      assert.deepEqual({ ...mounted.api.getState() }, { p1: "A", p2: "B", choice: "A" });
      assert.equal(findId(root, "ccui-ui-sel1").value, "A");
      assert.equal(findId(root, "ccui-ui-sel2").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);
      assert.match(mounted.api.uiShareText(), /p1=A/);
      assert.match(mounted.api.uiShareText(), /p2=B/);

      // Explicit Share before user edit sends choice: "A" and preserves p1/p2
      const shareInitial = mounted.api.uiAction({ share: true });
      const ctxInitial = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
      assert.deepEqual({ ...ctxInitial.params.structuredContent.ccui.state }, { p1: "A", p2: "B", choice: "A" });
      mounted.postFromParent({ jsonrpc: "2.0", id: ctxInitial.id, result: {} });
      await shareInitial;

      // User switches second select to "B" -> both selects, linked metric, save_state, Share, and remount converge on "B" while p1/p2 stay untouched
      const sel2 = findId(root, "ccui-ui-sel2");
      sel2.value = "B";
      sel2.dispatch("change");
      assert.equal(findId(root, "ccui-ui-sel1").value, "B");
      assert.equal(findId(root, "ccui-ui-sel2").value, "B");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "B");

      mounted.advanceTimers(250);
      await settle();
      const saveReq = hostCall(mounted, "save_state");
      assert.ok(saveReq, "expected save_state after user switches select to B");
      assert.deepEqual({ ...saveReq.params.arguments.state }, { choice: "B" });
      hostReply(mounted, saveReq, panels.saveState(panel.job, saveReq.params.arguments.state));
      await settle();

      assert.deepEqual(panels.read(panel.job, 0).state, { p1: "A", p2: "B", choice: "B" });
      assert.match(mounted.api.uiShareText(), /choice=B/);
      assert.match(mounted.api.uiShareText(), /p1=A/);
      assert.match(mounted.api.uiShareText(), /p2=B/);

      const shareAfter = mounted.api.uiAction({ share: true });
      const ctxAfter = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
      assert.deepEqual({ ...ctxAfter.params.structuredContent.ccui.state }, { p1: "A", p2: "B", choice: "B" });
      mounted.postFromParent({ jsonrpc: "2.0", id: ctxAfter.id, result: {} });
      await shareAfter;

      const remounted = await mountDynamic(html, panel);
      try {
        const rRead = hostCall(remounted, "read_updates");
        hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
        await settle();
        const rRoot = remounted.elements.get("ui-root");
        assert.deepEqual({ ...remounted.api.getState() }, { p1: "A", p2: "B", choice: "B" });
        assert.equal(findId(rRoot, "ccui-ui-sel1").value, "B");
        assert.equal(findId(rRoot, "ccui-ui-sel2").value, "B");
        assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "B");
        assert.match(remounted.api.uiShareText(), /choice=B/);
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 2. Identical valid defaults (p1="A", p2="A") stay reactive until p2 changes to "B" via state update -> converges to "A"
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Dual Select Diverge State", ui: dualSelectUi, state: { p1: "A", p2: "A" } });
    assert.deepEqual(panel.state, { p1: "A", p2: "A" });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
      assert.equal(findId(root, "ccui-ui-sel1").value, "A");
      assert.equal(findId(root, "ccui-ui-sel2").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");

      // Diverge p2 -> "B" via state update
      publish(projection, panel.job, { state: { p2: "B" } });
      const inc = panels.read(panel.job, 0);
      assert.equal(inc.revision, 1);
      assert.deepEqual(inc.state, { p1: "A", p2: "B", choice: "A" });

      mounted.advanceTimers(300); await settle();
      const poll = hostCall(mounted, "read_updates");
      hostReply(mounted, poll, inc);
      await settle();

      assert.deepEqual({ ...mounted.api.getState() }, { p1: "A", p2: "B", choice: "A" });
      assert.equal(findId(root, "ccui-ui-sel1").value, "A");
      assert.equal(findId(root, "ccui-ui-sel2").value, "A");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "A");
      assert.match(mounted.api.uiShareText(), /choice=A/);
      assert.match(mounted.api.uiShareText(), /p2=B/);

      const remounted = await mountDynamic(html, panel);
      try {
        const rRead = hostCall(remounted, "read_updates");
        hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
        await settle();
        const rRoot = remounted.elements.get("ui-root");
        assert.deepEqual({ ...remounted.api.getState() }, { p1: "A", p2: "B", choice: "A" });
        assert.equal(findId(rRoot, "ccui-ui-sel1").value, "A");
        assert.equal(findId(rRoot, "ccui-ui-sel2").value, "A");
        assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "A");
      } finally { remounted.cleanup(); }
    } finally { mounted.cleanup(); }
  }

  // 3. Identical numeric defaults (p1=1, p2=1) diverging via legacy metric update (p2=2) -> converges to 1 across server, mounted, Share, and remount
  {
    const numericDualUi = [
      { id: "sel1", type: "select", key: "choice", label: "Choice 1", options: [{ label: "1", value: 1 }, { label: "2", value: 2 }], value: { ref: "p1" } },
      { id: "sel2", type: "select", key: "choice", label: "Choice 2", options: [{ label: "1", value: 1 }, { label: "2", value: 2 }], value: { ref: "p2" } },
      { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    ];
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Dual Select Diverge Legacy", ui: numericDualUi, state: { p1: 1, p2: 1 } });
    assert.deepEqual(panel.state, { p1: 1, p2: 1 });
    const projection = panels.projection();

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();
      assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);

      publish(projection, panel.job, { key: "p2", label: "P2", value: 2 });
      const inc = panels.read(panel.job, 0);
      assert.equal(inc.revision, 1);
      assert.deepEqual(inc.state, { p1: 1, p2: 2, choice: 1 });

      mounted.advanceTimers(300); await settle();
      const poll = hostCall(mounted, "read_updates");
      hostReply(mounted, poll, inc);
      await settle();

      assert.deepEqual({ ...mounted.api.getState() }, { p1: 1, p2: 2, choice: 1 });
      assert.equal(findId(root, "ccui-ui-sel1").value, "1");
      assert.equal(findId(root, "ccui-ui-sel2").value, "1");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "1");
      assert.match(mounted.api.uiShareText(), /choice=1/);
      assert.match(mounted.api.uiShareText(), /p2=2/);
    } finally { mounted.cleanup(); }
  }

  // 4. Control 1 invalid ("Z") and Control 2 valid ("B") -> resolves to "B" on server, first mount, Share, and remount
  {
    const panels = createCcuiPanels();
    const panel = panels.open({ title: "Dual Select Second Valid", ui: dualSelectUi, state: { p1: "Z", p2: "B" } });
    assert.deepEqual(panel.state, { p1: "Z", p2: "B", choice: "B" });

    const mounted = await mountDynamic(html, panel);
    try {
      const root = mounted.elements.get("ui-root");
      const first = hostCall(mounted, "read_updates");
      hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
      await settle();

      assert.deepEqual({ ...mounted.api.getState() }, { p1: "Z", p2: "B", choice: "B" });
      assert.equal(findId(root, "ccui-ui-sel1").value, "B");
      assert.equal(findId(root, "ccui-ui-sel2").value, "B");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "B");
      assert.match(mounted.api.uiShareText(), /choice=B/);
      assert.match(mounted.api.uiShareText(), /p1=Z/);
      assert.match(mounted.api.uiShareText(), /p2=B/);
    } finally { mounted.cleanup(); }
  }
});

test("CCUI legacy metric mirroring reconciles expression-backed choice defaults across server snapshot, mounted/remounted controls, Share, and subsequent edits", async () => {
  const html = await panelHtml();
  const panels = createCcuiPanels();
  const ui = [
    {
      id: "sel",
      type: "select",
      key: "choice",
      label: "Choice",
      options: [{ label: "1", value: 1 }, { label: "2", value: 2 }],
      value: { ref: "preset" },
    },
    { id: "mChoice", type: "metric", label: "Selected", value: { ref: "choice" } },
    { id: "shareBtn", type: "button", label: "Share", action: { share: true } },
  ];
  const panel = panels.open({ title: "Legacy Metric Expr Choice", ui, state: { preset: 2 } });
  assert.deepEqual(panel.state, { preset: 2 });
  const projection = panels.projection();

  const mounted = await mountDynamic(html, panel);
  try {
    const root = mounted.elements.get("ui-root");
    const first = hostCall(mounted, "read_updates");
    hostReply(mounted, first, panels.read(panel.job, first.params.arguments.since));
    await settle();

    // Initially reactive at 2 without inventing choice
    assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
    assert.equal(mounted.api.getState().preset, 2);
    assert.equal(findId(root, "ccui-ui-sel").value, "2");
    assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "2");

    // First send a valid legacy metric update keeping preset=1 -> choice stays absent & reactive at 1
    publish(projection, panel.job, { key: "preset", label: "Preset", value: 1 });
    const prevRev = panels.read(panel.job, 0).revision;
    assert.equal(prevRev, 1);
    assert.deepEqual(panels.read(panel.job, 0).state, { preset: 1 });

    mounted.advanceTimers(300); await settle();
    const pollValid = hostCall(mounted, "read_updates");
    hostReply(mounted, pollValid, panels.read(panel.job, pollValid.params.arguments.since));
    await settle();
    assert.equal(Object.hasOwn(mounted.api.getState(), "choice"), false);
    assert.equal(findId(root, "ccui-ui-sel").value, "1");

    // Now send legacy metric update changing preset to 3 (outside [1, 2])
    publish(projection, panel.job, { key: "preset", label: "Preset", value: 3 });
    const fullSnapshot = panels.read(panel.job, 0);
    const incSnapshot = panels.read(panel.job, prevRev);
    assert.equal(fullSnapshot.revision, prevRev + 1);
    assert.equal(incSnapshot.revision, prevRev + 1);
    assert.deepEqual(fullSnapshot.state, { preset: 3, choice: 1 });
    assert.deepEqual(incSnapshot.state, { preset: 3, choice: 1 });

    mounted.advanceTimers(300); await settle();
    const pollInvalid = hostCall(mounted, "read_updates");
    hostReply(mounted, pollInvalid, incSnapshot);
    await settle();

    assert.equal(mounted.api.getRevision(), prevRev + 1);
    assert.deepEqual({ ...mounted.api.getState() }, { preset: 3, choice: 1 });
    assert.equal(findId(root, "ccui-ui-sel").value, "1");
    assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "1");
    assert.match(mounted.api.uiShareText(), /choice=1/);
    assert.match(mounted.api.uiShareText(), /preset=3/);

    // Explicit Share button emits both choice: 1 and preset: 3
    const sharing = mounted.api.uiAction({ share: true });
    const ctxMsg = mounted.sent.filter(m => m.method === "ui/update-model-context").at(-1);
    assert.deepEqual({ ...ctxMsg.params.structuredContent.ccui.state }, { preset: 3, choice: 1 });
    mounted.postFromParent({ jsonrpc: "2.0", id: ctxMsg.id, result: {} });
    await sharing;

    // Remounted client agrees identically on choice=1 and preset=3
    const remounted = await mountDynamic(html, panel);
    try {
      const rRead = hostCall(remounted, "read_updates");
      hostReply(remounted, rRead, panels.read(panel.job, rRead.params.arguments.since));
      await settle();
      const rRoot = remounted.elements.get("ui-root");
      assert.deepEqual({ ...remounted.api.getState() }, { preset: 3, choice: 1 });
      assert.equal(findId(rRoot, "ccui-ui-sel").value, "1");
      assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "1");
      assert.match(remounted.api.uiShareText(), /choice=1/);
      assert.match(remounted.api.uiShareText(), /preset=3/);
    } finally { remounted.cleanup(); }

    // User can still change the select to 2, save, and remount while keeping preset=3
    const selectEl = findId(root, "ccui-ui-sel");
    selectEl.value = "2";
    selectEl.dispatch("change");
    assert.equal(mounted.api.getState().choice, 2);
    assert.equal(mounted.api.getState().preset, 3);
    assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "2");

    mounted.advanceTimers(250); await settle();
    const saveReq = hostCall(mounted, "save_state");
    assert.ok(saveReq, "expected save_state after selecting 2");
    assert.deepEqual({ ...saveReq.params.arguments.state }, { choice: 2 });
    hostReply(mounted, saveReq, panels.saveState(panel.job, saveReq.params.arguments.state));
    await settle();

    assert.deepEqual(panels.read(panel.job, 0).state, { preset: 3, choice: 2 });
    assert.match(mounted.api.uiShareText(), /choice=2/);
    assert.match(mounted.api.uiShareText(), /preset=3/);

    const remountedAfterSave = await mountDynamic(html, panel);
    try {
      const rRead = hostCall(remountedAfterSave, "read_updates");
      hostReply(remountedAfterSave, rRead, panels.read(panel.job, rRead.params.arguments.since));
      await settle();
      const rRoot = remountedAfterSave.elements.get("ui-root");
      assert.deepEqual({ ...remountedAfterSave.api.getState() }, { preset: 3, choice: 2 });
      assert.equal(findId(rRoot, "ccui-ui-sel").value, "2");
      assert.equal(findAll(rRoot, n => n.className === "ui-metric-value")[0].textContent, "2");
      assert.match(remountedAfterSave.api.uiShareText(), /choice=2/);
      assert.match(remountedAfterSave.api.uiShareText(), /preset=3/);
    } finally { remountedAfterSave.cleanup(); }
  } finally { mounted.cleanup(); }

  // Standalone client-side apply(patch) replay (without a state snapshot) also reconciles absent expression choice
  {
    const standalonePanel = panels.open({ title: "Standalone Legacy Patch Replay", ui, state: { preset: 2 } });
    const replay = await mountDynamic(html, standalonePanel);
    try {
      const root = replay.elements.get("ui-root");
      assert.equal(Object.hasOwn(replay.api.getState(), "choice"), false);
      assert.equal(findId(root, "ccui-ui-sel").value, "2");

      assert.equal(replay.api.apply({ revision: 1, key: "preset", label: "Preset", value: 3 }), true);
      assert.deepEqual({ ...replay.api.getState() }, { preset: 3, choice: 1 });
      assert.equal(findId(root, "ccui-ui-sel").value, "1");
      assert.equal(findAll(root, n => n.className === "ui-metric-value")[0].textContent, "1");
      assert.match(replay.api.uiShareText(), /choice=1/);
      assert.match(replay.api.uiShareText(), /preset=3/);
    } finally { replay.cleanup(); }
  }
});
