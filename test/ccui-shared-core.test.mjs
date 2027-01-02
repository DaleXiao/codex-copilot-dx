import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { CCUI_CHART_KINDS } from "../src/ccui/catalog.mjs";
import { compileCcuiJsx } from "../src/ccui/compiler.mjs";
import {
  CCUI_UI_BYTES,
  CCUI_UI_DEPTH,
  CCUI_UI_NODES,
  CCUI_UI_OPERATIONS,
  CCUI_UI_REQUEST_BYTES,
  CCUI_UI_STATE_KEYS,
  CCUI_UI_TEXT,
  CCUI_UI_TYPES,
  alignCcuiNumberInput,
  alignCcuiRange,
  ccuiStateValueEqual,
  cloneCcuiStateValue,
  isCcuiStateKey,
  parseCcuiNumericValue,
  validateCcuiUi,
} from "../src/ccui/ui.mjs";
import {
  createPanelHarness,
  createStandaloneSandbox,
  loadPanelHtml,
  mountDynamic,
  plain,
} from "../test-support/ccui-harness.mjs";

const require = createRequire(import.meta.url);
const nodeCore = require("../src/ccui/shared-core.cjs");

test("shared-core.cjs UMD/IIFE loads cleanly in Node and panel.html VM with identical exports and safe script source", async () => {
  const src = fs.readFileSync(new URL("../src/ccui/shared-core.cjs", import.meta.url), "utf8");
  assert.match(src, /^"use strict";/);
  assert.equal(src.toLowerCase().includes("</script"), false, "shared-core.cjs must never contain </script>");

  const html = await loadPanelHtml();
  assert.equal(html.includes("/*__CCUI_SHARED_CORE__*/"), false);
  assert.equal(html.includes("/*__CCUI_V2_BUNDLE__*/"), false);

  const harness = createPanelHarness(html);
  try {
    const browserCore = harness.context.__ccuiCore;
    assert.ok(browserCore && typeof browserCore === "object");
    assert.equal(Object.isFrozen(nodeCore), true);
    assert.equal(Object.isFrozen(browserCore), true);
    assert.deepEqual(Object.keys(browserCore).sort(), Object.keys(nodeCore).sort());

    // Re-exports in ui.mjs and catalog.mjs are exact single-source-of-truth references
    assert.equal(CCUI_UI_TYPES, nodeCore.CCUI_UI_TYPES);
    assert.equal(CCUI_CHART_KINDS, nodeCore.CCUI_CHART_KINDS);
    assert.equal(CCUI_UI_OPERATIONS, nodeCore.CCUI_UI_OPERATIONS);
    assert.equal(CCUI_UI_NODES, nodeCore.CCUI_LIMITS.nodes);
    assert.equal(CCUI_UI_DEPTH, nodeCore.CCUI_LIMITS.depth);
    assert.equal(CCUI_UI_BYTES, nodeCore.CCUI_LIMITS.bytes);
    assert.equal(CCUI_UI_REQUEST_BYTES, nodeCore.CCUI_LIMITS.requestBytes);
    assert.equal(CCUI_UI_STATE_KEYS, nodeCore.CCUI_LIMITS.stateKeys);
    assert.equal(CCUI_UI_TEXT, nodeCore.CCUI_LIMITS.text);
    assert.equal(isCcuiStateKey, nodeCore.isCcuiStateKey);
    assert.equal(parseCcuiNumericValue, nodeCore.parseCcuiNumericValue);
    assert.equal(alignCcuiNumberInput, nodeCore.alignCcuiNumberInput);
    assert.equal(alignCcuiRange, nodeCore.alignCcuiRange);
    assert.equal(cloneCcuiStateValue, nodeCore.cloneCcuiStateValue);
    assert.equal(ccuiStateValueEqual, nodeCore.ccuiStateValueEqual);
  } finally {
    harness.cleanup();
  }
});

