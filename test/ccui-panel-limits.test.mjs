import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import vm from "node:vm";
import { createAdapterHandler } from "../src/adapter.mjs";
import { CCUI_MCP_PATH } from "../src/ccui/mcp.mjs";
import { CCUI_MAX_KEYS, CCUI_MAX_TOTAL_UPDATES, createCcuiPanels } from "../src/ccui/panels.mjs";
import { invokeAdapterRequest } from "../test-support/adapter.mjs";

function invokeMcp(handler, method, params) {
  const req = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })]);
  Object.assign(req, {
    method: "POST",
    url: CCUI_MCP_PATH,
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:2026", "content-type": "application/json" },
  });
  return invokeAdapterRequest({}, req, handler);
}

async function callMcp(handler, method, params) {
  const response = await invokeMcp(handler, method, params);
  assert.equal(response.status, 200);
  return JSON.parse(response.text).result;
}

test("CCUI open_panel clamps unreachable range.max to effectiveMax in structuredContent, panel state, and panel.html", async () => {
  const panels = createCcuiPanels();
  const detailed = panels.openDetailed({
    title: "Count",
    range: { label: "Count", min: 0, max: 10, step: 3, value: 4 },
  });
  assert.deepEqual(detailed.data.range, { label: "Count", min: 0, max: 9, step: 3, value: 3 });
  assert.deepEqual(detailed.adjustments, { snappedValueFrom: 4, adjustedMaxFrom: 10, effectiveMax: 9 });
  assert.deepEqual(
    panels.open({ title: "Count direct", range: { label: "Count", min: 0, max: 10, step: 3, value: 4 } }).range,
    { label: "Count", min: 0, max: 9, step: 3, value: 3 },
  );

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const res = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Count",
        range: { label: "Count", min: 0, max: 10, step: 3, value: 4 },
      },
    });
    assert.deepEqual(res.structuredContent.range, {
      label: "Count",
      min: 0,
      max: 9,
      step: 3,
      value: 3,
    });
    assert.match(res.content[0].text, /aligned from 4 to 3/i);
    assert.match(res.content[0].text, /Range max was adjusted from 10 to 9/i);
    assert.match(res.content[0].text, /Maximum selectable slider value is 9/i);

    const { contents } = await callMcp(handler, "resources/read", { uri: "ui://ccui/panel.html" });
    assert.match(contents[0].text, /slider\.max = String\(max\);/);
    assert.match(contents[0].text, /rangeMax\.textContent = formatControlValue\(max\);/);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI clamps decimal unreachable range.max using exact base-10 arithmetic and leaves reachable max unadjusted", async () => {
  const panels = createCcuiPanels();
  const decimalDetailed = panels.openDetailed({
    title: "Decimal max",
    range: { label: "Rate", min: 0.1, max: 1.05, step: 0.1, value: 0.3 },
  });
  assert.deepEqual(decimalDetailed.data.range, { label: "Rate", min: 0.1, max: 1, step: 0.1, value: 0.3 });
  assert.deepEqual(decimalDetailed.adjustments, { adjustedMaxFrom: 1.05, effectiveMax: 1 });

  const reachableDetailed = panels.openDetailed({
    title: "Reachable max",
    range: { label: "Count", min: 0, max: 9, step: 3, value: 6 },
  });
  assert.deepEqual(reachableDetailed.data.range, { label: "Count", min: 0, max: 9, step: 3, value: 6 });
  assert.equal(reachableDetailed.adjustments, null);

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const decimal = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Decimal max",
        range: { label: "Rate", min: 0.1, max: 1.05, step: 0.1, value: 0.3 },
      },
    });
    assert.deepEqual(decimal.structuredContent.range, {
      label: "Rate",
      min: 0.1,
      max: 1,
      step: 0.1,
      value: 0.3,
    });
    assert.match(decimal.content[0].text, /adjusted from 1\.05 to 1\b/i);
    assert.match(decimal.content[0].text, /Maximum selectable slider value is 1\b/i);
    assert.doesNotMatch(decimal.content[0].text, /aligned from/i);

    const reachable = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: {
        title: "Reachable max",
        range: { label: "Count", min: 0, max: 9, step: 3, value: 6 },
      },
    });
    assert.deepEqual(reachable.structuredContent.range, {
      label: "Count",
      min: 0,
      max: 9,
      step: 3,
      value: 6,
    });
    assert.doesNotMatch(reachable.content[0].text, /adjusted from|Maximum selectable|aligned from/i);
  } finally {
    handler.cleanup?.();
  }
});

