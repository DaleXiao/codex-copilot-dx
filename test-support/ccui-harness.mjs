import assert from "node:assert/strict";
import fs from "node:fs";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { invokeAdapterRequest } from "./adapter.mjs";

const PANEL_TEST_API_SNIPPET = `
globalThis.__ccuiTest = {
  apply,
  createRangeGrid,
  decimalPlaces,
  formatNumber,
  formatControlValue,
  normalizeControlValue,
  multiplyDecimal,
  uiCollectChoiceControls,
  uiInteractiveKeys,
  uiSaveState,
  uiFlushSave,
  uiSetState,
  uiAction,
  uiShareText,
  uiPreviewValid,
  uiApplyPanel,
  uiMergeState,
  uiNormalizeStateValue,
  uiTryNormalizeStateValue,
  uiParseNumericValue,
  renderDynamic,
  scheduleRenderDynamic,
  getRenderSeq() { return uiRenderSeq; },
  isRenderPending() { return uiRenderPending; },
  getRevision() { return revision; },
  getState() { return Object.fromEntries(uiState); },
  getDirty() { return [...dirtyUiState]; },
  getAllowed() { return [...(uiAllowedKeys || [])]; },
  getRetained() { return [...uiRetainedDraftKeys]; },
  getSavedKeyRevisions() { return Object.fromEntries(savedKeyRevision); },
  getPanel() { return panel; },
  setStepDecimals(v) { stepDecimals = v; },
};`;

const compiledPanelScripts = new Map();
let cachedPanelHtmlPromise = null;
let cachedSandboxScript = null;

function getCompiledPanelScript(html) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");
  const raw = scriptMatch[1];
  let script = compiledPanelScripts.get(raw);
  if (!script) {
    script = new vm.Script(`${raw}\n${PANEL_TEST_API_SNIPPET}`, { filename: "ccui-panel-inline.js" });
    compiledPanelScripts.set(raw, script);
  }
  return script;
}

function getCompiledSandboxScript() {
  if (!cachedSandboxScript) {
    const runtimeSrc = fs.readFileSync(new URL("../src/ccui/sandbox-runtime.js", import.meta.url), "utf8");
    cachedSandboxScript = new vm.Script(runtimeSrc, { filename: "ccui-sandbox-runtime.js" });
  }
  return cachedSandboxScript;
}

export const findAll = (root, predicate) => !root
  ? []
  : [...(predicate(root) ? [root] : []), ...(root.children || []).flatMap(child => findAll(child, predicate))];

export const findId = (root, id) => findAll(root, node => node.id === id)[0];

export const plain = value => JSON.parse(JSON.stringify(value));

export const settle = () => new Promise(resolve => setImmediate(resolve));

export function fence(job, raw) {
  return `\`\`\`ccui ${job}\n${JSON.stringify(raw)}\n\`\`\`\n`;
}

export function publish(projection, job, raw) {
  return projection.event("response.output_text.delta", { delta: fence(job, raw) });
}

export function publishJsx(projection, job, jsx) {
  return projection.event("response.output_text.delta", { delta: `\`\`\`ccui-jsx ${job}\n${jsx}\n\`\`\`\n` });
}

export function invokeCcuiMcp(handler, method, params, headers = {}) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, {
    method: "POST",
    url: CCUI_MCP_PATH,
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:2026", "content-type": "application/json", ...headers },
  });
  return invokeAdapterRequest({}, req, handler);
}