test("schema constants and metadata match between Node and browser VM", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;
    assert.deepEqual(plain(b.CCUI_UI_TYPES), plain(nodeCore.CCUI_UI_TYPES));
    assert.deepEqual(plain(b.CCUI_CHART_KINDS), plain(nodeCore.CCUI_CHART_KINDS));
    assert.deepEqual(plain(b.CCUI_UI_OPERATIONS), plain(nodeCore.CCUI_UI_OPERATIONS));
    assert.deepEqual(plain(b.CCUI_UI_FIELDS), plain(nodeCore.CCUI_UI_FIELDS));
    assert.deepEqual(plain(b.CCUI_LIMITS), plain(nodeCore.CCUI_LIMITS));
    assert.equal(b.CCUI_KEY_PATTERN.source, nodeCore.CCUI_KEY_PATTERN.source);

    for (const setName of [
      "CCUI_UI_TYPE_SET",
      "CCUI_CHART_KIND_SET",
      "CCUI_UI_OPERATION_SET",
      "CCUI_LAYOUT_TYPES",
      "CCUI_CONTROL_TYPES",
      "CCUI_CHOICE_CONTROLS",
      "CCUI_INTERACTIVE_CONTROLS",
      "CCUI_TONES",
      "CCUI_VARIANTS",
      "CCUI_ALIGNMENTS",
      "CCUI_INPUT_TYPES",
      "CCUI_RESERVED_KEYS",
    ]) {
      assert.deepEqual([...b[setName]], [...nodeCore[setName]], `Set parity failed for ${setName}`);
    }

    // Structural invariants
    for (const type of nodeCore.CCUI_UI_TYPES) {
      assert.ok(Array.isArray(nodeCore.CCUI_UI_FIELDS[type]), `Missing CCUI_UI_FIELDS entry for ${type}`);
      assert.equal(Object.isFrozen(nodeCore.CCUI_UI_FIELDS[type]), true);
    }
    for (const set of [
      nodeCore.CCUI_LAYOUT_TYPES,
      nodeCore.CCUI_CONTROL_TYPES,
      nodeCore.CCUI_CHOICE_CONTROLS,
      nodeCore.CCUI_INTERACTIVE_CONTROLS,
    ]) {
      for (const type of set) assert.ok(nodeCore.CCUI_UI_TYPE_SET.has(type));
    }

    // tabPanel requires children in both Node validateCcuiUi and browser preview validation
    const invalidTabPanel = [{ id: "tp1", type: "tabPanel", key: "tab", value: "a" }];
    assert.throws(() => validateCcuiUi(invalidTabPanel), /children/i);
  } finally {
    harness.cleanup();
  }
});