test("CCUI open_panel discloses the 2048 total updates cap alongside the 64 unique keys limit", async () => {
  assert.equal(CCUI_MAX_KEYS, 64);
  assert.equal(CCUI_MAX_TOTAL_UPDATES, 2048);

  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  try {
    const res = await callMcp(handler, "tools/call", {
      name: "open_panel",
      arguments: { title: "Limits" },
    });
    assert.match(
      res.content[0].text,
      new RegExp(`${CCUI_MAX_KEYS} unique keys and ${CCUI_MAX_TOTAL_UPDATES} total updates per panel`),
    );
  } finally {
    handler.cleanup?.();
  }

  const panels = createCcuiPanels();
  const { job } = panels.open({ title: "Cap check" });
  const projection = panels.projection();
  const lines = Array.from({ length: CCUI_MAX_TOTAL_UPDATES + 1 }, (_, index) =>
    JSON.stringify({ key: "progress", label: "Progress", value: index + 1 }),
  ).join("\n");
  projection.event("response.output_text.delta", { delta: "```ccui " + job + "\n" + lines + "\n```\n" });
  projection.finish("complete");
  assert.deepEqual(panels.read(job, 0), {
    status: "complete",
    truncated: true,
    dropped: 1,
    patches: [{ revision: CCUI_MAX_TOTAL_UPDATES, key: "progress", label: "Progress", value: CCUI_MAX_TOTAL_UPDATES }],
  });
});

function createPanelHarness(html, { locale = "en-US" } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "panel.html should include an inline script");

  const makeElement = (tag, id = "") => {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className: "",
      dataset: {},
      hidden: false,
      disabled: false,
      textContent: "",
      value: "",
      min: "",
      max: "",
      step: "",
      children: [],
      listeners: new Map(),
      append(...nodes) {
        this.children.push(...nodes);
      },
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      dispatch(type, event = {}) {
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      },
      getBoundingClientRect() {
        return { width: 320, height: 120 };
      },
    };
    if (tag === "input") {
      Object.defineProperty(el, "valueAsNumber", {
        get() {
          return Number(el.value);
        },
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
  ]);
  const main = makeElement("main");
  const windowListeners = new Map();
  const sent = [];
  const timers = new Set();
  const parent = {
    postMessage(msg) {
      sent.push(msg);
    },
  };
  const context = vm.createContext({
    Intl: {
      ...Intl,
      NumberFormat: function NumberFormat(locales, options) {
        return new Intl.NumberFormat(locales ?? locale, options);
      },
    },
    navigator: { language: locale },
    document: {
      documentElement: { lang: "en", scrollWidth: 320 },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => (selector === "main" ? main : null),
      createElement: tag => makeElement(tag),
    },
    parent,
    ResizeObserver: class {
      observe() {}
    },
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
  });

  vm.runInContext(
    `${scriptMatch[1]}\nglobalThis.__ccuiTest = { apply, createRangeGrid, decimalPlaces, formatNumber, formatControlValue, normalizeControlValue, multiplyDecimal, setStepDecimals(v) { stepDecimals = v; } };`,
    context,
  );

  return {
    elements,
    sent,
    api: context.__ccuiTest,
    postFromParent(data) {
      for (const fn of windowListeners.get("message") ?? []) {
        fn({ source: parent, data });
      }
    },
    cleanup() {
      for (const id of timers) globalThis.clearTimeout(id);
      timers.clear();
    },
  };
}

