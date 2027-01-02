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
  applyCcuiUiPatch,
  ccuiStateValueEqual,
  ccuiUiState,
  cloneCcuiStateValue,
  evaluateCcuiExpression,
  isCcuiStateKey,
  normalizeCcuiRanges,
  normalizeCcuiState,
  parseCcuiNumericValue,
  reconcileCcuiChoiceState,
  validateCcuiState,
  validateCcuiUi,
} from "../src/ccui/ui.mjs";
import {
  createPanelHarness,
  createStandaloneSandbox,
  findId,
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
    assert.equal(validateCcuiUi, nodeCore.validateCcuiUi);
    assert.equal(validateCcuiState, nodeCore.validateCcuiState);
    assert.equal(applyCcuiUiPatch, nodeCore.applyCcuiUiPatch);
    assert.equal(evaluateCcuiExpression, nodeCore.evaluateCcuiExpression);
    assert.equal(reconcileCcuiChoiceState, nodeCore.reconcileCcuiChoiceState);
    assert.equal(normalizeCcuiState, nodeCore.normalizeCcuiState);
    assert.equal(normalizeCcuiRanges, nodeCore.normalizeCcuiRanges);
    assert.equal(ccuiUiState, nodeCore.ccuiUiState);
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

function initAndPreview(harness, args) {
  const init = harness.sent.find(msg => msg.method === "ui/initialize");
  if (init && !harness._inited) {
    harness._inited = true;
    harness.postFromParent({ jsonrpc: "2.0", id: init.id, result: {} });
  }
  harness.postFromParent({ jsonrpc: "2.0", method: "ui/notifications/tool-input-partial", params: { arguments: args } });
}

test("B2 & B12 parity: tabPanel excludes itself from defaults and requires children across Node and panel.html", async () => {
  const html = await loadPanelHtml();

  // 1. B12: tabPanel without children is rejected everywhere; empty children: [] is valid everywhere
  const missingChildren = [{ id: "tp1", type: "tabPanel", key: "tab", value: "a" }];
  const emptyChildren = [{ id: "tp1", type: "tabPanel", key: "tab", value: "a", children: [] }];
  assert.throws(() => validateCcuiUi(missingChildren), /children/i);
  assert.equal(nodeCore.isValidCcuiUi(missingChildren), false);
  assert.equal(nodeCore.isValidCcuiUi(emptyChildren), true);

  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;
    assert.equal(b.isValidCcuiUi(missingChildren), false);
    assert.equal(b.isValidCcuiUi(emptyChildren), true);

    initAndPreview(harness, { title: "Bad TabPanel", ui: missingChildren });
    await Promise.resolve();
    assert.equal(harness.elements.get("ui-root").children.length, 0, "preview must reject tabPanel without children");

    // 2. B2: tabPanel appearing AFTER tabs must NOT overwrite tabs default ("a") with tabPanel.value ("b")
    const tabsThenPanels = [
      { id: "tabs1", type: "tabs", key: "tab", label: "Section", options: ["a", "b"] },
      { id: "tpA", type: "tabPanel", key: "tab", value: "a", children: [{ id: "sA", type: "slider", key: "alpha", label: "Alpha", min: 0, max: 10, step: 1, value: 3 }] },
      { id: "tpB", type: "tabPanel", key: "tab", value: "b", children: [{ id: "sB", type: "slider", key: "beta", label: "Beta", min: 0, max: 10, step: 1, value: 7 }] },
    ];
    const validated = validateCcuiUi(tabsThenPanels);
    const serverState = ccuiUiState(validated.nodes);
    assert.deepEqual({ ...serverState.state }, { tab: "a", alpha: 3, beta: 7 });

    const nodeDefaults = nodeCore.collectCcuiUiDefaults(validated.nodes);
    const browserDefaults = b.collectCcuiUiDefaults(validated.nodes);
    assert.deepEqual(Object.fromEntries(nodeDefaults.defaults), { tab: "a", alpha: 3, beta: 7 });
    assert.deepEqual(Object.fromEntries(browserDefaults.defaults), { tab: "a", alpha: 3, beta: 7 });
    assert.deepEqual([...browserDefaults.backendKeys].sort(), [...nodeDefaults.backendKeys].sort());

    // 3. B2: standalone tabPanel must NOT invent a default for its key, while keeping key in keys and collecting child defaults
    const standalonePanel = [
      { id: "tpOnly", type: "tabPanel", key: "view", value: "details", children: [{ id: "chk", type: "checkbox", key: "flag", label: "Flag", value: true }] },
    ];
    const standaloneServer = ccuiUiState(validateCcuiUi(standalonePanel).nodes);
    assert.equal(standaloneServer.keys.has("view"), true);
    assert.equal("view" in standaloneServer.state, false);
    assert.equal(standaloneServer.state.flag, true);
    const standaloneClient = b.collectCcuiUiDefaults(standalonePanel);
    assert.equal(standaloneClient.defaults.has("view"), false);
    assert.equal(standaloneClient.backendKeys.has("view"), false);
    assert.equal(standaloneClient.defaults.get("flag"), true);

    // 4. Mounted preview renders tab="a" (not clobbered by second tabPanel value="b")
    initAndPreview(harness, { title: "TabPanel B2", ui: tabsThenPanels });
    await Promise.resolve();
    assert.deepEqual(plain(harness.api.getState()), { tab: "a", alpha: 3, beta: 7 });
  } finally {
    harness.cleanup();
  }
});