test("exact base-10 decimal & step-grid math matches across Node, panel.html, and sandbox-runtime", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    // 1. parseDecimal / formatDecimal / floorDiv / ceilDiv / decimalPlaces / multiplyDecimal
    for (const n of [0, -0, 1, -1, 0.1, 0.25, 1e-7, -2.5e-4, 1e12, -987654.321]) {
      const np = nodeCore.parseDecimal(n);
      const bp = b.parseDecimal(n);
      assert.equal(bp.digits, np.digits);
      assert.equal(bp.exp, np.exp);
      assert.equal(Object.is(b.formatDecimal(bp.digits, bp.exp), nodeCore.formatDecimal(np.digits, np.exp)), true);
      assert.equal(b.decimalPlaces(n), nodeCore.decimalPlaces(n));
      assert.equal(harness.api.decimalPlaces(n), nodeCore.decimalPlaces(n));
    }
    assert.equal(Object.is(nodeCore.formatDecimal(0n, -5), 0), true);
    assert.equal(Object.is(b.formatDecimal(0n, -5), 0), true);

    for (const [a, d] of [[7n, 3n], [-7n, 3n], [7n, -3n], [-7n, -3n], [6n, 3n], [-6n, 3n], [0n, 3n]]) {
      assert.equal(b.floorDiv(a, d), nodeCore.floorDiv(a, d));
      assert.equal(b.ceilDiv(a, d), nodeCore.ceilDiv(a, d));
    }
    assert.equal(nodeCore.floorDiv(-7n, 3n), -3n);
    assert.equal(nodeCore.ceilDiv(-7n, 3n), -2n);
    assert.equal(nodeCore.ceilDiv(7n, 3n), 3n);

    for (const [x, y, expected] of [
      [0.1, 0.2, 0.02],
      [0.3, 3, 0.9],
      [-0, 5, 0],
      [0, -5, 0],
      [1e-6, 3, 3e-6],
      [123456.78, 0.01, 1234.5678],
    ]) {
      const nRes = nodeCore.multiplyDecimal(x, y);
      const bRes = b.multiplyDecimal(x, y);
      const apiRes = harness.api.multiplyDecimal(x, y);
      assert.equal(Object.is(nRes, expected), true, `multiplyDecimal(${x}, ${y}) expected ${expected}, got ${nRes}`);
      assert.equal(Object.is(bRes, nRes), true);
      assert.equal(Object.is(apiRes, nRes), true);
    }

    // 2. Range grid snapping: IEEE-754 traps, negative mins, unreachable max -> effectiveMax, -0, huge exponent spreads
    const rangeCases = [
      // [min, max, step, value, expectedValue, expectedEffectiveMax, expectedReachable]
      [0, 1, 0.1, 0.30000000000000004, 0.3, 1, true],
      [0.1, 0.5, 0.1, 0.25, 0.3, 0.5, true],
      [0, 10, 3, 10, 9, 9, false],
      [0, 10, 3, 4, 3, 9, false],
      [0.1, 1.05, 0.1, 1.05, 1, 1, false],
      [-10, -1, 2, -1, -2, -2, false],
      [-10, -1, 2, -3.1, -4, -2, false],
      [-10, -1, 2, -3, -2, -2, false],
      [-1, 1, 1, -0, 0, 1, true],
      [0, 1, 0.5, -0, 0, 1, true],
      // Huge exponent spread + maxK > Number.MAX_SAFE_INTEGER (verifies grid.maxK drift fix!)
      [0, 1e12, 1e-6, 1e-30, 0, 1e12, true],
      [0, 1e12, 1e-6, 1e-13, 0, 1e12, true],
      [0, 1e12, 1e-6, 2.5e-6, 3e-6, 1e12, true],
      [0, 1e12, 1e-6, 1e12, 1e12, 1e12, true],
    ];

    for (const [min, max, step, value, expectedValue, expectedEffMax, expectedReachable] of rangeCases) {
      const nGrid = nodeCore.createRangeGrid({ min, max, step });
      const bGrid = b.createRangeGrid({ min, max, step });
      const apiGrid = harness.api.createRangeGrid({ min, max, step });
      assert.ok(nGrid && bGrid && apiGrid);
      assert.equal(nGrid.maxK, bGrid.maxK);
      assert.equal(nGrid.effectiveMax, expectedEffMax);
      assert.equal(bGrid.effectiveMax, expectedEffMax);
      assert.equal(nGrid.maxReachable, expectedReachable);
      assert.equal(bGrid.maxReachable, expectedReachable);

      const nAlign = alignCcuiRange(min, max, step, value);
      const bAlign = b.alignCcuiRange(min, max, step, value);
      assert.ok(nAlign && bAlign, `alignCcuiRange failed for (${min}, ${max}, ${step}, ${value})`);
      assert.equal(Object.is(nAlign.value, expectedValue), true, `alignCcuiRange(${min},${max},${step},${value}) = ${nAlign.value}`);
      assert.equal(Object.is(bAlign.value, nAlign.value), true);
      assert.equal(bAlign.effectiveMax, nAlign.effectiveMax);
      assert.equal(bAlign.maxReachable, nAlign.maxReachable);
      assert.equal(Object.is(bAlign.adjustedFrom, nAlign.adjustedFrom), true);

      const nNorm = nodeCore.normalizeControlValue(value, nGrid);
      const bNorm = b.normalizeControlValue(value, bGrid);
      const apiNorm = harness.api.normalizeControlValue(value, apiGrid);
      const nSnap = nodeCore.snapToStepGrid(min, max, step, value);
      const bSnap = b.snapToStepGrid(min, max, step, value);
      assert.equal(Object.is(nNorm, expectedValue), true);
      assert.equal(Object.is(bNorm, expectedValue), true);
      assert.equal(Object.is(apiNorm, expectedValue), true);
      assert.equal(Object.is(nSnap, expectedValue), true);
      assert.equal(Object.is(bSnap, expectedValue), true);
    }

    // Verify grid.maxK > MAX_SAFE_INTEGER explicitly
    const giantGrid = nodeCore.createRangeGrid({ min: 0, max: 1e12, step: 1e-6 });
    assert.ok(giantGrid.maxK > BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(Object.is(harness.api.normalizeControlValue(1e-30, giantGrid), 0), true);
    assert.equal(Object.is(harness.api.normalizeControlValue(1e30, giantGrid), 1e12), true);

    // Out-of-bounds value limit (> 1e12) must return null in alignCcuiRange
    assert.equal(alignCcuiRange(-2e12, 10, 1, 5), null);
    assert.equal(b.alignCcuiRange(-2e12, 10, 1, 5), null);
    assert.equal(alignCcuiRange(0, 2e12, 1, 5), null);
    assert.equal(b.alignCcuiRange(0, 2e12, 1, 5), null);

    // 3. alignCcuiNumberInput & validateNumberInput parity
    const numberCases = [
      [{}, -0, 0, true],
      [{ min: 0, max: 10, step: 0.1 }, 0.30000000000000004, 0.3, false],
      [{ min: 0, max: 10, step: 0.1 }, 0.3, 0.3, true],
      [{ min: -5, max: 5, step: 2 }, 0, 1, false],
      [{ min: -5, max: 5, step: 2 }, 1, 1, true],
      [{ step: 0.25 }, 0.6, 0.5, false],
      [{ step: 0.25 }, -0.5, -0.5, true],
      [{ step: 0.1 }, 1e-30, 0, false],
      [{ min: 10 }, 5, 10, false],
      [{ max: 10 }, 15, 10, false],
      [{ min: 10, max: 5, step: 1 }, 7, 7, false],
      [{ min: -1e12, max: 1e12, step: 0.3 }, 1e12, 999999999999.8, false],
    ];
    for (const [node, value, expectedAligned, expectedValid] of numberCases) {
      const nAligned = alignCcuiNumberInput(node, value);
      const bAligned = b.alignCcuiNumberInput(node, value);
      assert.equal(Object.is(nAligned, expectedAligned), true, `alignCcuiNumberInput(${JSON.stringify(node)}, ${value}) = ${nAligned}`);
      assert.equal(Object.is(bAligned, nAligned), true);
      assert.equal(nodeCore.validateNumberInput(node, value), expectedValid);
      assert.equal(b.validateNumberInput(node, value), expectedValid);
    }

    // 4. parseCcuiNumericValue parity
    for (const raw of [0, -0, 42, -3.14, 1e12, -1e12, "", "  ", " 1.5e2 ", "-0", "NaN", "Infinity", "0x10", "1e13", "12px", null, undefined, {}, []]) {
      const nParsed = parseCcuiNumericValue(raw);
      const bParsed = b.parseCcuiNumericValue(raw);
      const apiParsed = harness.api.uiParseNumericValue(raw);
      assert.deepEqual(plain(bParsed), plain(nParsed));
      assert.deepEqual(plain(apiParsed), plain(nParsed));
      if (nParsed.ok && !nParsed.empty && nParsed.value === 0) {
        assert.equal(Object.is(nParsed.value, 0), true);
        assert.equal(Object.is(bParsed.value, 0), true);
      }
    }
  } finally {
    harness.cleanup();
  }
});