test("CCUI panel.html enforces [hidden] collapse and formats tiny non-zero numbers without rounding to 0", async () => {
  const handler = createAdapterHandler({
    dashboardOptions: { serviceControl: { codexCcuiEnabled: () => true } },
  });
  let html;
  try {
    const { contents } = await callMcp(handler, "resources/read", { uri: "ui://ccui/panel.html" });
    html = contents[0].text;
  } finally {
    handler.cleanup?.();
  }

  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  const harness = createPanelHarness(html, { locale: "en-US" });
  try {
    const { decimalPlaces, formatNumber, formatControlValue, setStepDecimals } = harness.api;

    // decimalPlaces must not clamp small steps at 8 decimal places.
    assert.equal(decimalPlaces(0), 0);
    assert.equal(decimalPlaces(1), 0);
    assert.equal(decimalPlaces(0.1), 1);
    assert.equal(decimalPlaces(0.000125), 6);
    assert.equal(decimalPlaces(1e-6), 6);
    assert.equal(decimalPlaces(1e-7), 7);
    assert.equal(decimalPlaces(1e-8), 8);
    assert.equal(decimalPlaces(1e-9), 9);
    assert.equal(decimalPlaces(1e-16), 16);

    // Exact 0 and -0 normalize to "0"; ordinary numbers keep locale formatting; tiny non-zero numbers never display as "0".
    assert.equal(formatNumber(0), "0");
    assert.equal(formatNumber(-0), "0");
    assert.equal(formatNumber(1234.56), "1,234.56");
    assert.equal(formatNumber(0.000125), "0.000125");
    assert.equal(formatNumber(1e-6), "0.000001");
    assert.equal(formatNumber(1e-7), "1E-7");
    assert.equal(formatNumber(-1e-7), "-1E-7");
    assert.equal(formatNumber(1e-8), "1E-8");
    assert.equal(formatNumber(1e-9), "1E-9");
    assert.equal(formatNumber(3 * 1e-9), "3E-9");
    assert.equal(formatNumber(1e-7 * 1e-9), "1E-16");
    assert.equal(formatNumber(1e-16), "1E-16");
    assert.equal(formatNumber(123456789012.34), "123,456,789,012.34");
    assert.equal(formatNumber(NaN), "");
    assert.equal(formatNumber(Infinity), "");

    // Control formatting cleans IEEE-754 step drift for both ordinary and tiny ranges.
    setStepDecimals(1);
    assert.equal(formatControlValue(0.1 + 0.2), "0.3");
    assert.equal(formatControlValue(-0.3 + 3 * 0.1), "0");
    setStepDecimals(6);
    assert.equal(formatControlValue(0.000125), "0.000125");
    setStepDecimals(7);
    assert.equal(formatControlValue(1 + 1e-7), "1.0000001");
    assert.equal(formatControlValue(1 + 3 * 1e-7), "1.0000003");
    setStepDecimals(9);
    assert.equal(formatControlValue(0), "0");
    assert.equal(formatControlValue(-0), "0");
    assert.equal(formatControlValue(1e-9), "1E-9");
    assert.equal(formatControlValue(3 * 1e-9), "3E-9");
    assert.equal(formatControlValue(1e-8), "1E-8");
    assert.equal(formatControlValue(-3e-9 + 3 * 1e-9), "0");
    setStepDecimals(21);
    assert.equal(formatControlValue(1), "1");

    // End-to-end panel script flow: tiny slider, metric, and product render non-zero values.
    const initReq = harness.sent.find(msg => msg.method === "ui/initialize");
    assert.ok(initReq, "panel should request ui/initialize");
    harness.postFromParent({ jsonrpc: "2.0", id: initReq.id, result: {} });
    await Promise.resolve();

    harness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          job: "00000000-0000-0000-0000-000000000001",
          title: "Tiny scale",
          range: { label: "Scale", min: 0, max: 1e-8, step: 1e-9, value: 1e-9 },
          calculation: { label: "Product", metricKey: "m", operation: "multiply" },
        },
      },
    });
    await Promise.resolve();

    assert.equal(harness.elements.get("range-editor").hidden, false);
    assert.equal(harness.elements.get("calculation").hidden, false);
    assert.equal(harness.elements.get("range-min").textContent, "0");
    assert.equal(harness.elements.get("range-max").textContent, "1E-8");
    assert.equal(harness.elements.get("range-value").value, "1E-9");

    const readReq = harness.sent.find(msg => msg.method === "tools/call" && msg.params?.name === "read_updates");
    assert.ok(readReq, "panel should poll read_updates");
    harness.postFromParent({
      jsonrpc: "2.0",
      id: readReq.id,
      result: {
        structuredContent: {
          status: "complete",
          patches: [{ revision: 1, key: "m", label: "M", value: 1e-7 }],
        },
      },
    });
    await new Promise(resolve => setImmediate(resolve));

    const metricTile = harness.elements.get("rows").children[0];
    assert.ok(metricTile, "metric tile should render");
    assert.equal(metricTile.children[1].textContent, "1E-7");
    assert.equal(harness.elements.get("calc-value").textContent, "1E-16");

    // Moving slider to 3 * 1e-9 updates both output and calculation cleanly without float noise.
    const slider = harness.elements.get("range-input");
    slider.value = String(3 * 1e-9);
    slider.dispatch("input");
    assert.equal(harness.elements.get("range-value").value, "3E-9");
    assert.equal(harness.elements.get("calc-value").textContent, "3E-16");

    // Moving slider to 0 renders "0" (including with a negative metric rather than "-0").
    slider.value = "0";
    slider.dispatch("input");
    assert.equal(harness.elements.get("range-value").value, "0");
    assert.equal(harness.elements.get("calc-value").textContent, "0");

    harness.api.apply({ revision: 2, key: "m", label: "M", value: -1e-7 });
    assert.equal(metricTile.children[1].textContent, "-1E-7");
    assert.equal(harness.elements.get("calc-value").textContent, "0");
  } finally {
    harness.cleanup();
  }

  // Passive panel (omitting range & calculation) keeps both optional containers hidden.
  const passiveHarness = createPanelHarness(html, { locale: "en-US" });
  try {
    const initReq = passiveHarness.sent.find(msg => msg.method === "ui/initialize");
    passiveHarness.postFromParent({ jsonrpc: "2.0", id: initReq.id, result: {} });
    await Promise.resolve();
    passiveHarness.postFromParent({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          job: "00000000-0000-0000-0000-000000000002",
          title: "Passive metrics",
        },
      },
    });
    await Promise.resolve();
    const readReq = passiveHarness.sent.find(msg => msg.method === "tools/call" && msg.params?.name === "read_updates");
    passiveHarness.postFromParent({
      jsonrpc: "2.0",
      id: readReq.id,
      result: {
        structuredContent: {
          status: "complete",
          patches: [{ revision: 1, key: "m", label: "M", value: -0 }],
        },
      },
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(passiveHarness.elements.get("range-editor").hidden, true);
    assert.equal(passiveHarness.elements.get("calculation").hidden, true);
    assert.equal(passiveHarness.elements.get("rows").children[0].children[1].textContent, "0");
  } finally {
    passiveHarness.cleanup();
  }

  // Min-anchored offset ranges must preserve valid decimal offsets for initial values, endpoints, and calculations.
  const offsetCases = [
    {
      name: "decimal offset min=0.005 step=0.01",
      range: { label: "Rate", min: 0.005, max: 0.105, step: 0.01, value: 0.015 },
      metric: 1,
      expectedMin: "0.005",
      expectedMax: "0.105",
      expectedInitial: "0.015",
      expectedInitialCalc: "0.015",
      moves: [
        { raw: 0.005, expectedValue: "0.005", expectedCalc: "0.005" },
        { raw: 0.005 + 2 * 0.01, expectedValue: "0.025", expectedCalc: "0.025" },
        { raw: 0.005 + 10 * 0.01, expectedValue: "0.105", expectedCalc: "0.105" },
      ],
    },
    {
      name: "sub-micro offset min=0.0000005 step=0.000001",
      range: { label: "Fine", min: 0.0000005, max: 0.0000105, step: 0.000001, value: 0.0000015 },
      metric: 1,
      expectedMin: "5E-7",
      expectedMax: "0.0000105",
      expectedInitial: "0.0000015",
      expectedInitialCalc: "0.0000015",
      moves: [
        { raw: 0.0000005, expectedValue: "5E-7", expectedCalc: "5E-7" },
        { raw: 0.0000005 + 10 * 0.000001, expectedValue: "0.0000105", expectedCalc: "0.0000105" },
      ],
    },
    {
      name: "scientific offset min=1e-9 step=1e-8",
      range: { label: "Nano", min: 1e-9, max: 1.01e-7, step: 1e-8, value: 1.1e-8 },
      metric: 1,
      expectedMin: "1E-9",
      expectedMax: "1.01E-7",
      expectedInitial: "1.1E-8",
      expectedInitialCalc: "1.1E-8",
      moves: [
        { raw: 1e-9, expectedValue: "1E-9", expectedCalc: "1E-9" },
        { raw: 1e-9 + 10 * 1e-8, expectedValue: "1.01E-7", expectedCalc: "1.01E-7" },
      ],
    },
  ];

  const panels = createCcuiPanels();
  for (const [index, spec] of offsetCases.entries()) {
    const detailed = panels.openDetailed({
      title: spec.name,
      range: spec.range,
      calculation: { label: "Product", metricKey: "m", operation: "multiply" },
    });
    assert.equal(detailed.adjustments, null, `${spec.name}: backend must accept range verbatim`);
    assert.deepEqual(detailed.data.range, spec.range, `${spec.name}: backend range should match`);

    const offsetHarness = createPanelHarness(html, { locale: "en-US" });
    try {
      const grid = offsetHarness.api.createRangeGrid(spec.range);
      assert.ok(grid, `${spec.name}: rangeGrid should build`);
      assert.equal(offsetHarness.api.normalizeControlValue(spec.range.value, grid), spec.range.value);
      assert.equal(offsetHarness.api.normalizeControlValue(spec.range.min, grid), spec.range.min);
      assert.equal(offsetHarness.api.normalizeControlValue(spec.range.max, grid), spec.range.max);

      const initReq = offsetHarness.sent.find(msg => msg.method === "ui/initialize");
      offsetHarness.postFromParent({ jsonrpc: "2.0", id: initReq.id, result: {} });
      await Promise.resolve();
      offsetHarness.postFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            job: `00000000-0000-0000-0000-00000000001${index}`,
            title: spec.name,
            range: detailed.data.range,
            calculation: detailed.data.calculation,
          },
        },
      });
      await Promise.resolve();

      assert.equal(offsetHarness.elements.get("range-min").textContent, spec.expectedMin);
      assert.equal(offsetHarness.elements.get("range-max").textContent, spec.expectedMax);
      assert.equal(offsetHarness.elements.get("range-value").value, spec.expectedInitial);

      const readReq = offsetHarness.sent.find(msg => msg.method === "tools/call" && msg.params?.name === "read_updates");
      offsetHarness.postFromParent({
        jsonrpc: "2.0",
        id: readReq.id,
        result: {
          structuredContent: {
            status: "complete",
            patches: [{ revision: 1, key: "m", label: "Unit", value: spec.metric }],
          },
        },
      });
      await new Promise(resolve => setImmediate(resolve));

      assert.equal(offsetHarness.elements.get("calc-value").textContent, spec.expectedInitialCalc);

      const slider = offsetHarness.elements.get("range-input");
      for (const move of spec.moves) {
        slider.value = String(move.raw);
        slider.dispatch("input");
        assert.equal(offsetHarness.elements.get("range-value").value, move.expectedValue);
        assert.equal(offsetHarness.elements.get("calc-value").textContent, move.expectedCalc);
      }
    } finally {
      offsetHarness.cleanup();
    }
  }
});