test("B3 parity: visible expression validation and key collection match between Node and browser VM", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    const uiWithVisible = [
      { id: "chk", type: "checkbox", key: "showExtra", label: "Show" },
      {
        id: "t1",
        type: "text",
        text: "Visible section",
        visible: { op: "and", args: [{ ref: "showExtra" }, { op: "gt", args: [{ ref: "threshold" }, 0] }] },
      },
    ];
    const nodeKeys = nodeCore.collectCcuiUiKeys(uiWithVisible);
    const browserKeys = b.collectCcuiUiKeys(uiWithVisible);
    assert.deepEqual([...nodeKeys].sort(), ["showExtra", "threshold"]);
    assert.deepEqual([...browserKeys].sort(), ["showExtra", "threshold"]);
    assert.deepEqual([...validateCcuiUi(uiWithVisible).keys].sort(), ["showExtra", "threshold"]);

    // Invalid visible expressions rejected identically on Node and browser
    const badVisibleCases = [
      [{ id: "t1", type: "text", text: "Hi", visible: { op: "eval", args: [1] } }],
      [{ id: "t1", type: "text", text: "Hi", visible: { ref: "__proto__" } }],
      [{ id: "t1", type: "text", text: "Hi", visible: { op: "not", args: [true, false] } }],
      [{ id: "t1", type: "text", text: "Hi", visible: [true] }],
    ];
    for (const bad of badVisibleCases) {
      assert.throws(() => validateCcuiUi(bad));
      assert.equal(nodeCore.isValidCcuiUi(bad), false);
      assert.equal(b.isValidCcuiUi(bad), false);
      initAndPreview(harness, { title: "Bad Visible", ui: bad });
      await Promise.resolve();
      assert.equal(harness.elements.get("ui-root").children.length, 0);
    }

    // 64-key state budget counts keys referenced ONLY in visible expressions
    const sixtyFiveVisible = Array.from({ length: 65 }, (_, i) => ({
      id: `n${i}`,
      type: "text",
      text: "x",
      visible: { ref: `vis_${i}` },
    }));
    assert.throws(() => validateCcuiUi(sixtyFiveVisible), /64 state keys/);
    assert.equal(nodeCore.isValidCcuiUi(sixtyFiveVisible), false);
    assert.equal(b.isValidCcuiUi(sixtyFiveVisible), false);
    assert.equal(nodeCore.collectCcuiUiKeys(sixtyFiveVisible).size, 65);
    assert.equal(b.collectCcuiUiKeys(sixtyFiveVisible).size, 65);
  } finally {
    harness.cleanup();
  }
});