test("sandbox-runtime snapToStepGrid matches shared-core both with __ccuiCore and in standalone fallback", () => {
  const compiled = compileCcuiJsx(`
    const [a, setA] = useValue("a", 0);
    const [b, setB] = useValue("b", 0);
    const [c, setC] = useValue("c", -2);
    <Stack>
      <Slider label="A" min={0} max={10} step={3} value={a} onChange={setA} />
      <Slider label="B" min={0} max={1} step={0.1} value={b} onChange={setB} />
      <Slider label="C" min={-10} max={-1} step={2} value={c} onChange={setC} />
    </Stack>
  `, { final: true });
  assert.equal(compiled.ok, true);

  for (const withCore of [false, true]) {
    const sb = createStandaloneSandbox({ initialState: { a: 0, b: 0, c: -2 } });
    if (withCore) sb.ctx.__ccuiCore = nodeCore;
    else assert.equal(sb.ctx.__ccuiCore, undefined, "standalone sandbox should exercise fallback path");

    const res = sb.instance.evaluate(compiled.program);
    assert.equal(res.ok, true, res.error);

    const sliders = [];
    const walk = node => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (!node || typeof node !== "object") return;
      if (node.$p === "field" && node.props?.kind === "slider") sliders.push(node);
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(res.tree);
    assert.equal(sliders.length, 3);

    sb.instance.runEvent(sliders[0].props.onChange, 10);
    sb.instance.runEvent(sliders[1].props.onChange, 0.30000000000000004);
    sb.instance.runEvent(sliders[2].props.onChange, -1);
    assert.equal(sb.state.get("a"), nodeCore.snapToStepGrid(0, 10, 3, 10));
    assert.equal(sb.state.get("b"), nodeCore.snapToStepGrid(0, 1, 0.1, 0.30000000000000004));
    assert.equal(sb.state.get("c"), nodeCore.snapToStepGrid(-10, -1, 2, -1));
    assert.equal(sb.state.get("a"), 9);
    assert.equal(sb.state.get("b"), 0.3);
    assert.equal(sb.state.get("c"), -2);
  }
});