export async function mcp(handler, method, params, headers = {}) {
  const response = await invokeCcuiMcp(handler, method, params, headers);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

export function loadPanelHtml() {
  if (!cachedPanelHtmlPromise) {
    cachedPanelHtmlPromise = (async () => {
      const handler = createAdapterHandler({
        dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
      });
      try {
        return (await mcp(handler, "resources/read", { uri: "ui://ccui/panel.html" })).contents[0].text;
      } finally {
        handler.cleanup?.();
      }
    })();
    cachedPanelHtmlPromise.catch(() => {
      cachedPanelHtmlPromise = null;
    });
  }
  return cachedPanelHtmlPromise;
}

export function createPanelHarness(html, {
  locale = "en-US",
  autoInit = false,
  viewportWidth = 320,
  viewportHeight = 120,
  detailsToggleMode = "none",
  fakeClock = false,
  initialNow,
  withRaf = false,
  trackStringify = false,
  longPoll = false,
} = {}) {
  const script = getCompiledPanelScript(html);
  const useFakeClock = Boolean(fakeClock) || initialNow !== undefined;
  let now = initialNow ?? 1_700_000_000_000;
  let width = viewportWidth;
  let height = viewportHeight;
  let activeElement = null;
  let disposed = false;
  let setTimeoutCount = 0;
  let rafSeq = 0;
  const rafQueue = new Map();
  let rafScheduledCount = 0;
  let rafCanceledCount = 0;
  const resizeObservers = [];
  let stringifyCalls = 0;
  const originalStringify = JSON.stringify;
  const intervals = [];
  const asyncTasks = [];
  let nextIntervalId = 1;

  const makeElement = (tag, id = "") => {
    const attributes = new Map();
    const classes = new Set();
    let openState = false;
    let internalValue = "";
    const isTextLike = tag === "input" || tag === "textarea";
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className: "",
      dataset: {},
      hidden: false,
      disabled: false,
      checked: false,
      textContent: "",
      min: "",
      max: "",
      step: "",
      children: [],
      parentNode: null,
      selectionStart: 0,
      selectionEnd: 0,
      valueWrites: 0,
      replaceChildrenCount: 0,
      listeners: new Map(),
      style: { setProperty(name, value) { this[name] = value; } },
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
      },
      append(...nodes) {
        for (const node of nodes) {
          node.parentNode = this;
          this.children.push(node);
        }
      },
      insertBefore(node, reference) {
        if (node.parentNode) {
          node.parentNode.children = node.parentNode.children.filter(item => item !== node);
        }
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index < 0) this.children.push(node);
        else this.children.splice(index, 0, node);
        node.parentNode = this;
      },
      replaceChildren(...nodes) {
        this.replaceChildrenCount++;
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter(item => item !== this);
        }
        this.parentNode = null;
      },
      contains(node) {
        return node === this || this.children.some(child => child.contains?.(node));
      },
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
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      dispatch(type, event = { isTrusted: true }) {
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      },
      getBoundingClientRect() { return { width, height }; },
    };
    if (isTextLike) {
      // Model browser DOM behavior: assigning `.value` resets caret to the end.
      Object.defineProperty(el, "value", {
        get() { return internalValue; },
        set(value) {
          internalValue = String(value);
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
    if (tag === "details") {
      Object.defineProperty(el, "open", {
        get() { return openState; },
        set(value) {
          const next = Boolean(value);
          const changed = next !== openState;
          openState = next;
          if (changed) {
            if (detailsToggleMode === "sync") {
              el.dispatch("toggle", { isTrusted: true });
            } else if (detailsToggleMode === "async") {
              asyncTasks.push(() => el.dispatch("toggle", { isTrusted: true }));
            }
          }
        },
      });
    } else {
      el.open = false;
    }
    if (tag === "input") {
      Object.defineProperty(el, "valueAsNumber", {
        get() { return el.value === "" ? NaN : Number(el.value); },
      });
    }
    return el;
  };

  const elements = new Map([
    ["title", makeElement("h2", "title")],
    ["live-badge", makeElement("span", "live-badge")],
    ["range-editor", Object.assign(makeElement("div", "range-editor"), { hidden: true })],
    ["range-label", makeElement("label", "range-label")],
    ["range-value", makeElement("output", "range-value")],
    ["range-input", Object.assign(makeElement("input", "range-input"), { disabled: true })],
    ["range-min", makeElement("span", "range-min")],
    ["range-max", makeElement("span", "range-max")],
    ["calculation", Object.assign(makeElement("div", "calculation"), { hidden: true })],
    ["calc-label", makeElement("span", "calc-label")],
    ["calc-value", makeElement("strong", "calc-value")],
    ["rows", makeElement("dl", "rows")],
    ["status", makeElement("small", "status")],
    ["ui-root", Object.assign(makeElement("div", "ui-root"), { hidden: true })],
    ["ui-notice", Object.assign(makeElement("small", "ui-notice"), { hidden: true })],
    ["ui-share-confirm", Object.assign(makeElement("div", "ui-share-confirm"), { hidden: true })],
    ["ui-share-label", makeElement("label", "ui-share-label")],
    ["ui-share-text", makeElement("textarea", "ui-share-text")],
    ["ui-share-send", makeElement("button", "ui-share-send")],
    ["ui-share-cancel", makeElement("button", "ui-share-cancel")],
  ]);
  const main = makeElement("main");
  const windowListeners = new Map();
  const sent = [];
  const timers = new Set();
  const scheduled = new Map();
  const parent = { postMessage(msg) { sent.push(msg); } };

  const sandboxGlobals = {
    Intl: {
      ...Intl,
      NumberFormat: function NumberFormat(locales, options) {
        return new Intl.NumberFormat(locales ?? locale, options);
      },
    },
    navigator: { language: locale, clipboard: { writeText: async () => {} } },
    document: {
      documentElement: {
        lang: "en",
        get scrollWidth() { return width; },
        style: { setProperty() {} },
      },
      get activeElement() { return activeElement; },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => (selector === "main" ? main : null),
      createElement: tag => makeElement(tag),
      createElementNS: (_namespace, tag) => makeElement(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    },
    parent,
    ResizeObserver: class {
      constructor(cb) {
        this.cb = cb;
        this.disconnected = false;
        this.observed = [];
        resizeObservers.push(this);
      }
      observe(target) { this.observed.push(target); }
      disconnect() { this.disconnected = true; }
      trigger() { if (!this.disconnected) this.cb([]); }
    },
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    setTimeout(fn, ms) {
      if (disposed) return 0;
      setTimeoutCount++;
      const id = globalThis.setTimeout(() => {
        timers.delete(id);
        scheduled.delete(id);
        if (!disposed) fn();
      }, ms);
      id.unref?.();
      timers.add(id);
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      scheduled.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval(fn, ms) {
      const entry = { id: nextIntervalId++, fn, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval(id) {
      const entry = intervals.find(item => item.id === id);
      if (entry) entry.cleared = true;
    },
  };

  if (trackStringify) {
    sandboxGlobals.JSON = {
      parse: JSON.parse,
      stringify(...args) {
        stringifyCalls++;
        return originalStringify(...args);
      },
    };
  }

  if (withRaf) {
    sandboxGlobals.requestAnimationFrame = fn => {
      rafScheduledCount++;
      const id = ++rafSeq;
      rafQueue.set(id, fn);
      return id;
    };
    sandboxGlobals.cancelAnimationFrame = id => {
      if (rafQueue.delete(id)) rafCanceledCount++;
    };
  }

  if (useFakeClock) {
    const FakeDate = Object.assign(
      function FakeDate(...args) { return args.length ? new Date(...args) : new Date(now); },
      { now: () => now, parse: Date.parse, UTC: Date.UTC },
    );
    FakeDate.prototype = Date.prototype;
    sandboxGlobals.Date = FakeDate;
  }

  const context = vm.createContext(sandboxGlobals);
  if (longPoll) context.window = context;
  script.runInContext(context);

  const postFromParent = data => {
    for (const fn of windowListeners.get("message") ?? []) fn({ source: parent, data });
  };

  if (autoInit) {
    const init = sent.find(msg => msg.method === "ui/initialize");
    if (init) postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  }

  return {
    elements,
    sent,
    api: context.__ccuiTest,
    context,
    intervals,
    asyncTasks,
    resizeObservers,
    rafQueue,
    makeElement,
    setViewport(w, h) { width = w; height = h; },
    getStringifyCalls() { return stringifyCalls; },
    resetStringifyCalls() { stringifyCalls = 0; },
    getSetTimeoutCount() { return setTimeoutCount; },
    resetSetTimeoutCount() { setTimeoutCount = 0; },
    getRafStats() { return { scheduled: rafScheduledCount, canceled: rafCanceledCount, pending: rafQueue.size }; },
    flushRaf() {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, fn] of batch) fn(performance.now());
      return batch.length;
    },
    flushAsync() { while (asyncTasks.length) asyncTasks.shift()(); },
    advanceClock(ms) { now += ms; },
    scheduledMs() { return [...scheduled.values()].map(item => item.ms); },
    postFromParent,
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
    cleanup() {
      disposed = true;
      for (const id of timers) globalThis.clearTimeout(id);
      timers.clear();
      scheduled.clear();
      rafQueue.clear();
    },
  };
}

export function createV2PanelHarness(html, options = {}) {
  return createPanelHarness(html, {
    autoInit: true,
    viewportWidth: 600,
    viewportHeight: 320,
    ...options,
  });
}

export async function mountDynamic(html, data, options = {}) {
  const harness = createPanelHarness(html, options);
  const init = harness.sent.find(msg => msg.method === "ui/initialize");
  harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  await Promise.resolve();
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data } });
  await Promise.resolve();
  return harness;
}

export const hostReply = (harness, request, data) =>
  harness.postFromParent({ jsonrpc: "2.0", id: request.id, result: { structuredContent: data } });

export const hostError = (harness, request, message = "denied") =>
  harness.postFromParent({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } });

export const hostCalls = (harness, name) =>
  harness.sent.filter(msg => msg.method === "tools/call" && msg.params?.name === name);

export const hostCall = (harness, name) => hostCalls(harness, name).at(-1);

export function createStandaloneSandbox(hooks = {}) {
  const script = getCompiledSandboxScript();
  const intervals = [];
  let nextIntervalId = 1;
  const ctx = vm.createContext({
    Intl,
    setInterval(fn, ms) {
      const entry = { id: nextIntervalId++, fn, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval(id) {
      const entry = intervals.find(item => item.id === id);
      if (entry) entry.cleared = true;
    },
  });
  script.runInContext(ctx);
  const actions = [];
  const state = new Map(Object.entries(hooks.initialState || {}));
  let rerenders = 0;
  const instance = ctx.__ccuiSandbox.createInstance({
    readValue: hooks.readValue || (key => state.get(key)),
    writeValue: hooks.writeValue || ((key, value) => state.set(key, value)),
    onAction: hooks.onAction || (action => actions.push(action)),
    onRerender: hooks.onRerender || (() => { rerenders++; }),
  });
  return { instance, ctx, actions, state, intervals, getRerenders: () => rerenders };
}