test("B12 parity: diagram validation (x/y parity, subtitle/group/tone, rejecting edge.dashed) matches across Node and browser", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    const validAuto = {
      id: "d1",
      type: "diagram",
      label: "Pipeline",
      direction: "LR",
      nodes: [
        { id: "n1", label: "Ingest", subtitle: "HTTP", group: "edge", tone: "good" },
        { id: "n2", label: "Store", subtitle: "DB", group: "core", tone: "muted" },
      ],
      edges: [{ from: "n1", to: "n2", label: "JSON" }],
    };
    const validManual = {
      id: "d2",
      type: "diagram",
      nodes: [
        { id: "a", label: "A", x: 100, y: 50, tone: "warn" },
        { id: "b", label: "B", x: 400, y: 250, tone: "bad" },
      ],
      edges: [{ from: "a", to: "b" }],
    };
    for (const good of [validAuto, validManual]) {
      assert.doesNotThrow(() => validateCcuiUi([good]));
      assert.equal(nodeCore.isValidCcuiDiagram(good), true);
      assert.equal(b.isValidCcuiDiagram(good), true);
      assert.equal(b.isValidCcuiUi([good]), true);
    }

    const invalidDiagrams = [
      // x without y, y without x, out-of-range coordinates
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", x: 100 }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", y: 100 }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", x: -1, y: 50 }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", x: 100, y: 1001 }] },
      // invalid subtitle / group / tone
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", subtitle: "x".repeat(101) }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", subtitle: 42 }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", group: "g".repeat(65) }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", group: true }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A", tone: "info" }] },
      // edge.dashed MUST be rejected everywhere
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "b", dashed: true }] },
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "b", dashed: false }] },
      // dangling edge
      { id: "d", type: "diagram", nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "missing" }] },
    ];
    for (const bad of invalidDiagrams) {
      assert.throws(() => validateCcuiUi([bad]), `validateCcuiUi should reject ${JSON.stringify(bad)}`);
      assert.equal(nodeCore.isValidCcuiDiagram(bad), false);
      assert.equal(b.isValidCcuiDiagram(bad), false);
      assert.equal(nodeCore.isValidCcuiUi([bad]), false);
      assert.equal(b.isValidCcuiUi([bad]), false);
      initAndPreview(harness, { title: "Bad Diagram", ui: [bad] });
      await Promise.resolve();
      assert.equal(harness.elements.get("ui-root").children.length, 0);
    }
  } finally {
    harness.cleanup();
  }
});

test("B12 parity: table searchable/sortable, button.action.set numeric checks, and slider effectiveMax alignment", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    // 1. table.searchable / table.sortable must be boolean
    const validTable = [{ id: "tbl", type: "table", columns: [{ key: "k", label: "K" }], rows: [{ k: 1 }], searchable: true, sortable: false }];
    assert.doesNotThrow(() => validateCcuiUi(validTable));
    assert.equal(b.isValidCcuiUi(validTable), true);
    for (const bad of [
      [{ id: "tbl", type: "table", columns: [{ key: "k", label: "K" }], searchable: "true" }],
      [{ id: "tbl", type: "table", columns: [{ key: "k", label: "K" }], sortable: 1 }],
      [{ id: "tbl", type: "table", columns: [{ key: "k", label: "K" }], searchable: null }],
    ]) {
      assert.throws(() => validateCcuiUi(bad), /boolean/);
      assert.equal(nodeCore.isValidCcuiUi(bad), false);
      assert.equal(b.isValidCcuiUi(bad), false);
    }

    // 2. button.action.set numeric validation (slider vs number input vs shared key)
    const sliderBase = { id: "s1", type: "slider", key: "rate", label: "Rate", min: 0, max: 10, step: 1 };
    const numBase = { id: "n1", type: "input", inputType: "number", key: "qty", label: "Qty", min: 0, max: 100 };

    // Valid action.set values
    for (const okUi of [
      [sliderBase, { id: "b1", type: "button", label: "Set", action: { set: { rate: 5 } } }],
      [sliderBase, { id: "b1", type: "button", label: "Set", action: { set: { rate: "5" } } }],
      [sliderBase, { id: "b1", type: "button", label: "Set", action: { set: { rate: { op: "add", args: [{ ref: "rate" }, 1] } } } }],
      [numBase, { id: "b1", type: "button", label: "Clear", action: { set: { qty: "" } } }],
      [numBase, { id: "b1", type: "button", label: "Set", action: { set: { qty: "42" } } }],
    ]) {
      assert.doesNotThrow(() => validateCcuiUi(okUi));
      assert.equal(b.isValidCcuiUi(okUi), true);
    }

    // Invalid action.set values
    for (const badUi of [
      [sliderBase, { id: "b1", type: "button", label: "Bad", action: { set: { rate: "abc" } } }],
      [sliderBase, { id: "b1", type: "button", label: "Bad", action: { set: { rate: "" } } }],
      [sliderBase, { id: "b1", type: "button", label: "Bad", action: { set: { rate: true } } }],
      [numBase, { id: "b1", type: "button", label: "Bad", action: { set: { qty: "abc" } } }],
      [numBase, { id: "b1", type: "button", label: "Bad", action: { set: { qty: false } } }],
      // Shared key between number input and slider: slider's stricter rule rejects ""
      [numBase, { id: "s2", type: "slider", key: "qty", label: "Qty", min: 0, max: 100, step: 1 }, { id: "b1", type: "button", label: "Clear", action: { set: { qty: "" } } }],
    ]) {
      assert.throws(() => validateCcuiUi(badUi), /requires a finite number/);
      assert.equal(nodeCore.isValidCcuiUi(badUi), false);
      assert.equal(b.isValidCcuiUi(badUi), false);
      initAndPreview(harness, { title: "Bad Action", ui: badUi });
      await Promise.resolve();
      assert.equal(harness.elements.get("ui-root").children.length, 0);
    }

    // 3. slider effectiveMax alignment & invalid step grid rejection
    const badGrid = [{ id: "sBad", type: "slider", key: "x", label: "X", min: 0, max: 5, step: 10 }];
    assert.throws(() => validateCcuiUi(badGrid), /invalid step grid/);
    assert.equal(nodeCore.isValidCcuiUi(badGrid), false);
    assert.equal(b.isValidCcuiUi(badGrid), false);

    const unalignedSlider = [{ id: "sEff", type: "slider", key: "x", label: "X", min: 0, max: 10, step: 3, value: 10 }];
    const validated = validateCcuiUi(unalignedSlider);
    assert.equal(validated.nodes[0].max, 9);
    assert.equal(validated.nodes[0].value, 9);

    // Preview normalizes slider max to effectiveMax (9) in rendered DOM too!
    initAndPreview(harness, { title: "EffectiveMax", ui: unalignedSlider });
    await Promise.resolve();
    const rangeInput = findId(harness.elements.get("ui-root"), "ccui-ui-sEff");
    assert.ok(rangeInput);
    assert.equal(rangeInput.getAttribute("max"), "9");
    assert.equal(harness.api.getState().x, 9);

    // 4. isValidCcuiUi allowEmpty & preview empty-array guard once non-empty panel is rendered
    assert.equal(nodeCore.isValidCcuiUi([], { allowEmpty: true }), true);
    assert.equal(nodeCore.isValidCcuiUi([], { allowEmpty: false }), false);
    assert.equal(b.isValidCcuiUi([], { allowEmpty: false }), false);
    // Attempting to preview empty ui: [] after a non-empty UI is already displayed must be ignored
    initAndPreview(harness, { title: "Empty Reset", ui: [] });
    await Promise.resolve();
    assert.ok(findId(harness.elements.get("ui-root"), "ccui-ui-sEff"), "empty preview must not wipe already rendered non-empty UI");
  } finally {
    harness.cleanup();
  }
});