test("state predicates, cloning, equality, and UTF-8 byte counting match between Node and browser VM", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    // isCcuiStateKey
    for (const [k, expected] of [
      ["a", true],
      ["foo_bar-1.baz", true],
      ["a".repeat(64), true],
      ["a".repeat(65), false],
      ["", false],
      ["_lead", false],
      ["-lead", false],
      ["constructor", false],
      ["Constructor", false],
      ["PROTOTYPE", false],
      ["__proto__", false],
      [123, false],
      [null, false],
    ]) {
      assert.equal(nodeCore.isCcuiStateKey(k), expected);
      assert.equal(b.isCcuiStateKey(k), expected);
    }

    // Predicates & list bounds (48 allowed, 49 rejected)
    const list48 = Array.from({ length: 48 }, (_, i) => ({ id: `i${i}`, text: `Item ${i}`, done: i % 2 === 0 }));
    const list49 = [...list48, { id: "i48", text: "Extra", done: false }];
    assert.equal(nodeCore.isCcuiStateValue(list48, false), false);
    assert.equal(b.isCcuiStateValue(list48, false), false);
    assert.equal(nodeCore.isCcuiStateValue(list48, true), true);
    assert.equal(b.isCcuiStateValue(list48, true), true);
    assert.equal(nodeCore.isCcuiStateValue(list49, true), false);
    assert.equal(b.isCcuiStateValue(list49, true), false);
    assert.equal(nodeCore.isBoundedListItem({ text: "ok", done: false }), true);
    assert.equal(b.isBoundedListItem({ text: "ok", done: false }), true);
    assert.equal(nodeCore.isBoundedListItem({ text: "ok", done: false, extra: 1 }), false);
    assert.equal(b.isBoundedListItem({ text: "ok", done: false, extra: 1 }), false);
    assert.equal(nodeCore.isBoundedListItem({ text: "x".repeat(201), done: false }), false);
    assert.equal(b.isBoundedListItem({ text: "x".repeat(201), done: false }), false);
    assert.equal(nodeCore.isPlainObject({}), true);
    assert.equal(b.isPlainObject([]), false);
    assert.equal(b.isPlainObject(null), false);
    assert.equal(nodeCore.isFiniteNumeric(1e12), true);
    assert.equal(b.isFiniteNumeric(1e12 + 1), false);
    assert.equal(b.isScalar("x".repeat(1000)), true);
    assert.equal(b.isScalar("x".repeat(1001)), false);

    // Cloning & equality
    const orig = [{ id: "t1", text: "Buy milk", done: false }, "note", 42, true];
    const clonedNode = cloneCcuiStateValue(orig);
    const clonedBrowser = b.cloneCcuiStateValue(orig);
    assert.equal(ccuiStateValueEqual(orig, clonedNode), true);
    assert.equal(b.ccuiStateValueEqual(orig, clonedBrowser), true);
    clonedNode[0].done = true;
    clonedBrowser[0].text = "Changed";
    assert.equal(orig[0].done, false);
    assert.equal(orig[0].text, "Buy milk");
    assert.equal(ccuiStateValueEqual(orig, clonedNode), false);
    assert.equal(b.ccuiStateValueEqual(orig, clonedBrowser), false);
    assert.equal(ccuiStateValueEqual(-0, 0), false);
    assert.equal(b.ccuiStateValueEqual(-0, 0), false);
    assert.equal(ccuiStateValueEqual(NaN, NaN), true);
    assert.equal(b.ccuiStateValueEqual(NaN, NaN), true);

    // UTF-8 byte counting (including 2-byte, 3-byte CJK, 4-byte surrogate pairs, lone surrogates, and early-exit limit)
    const samples = [
      "",
      "hello world",
      "café ñ ü",
      "中文测试数据",
      "🙂🚀🎉",
      "aé中🙂",
      "👨‍👩‍👧‍👦",
      "\ud800",
      "\udc00",
      "\ud800a",
      "a\udbff",
    ];
    for (const s of samples) {
      const expected = Buffer.byteLength(s, "utf8");
      assert.equal(nodeCore.utf8ByteLength(s), expected, `utf8ByteLength mismatch for ${JSON.stringify(s)}`);
      assert.equal(b.utf8ByteLength(s), expected, `browser utf8ByteLength mismatch for ${JSON.stringify(s)}`);
    }
    assert.ok(nodeCore.utf8ByteLength("🙂".repeat(100), 10) > 10);
    assert.ok(b.utf8ByteLength("🙂".repeat(100), 10) > 10);

    const payload = { title: "测试🙂", items: list48.slice(0, 3) };
    const expectedJsonBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    assert.equal(nodeCore.jsonUtf8ByteLength(payload), expectedJsonBytes);
    assert.equal(b.jsonUtf8ByteLength(payload), expectedJsonBytes);

    const circular = {};
    circular.self = circular;
    assert.equal(nodeCore.jsonUtf8ByteLength(circular), Infinity);
    assert.equal(b.jsonUtf8ByteLength(circular), Infinity);
    assert.equal(nodeCore.jsonUtf8ByteLength(undefined), Infinity);
    assert.equal(b.jsonUtf8ByteLength(undefined), Infinity);
  } finally {
    harness.cleanup();
  }
});

