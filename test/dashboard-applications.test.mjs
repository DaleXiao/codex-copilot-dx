import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const applicationsScript = readFileSync(new URL("../src/dashboard/applications.js", import.meta.url), "utf8");

function makeNode(id, { dataset = {} } = {}) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const node = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: "",
    dataset,
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) { return classes.has(name); },
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    focus() {},
    contains() { return false; },
    closest() { return null; },
    click() {
      if (this.disabled) return;
      for (const fn of listeners.get("click") || []) fn({ target: this, preventDefault() {} });
    },
  };
  return node;
}

function mountApplications({ hash = "#codex", changeImpl, fetchImpl } = {}) {
  const ids = [
    "application-launch",
    "application-launch-options",
    "antigravity-launch-menu",
    "antigravity-open-google",
    "antigravity-open-gateway",
    "antigravity-open-gateway_chat",
    "application-state",
    "application-reopen-confirm",
    "application-reopen-apply",
    "application-reopen-cancel",
    "application-open",
    "application-open-label",
    "codex-auto-launch",
    "codex-auto-launch-note",
  ];
  const nodes = new Map(ids.map(id => [id, makeNode(id)]));
  const intro = makeNode("intro");
  nodes.get("application-launch").closest = () => intro;
  const localized = new Map();
  const timers = [];
  const dispatched = [];
  const location = { hash };
  const document = {
    visibilityState: "visible",
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const windowObj = {
    addEventListener() {},
    dispatchEvent(event) { dispatched.push(event); },
  };
  class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = {
    globalThis: null,
    window: windowObj,
    document,
    location,
    CustomEvent,
    AbortSignal: { timeout: () => undefined },
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({ applications: {} }) })),
  };
  context.globalThis = context;
  runInNewContext(applicationsScript, context);
  const api = context.ccdxApplications.create({
    element: id => nodes.get(id),
    change: changeImpl || (async () => null),
    localize: (node, key) => {
      localized.set(node.id, key);
      node.textContent = key;
    },
    isBusy: () => false,
    isMutating: () => false,
  });
  return { api, nodes, localized, timers, location, dispatched };
}

test("dashboard applications panel enables macOS Codex Open app when inventory is unknown or not_installed with can_open", async () => {
  for (const status of ["unknown", "not_installed"]) {
    const calls = [];
    const { api, nodes, localized } = mountApplications({
      hash: "#codex",
      changeImpl: async payload => {
        calls.push(payload);
        return {
          applications: { codex: { status: "starting", inspection: 2 } },
          last_operation: { feature: "application", result: { status: "opened", app: { status: "starting" } } },
        };
      },
    });
    api.sync({ applications: { codex: { status, can_open: true, inspection: 1 } } });
    assert.equal(localized.get("application-open-label"), "application_open");
    assert.equal(nodes.get("application-open").disabled, false);
    assert.equal(localized.get("application-state"), "application_unknown");

    nodes.get("application-open").click();
    await new Promise(setImmediate);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ action: "application", id: "codex", operation: "open" }]);
  }

  // Without can_open, not_installed stays disabled and unknown only offers status check.
  const { api, nodes, localized } = mountApplications({ hash: "#claude" });
  api.sync({ applications: { claude_app: { status: "not_installed", inspection: 1 } } });
  assert.equal(nodes.get("application-open").disabled, true);
  assert.equal(localized.get("application-open-label"), "application_check");
  assert.equal(localized.get("application-state"), "application_not_installed");
});

test("dashboard applications panel surfaces Codex prediction_pending and image_pending notes across follow-up polls", async () => {
  const cases = [
    { result: { status: "opened", prediction_pending: true }, expected: "codex_action_prediction_pending" },
    { result: { status: "opened", image_pending: true }, expected: "codex_action_image_pending" },
    { result: { status: "opened", prediction_pending: true, image_pending: true }, expected: "codex_action_both_pending" },
  ];
  for (const { result, expected } of cases) {
    let pollCount = 0;
    const { api, nodes, localized, timers } = mountApplications({
      hash: "#codex",
      changeImpl: async () => ({
        applications: { codex: { status: "starting", inspection: 2 } },
        last_operation: { feature: "application", result: { ...result, app: { status: "starting" } } },
      }),
      fetchImpl: async () => {
        pollCount++;
        return {
          ok: true,
          json: async () => ({ applications: { codex: { status: "running", connection: "pending", inspection: 2 + pollCount } } }),
        };
      },
    });
    api.sync({ applications: { codex: { status: "stopped", inspection: 1 } } });
    nodes.get("application-open").click();
    await new Promise(setImmediate);
    assert.equal(localized.get("application-state"), expected);
    assert.deepEqual(timers.map(timer => timer.delay), [1000, 10500]);

    // Scheduled follow-up polls must keep the Codex pending note visible (even if a poll fails).
    for (const timer of timers) {
      timer.fn();
      await new Promise(setImmediate);
      assert.equal(localized.get("application-state"), expected);
    }
    assert.equal(pollCount, 2);
  }

  // When a follow-up poll fails while a Codex pending note is displayed, keep the pending note intact.
  const { api, nodes, localized, timers } = mountApplications({
    hash: "#codex",
    changeImpl: async () => ({
      applications: { codex: { status: "starting", inspection: 2 } },
      last_operation: { feature: "application", result: { status: "opened", prediction_pending: true, app: { status: "starting" } } },
    }),
    fetchImpl: async () => { throw new Error("network hiccup"); },
  });
  api.sync({ applications: { codex: { status: "stopped", inspection: 1 } } });
  nodes.get("application-open").click();
  await new Promise(setImmediate);
  assert.equal(localized.get("application-state"), "codex_action_prediction_pending");
  timers[0].fn();
  await new Promise(setImmediate);
  assert.equal(localized.get("application-state"), "codex_action_prediction_pending");
});