test("Map vs plain-object parity for expression evaluation, reconciliation, and normalization (including v2Ranges)", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    const nodes = validateCcuiUi([
      { id: "s1", type: "slider", key: "price", label: "Price", min: 0, max: 100, step: 0.5, value: 20 },
      { id: "n1", type: "input", inputType: "number", key: "qty", label: "Qty", min: 1, max: 10, step: 1, value: 2 },
      { id: "sel", type: "select", key: "tier", label: "Tier", options: ["basic", "pro"], value: "basic" },
      // Derived metric value referencing price * qty, plus tabPanel sharing a key (must not act as derived fallback)
      { id: "m1", type: "metric", key: "subtotal", label: "Subtotal", value: { op: "multiply", args: [{ ref: "price" }, { ref: "qty" }] } },
      { id: "tp", type: "tabPanel", key: "ghost", value: "ignored", children: [] },
      // Cyclic derived expression must safely resolve to undefined
      { id: "c1", type: "metric", key: "cycA", label: "A", value: { ref: "cycB" } },
      { id: "c2", type: "metric", key: "cycB", label: "B", value: { ref: "cycA" } },
    ]).nodes;

    const objState = { price: 12.5, qty: 4, tier: "pro" };
    const mapState = new Map(Object.entries(objState));

    const expressions = [
      { ref: "price" },
      { ref: "subtotal" },
      { ref: "ghost" },
      { ref: "cycA" },
      { op: "round", args: [{ op: "divide", args: [{ ref: "subtotal" }, 3] }, 2] },
      { op: "clamp", args: [{ op: "add", args: [{ ref: "subtotal" }, 50] }, 0, 80] },
      { op: "if", args: [{ op: "and", args: [{ op: "eq", args: [{ ref: "tier" }, "pro"] }, { op: "gte", args: [{ ref: "subtotal" }, 50] }] }, "VIP", "STD"] },
      { op: "if", args: [{ op: "or", args: [{ op: "lt", args: [{ ref: "qty" }, 2] }, { op: "not", args: [true] }] }, 1, 0] },
      { op: "min", args: [{ ref: "price" }, { ref: "qty" }, 10] },
      { op: "max", args: [{ ref: "price" }, { ref: "qty" }, 10] },
      { op: "subtract", args: [{ ref: "subtotal" }, { ref: "price" }] },
    ];
    for (const expr of expressions) {
      const nObj = nodeCore.evaluateCcuiExpression(expr, objState, nodes);
      const nMap = nodeCore.evaluateCcuiExpression(expr, mapState, nodes);
      // Cross-realm host Map passed directly into VM __ccuiCore!
      const bObj = b.evaluateCcuiExpression(expr, objState, nodes);
      const bMap = b.evaluateCcuiExpression(expr, mapState, nodes);
      assert.equal(nMap, nObj, `Node Map vs object mismatch for ${JSON.stringify(expr)}`);
      assert.equal(bObj, nObj, `Browser object mismatch for ${JSON.stringify(expr)}`);
      assert.equal(bMap, nObj, `Browser cross-realm Map mismatch for ${JSON.stringify(expr)}`);
    }
    assert.equal(evaluateCcuiExpression({ ref: "subtotal" }, objState, nodes), 50);
    assert.equal(evaluateCcuiExpression({ ref: "ghost" }, objState, nodes), undefined);
    assert.equal(evaluateCcuiExpression({ ref: "cycA" }, objState, nodes), undefined);

    // collectCcuiUiKeys Map vs object parity
    assert.deepEqual(
      [...b.collectCcuiUiKeys(nodes, mapState)].sort(),
      [...nodeCore.collectCcuiUiKeys(nodes, objState)].sort(),
    );

    // reconcileCcuiChoiceState Map vs object parity
    const invalidObj = reconcileCcuiChoiceState(nodes, { tier: "enterprise" });
    const invalidMap = b.reconcileCcuiChoiceState(nodes, new Map([["tier", "enterprise"]]));
    assert.equal(invalidObj.tier, "basic");
    assert.equal(invalidMap.get("tier"), "basic");

    // tryNormalizeCcuiStateValue across node controls, array ranges, Map ranges, and dynamicRanges (v2Ranges)
    const staticRanges = [{ key: "dyn", min: 0, max: 10, step: 3 }];
    const dynamicMap = new Map([["dyn", { min: 0, max: 10, step: 2 }]]);
    assert.deepEqual(plain(nodeCore.tryNormalizeCcuiStateValue("price", "12.7", nodes)), { ok: true, value: 12.5 });
    assert.deepEqual(plain(b.tryNormalizeCcuiStateValue("price", "12.7", nodes)), { ok: true, value: 12.5 });
    assert.deepEqual(plain(b.tryNormalizeCcuiStateValue("qty", "", nodes)), { ok: true, value: "" });
    assert.deepEqual(plain(b.tryNormalizeCcuiStateValue("tier", "invalid", nodes)), { ok: false, reason: "choice" });
    assert.deepEqual(plain(b.tryNormalizeCcuiStateValue("dyn", 10, null, staticRanges)), { ok: true, value: 9 });
    assert.deepEqual(plain(b.tryNormalizeCcuiStateValue("dyn", 7, null, null, dynamicMap)), { ok: true, value: 8 });
  } finally {
    harness.cleanup();
  }
});