test("panel.html uiSetState enforces total merged state UTF-8 byte limit in JSX program mode atomically", async () => {
  const html = await loadPanelHtml();
  const compiled = compileCcuiJsx(`
    const [k0, setK0] = useValue("k0", "");
    <Stack><Text>{k0}</Text></Stack>
  `, { final: true });
  assert.equal(compiled.ok, true);

  const harness = await mountDynamic(html, {
    job: "job-b12",
    title: "Byte Limit",
    status: "live",
    revision: 1,
    program: compiled.program,
    state: {},
  });
  try {
    // 30 keys x 1000 ASCII chars ≈ 30,270 bytes (within 32,768 limit)
    const chunk = "a".repeat(1000);
    for (let i = 0; i < 30; i++) {
      assert.equal(harness.api.uiSetState(`k${i}`, chunk), true, `k${i} should fit within 32 KiB`);
    }
    // 1000 CJK chars = 3000 UTF-8 bytes -> total merged state exceeds 32,768 bytes -> MUST reject atomically!
    const overflow = "中".repeat(1000);
    const beforeAllowed = new Set(harness.api.getAllowed());
    assert.equal(beforeAllowed.has("overflowKey"), false);
    assert.equal(harness.api.uiSetState("overflowKey", overflow), false);
    assert.equal("overflowKey" in harness.api.getState(), false, "rejected key must not mutate uiState");
    assert.equal(harness.api.getAllowed().includes("overflowKey"), false, "rejected key must not leak into uiAllowedKeys");

    // Replacing an existing key with smaller content still works
    assert.equal(harness.api.uiSetState("k0", "small"), true);
    assert.equal(harness.api.getState().k0, "small");
  } finally {
    harness.cleanup();
  }
});