test("WeakMap cache in collectCcuiChoiceControls caches per nodes ref without cross-tree contamination", async () => {
  const html = await loadPanelHtml();
  const harness = createPanelHarness(html);
  try {
    const b = harness.context.__ccuiCore;

    const treeA = [
      { id: "s1", type: "select", key: "k", label: "K", options: ["a", "b"] },
      { id: "s2", type: "radio", key: "k", label: "K2", options: ["b", "c"] },
    ];
    const treeB = [
      { id: "s1", type: "select", key: "k", label: "K", options: ["x", "y"] },
    ];
    const treeDisjoint = [
      { id: "s1", type: "select", key: "k", label: "K", options: ["a"] },
      { id: "s2", type: "radio", key: "k", label: "K2", options: ["b"] },
    ];

    for (const core of [nodeCore, b]) {
      const firstA = core.collectCcuiChoiceControls(treeA);
      const secondA = core.collectCcuiChoiceControls(treeA);
      const firstB = core.collectCcuiChoiceControls(treeB);
      assert.equal(firstA, secondA, "repeated calls on same nodes ref must hit WeakMap cache");
      assert.notEqual(firstA, firstB, "distinct nodes refs must have separate cache entries");
      assert.deepEqual([...firstA.get("k").allowed], ["b"]);
      assert.deepEqual([...firstB.get("k").allowed], ["x", "y"]);
      assert.equal(core.hasInvalidChoiceIntersection(treeA), false);
      assert.equal(core.hasInvalidChoiceIntersection(treeB), false);
      assert.equal(core.hasInvalidChoiceIntersection(treeDisjoint), true);

      // Non-array inputs safely return empty Map without throwing
      for (const bad of [null, undefined, {}, "not-array", 42]) {
        const res = core.collectCcuiChoiceControls(bad);
        assert.equal(res.size, 0);
      }
    }
  } finally {
    harness.cleanup();
  }
});
