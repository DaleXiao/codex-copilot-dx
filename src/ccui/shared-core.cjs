"use strict";
// Shared zero-dependency CCUI core for Node (CJS/ESM createRequire) and browser/VM (globalThis.__ccuiCore).
// Part 1: schema constants, state predicates/cloning/equality/UTF-8 bytes, and exact base-10 decimal & step-grid math.

(function initCcuiCore(root) {
  "use strict";

  // --- 1. Constants & Schema Metadata ---
  const freezeLists = map => Object.freeze(Object.fromEntries(Object.entries(map).map(([k, v]) => [k, Object.freeze(v)])));
  const CCUI_UI_TYPES = Object.freeze([
    "stack", "row", "grid", "heading", "text", "metric", "slider", "input", "textarea", "checkbox", "switch",
    "select", "tabs", "tabPanel", "radio", "button", "chart", "table", "progress", "badge", "divider", "accordion",
    "image", "diagram",
  ]);
  const CCUI_CHART_KINDS = Object.freeze([
    "line", "area", "bar", "stackedBar", "horizontalBar", "pie", "donut", "scatter", "radar", "heatmap", "gauge",
  ]);
  const CCUI_UI_OPERATIONS = Object.freeze([
    "add", "subtract", "multiply", "divide", "min", "max", "round", "clamp",
    "if", "eq", "gt", "gte", "lt", "lte", "and", "or", "not",
  ]);
  const CCUI_UI_FIELDS = freezeLists({
    stack: ["children", "gap", "align", "visible"],
    row: ["children", "gap", "align", "wrap", "visible"],
    grid: ["children", "columns", "gap", "align", "visible"],
    tabPanel: ["children", "key", "value", "gap", "visible"],
    heading: ["text", "level", "tone", "visible"],
    text: ["text", "tone", "visible"],
    metric: ["label", "value", "unit", "tone", "key", "visible"],
    slider: ["label", "key", "min", "max", "step", "value", "unit", "disabled", "visible"],
    input: ["label", "key", "value", "placeholder", "inputType", "min", "max", "step", "disabled", "visible"],
    textarea: ["label", "key", "value", "placeholder", "disabled", "visible"],
    checkbox: ["label", "key", "value", "disabled", "visible"],
    switch: ["label", "key", "value", "disabled", "visible"],
    select: ["label", "key", "value", "options", "disabled", "visible"],
    tabs: ["label", "key", "value", "options", "disabled", "visible"],
    radio: ["label", "key", "value", "options", "disabled", "visible"],
    button: ["label", "action", "variant", "disabled", "visible"],
    chart: ["label", "kind", "labels", "series", "data", "key", "height", "unit", "visible"],
    table: ["label", "columns", "rows", "searchable", "sortable", "visible"],
    progress: ["label", "value", "max", "tone", "visible"],
    badge: ["text", "tone", "visible"],
    divider: ["visible"],
    accordion: ["title", "children", "open", "key", "visible"],
    image: ["src", "asset", "alt", "visible"],
    diagram: ["label", "direction", "nodes", "edges", "visible"],
  });
  const CCUI_UI_TYPE_SET = new Set(CCUI_UI_TYPES);
  const CCUI_CHART_KIND_SET = new Set(CCUI_CHART_KINDS);
  const CCUI_UI_OPERATION_SET = new Set(CCUI_UI_OPERATIONS);
  const CCUI_LAYOUT_TYPES = new Set(["stack", "row", "grid", "tabPanel"]);
  const CCUI_CONTROL_TYPES = new Set(["slider", "input", "textarea", "checkbox", "switch", "select", "tabs", "radio"]);
  const CCUI_CHOICE_CONTROLS = new Set(["select", "tabs", "radio"]);
  const CCUI_INTERACTIVE_CONTROLS = new Set(["slider", "input", "textarea", "checkbox", "switch", "select", "tabs", "radio", "accordion"]);
  const CCUI_TONES = new Set(["muted", "good", "warn", "bad"]);
  const CCUI_VARIANTS = new Set(["primary", "secondary", "ghost"]);
  const CCUI_ALIGNMENTS = new Set(["start", "center", "end", "stretch"]);
  const CCUI_INPUT_TYPES = new Set(["text", "number", "date", "time"]);
  const CCUI_LIMITS = Object.freeze({
    nodes: 96, depth: 8, bytes: 32 * 1024, requestBytes: 768 * 1024,
    stateKeys: 64, text: 1000, value: 1e12, listItems: 48, listItemText: 200, listItemId: 64,
  });
  const CCUI_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
  const CCUI_RESERVED_KEYS = new Set(["constructor", "prototype", "__proto__"]);
  const NUMERIC_STRING_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const MAX_DECIMAL_EXPONENT_SPREAD = 24;

  // --- 2. State Predicates, Cloning, Equality & UTF-8 Bytes ---
  const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const isFiniteNumeric = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= CCUI_LIMITS.value;
  const isBoundedString = (value, max = CCUI_LIMITS.text) => typeof value === "string" && value.length <= max;
  const isCcuiStateKey = value => typeof value === "string" && CCUI_KEY_PATTERN.test(value) && !CCUI_RESERVED_KEYS.has(value.toLowerCase());
  const isScalar = (value, textLimit = CCUI_LIMITS.text) => typeof value === "boolean" || isFiniteNumeric(value) || isBoundedString(value, textLimit);
  const toFiniteNumber = value => typeof value === "number" && Number.isFinite(value) ? value
    : typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : undefined;

  function isBoundedListItem(item) {
    if (typeof item === "boolean" || isFiniteNumeric(item) || isBoundedString(item, CCUI_LIMITS.listItemText)) return true;
    return isPlainObject(item)
      && Object.keys(item).every(k => k === "id" || k === "text" || k === "done")
      && isBoundedString(item.text, CCUI_LIMITS.listItemText)
      && typeof item.done === "boolean"
      && (item.id === undefined || isBoundedString(item.id, CCUI_LIMITS.listItemId));
  }

  function isCcuiStateValue(value, allowLists = false) {
    return isScalar(value)
      || (Boolean(allowLists) && Array.isArray(value) && value.length <= CCUI_LIMITS.listItems && value.every(isBoundedListItem));
  }

  function cloneCcuiStateValue(value) {
    return Array.isArray(value) ? value.map(item => (item && typeof item === "object" ? { ...item } : item)) : value;
  }

  function ccuiStateValueEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (Object.is(x, y)) continue;
      if (!x || !y || typeof x !== "object" || typeof y !== "object" || x.id !== y.id || x.text !== y.text || x.done !== y.done) return false;
    }
    return true;
  }

  function utf8ByteLength(text, limit = Infinity) {
    if (typeof text !== "string") return Infinity;
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
        else bytes += 3;
      } else bytes += 3;
      if (bytes > limit) return bytes;
    }
    return bytes;
  }

  function jsonUtf8ByteLength(value, limit = Infinity) {
    let text;
    try { text = JSON.stringify(value); } catch { return Infinity; }
    return typeof text === "string" ? utf8ByteLength(text, limit) : Infinity;
  }

  // --- 3. Exact Base-10 Decimal & Step-Grid Math ---
  function parseDecimal(value) {
    const [mantissa, expPart] = (Object.is(value, -0) ? "0" : String(value).toLowerCase()).split("e");
    const dot = mantissa.indexOf(".");
    const digits = dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
    return { digits: BigInt(digits), exp: (expPart ? Number(expPart) : 0) - (dot < 0 ? 0 : mantissa.length - dot - 1) };
  }

  function formatDecimal(scaled, scale) {
    if (scaled === 0n) return 0;
    const negative = scaled < 0n, raw = (negative ? -scaled : scaled).toString();
    let text;
    if (scale >= 0) text = raw + "0".repeat(scale);
    else {
      const shift = -scale;
      text = raw.length > shift
        ? `${raw.slice(0, raw.length - shift)}.${raw.slice(raw.length - shift)}`
        : `0.${"0".repeat(shift - raw.length)}${raw}`;
    }
    return Number(negative ? `-${text}` : text);
  }

  const scaleDecimal = (part, minExp) => (part.digits === 0n ? 0n : part.digits * (10n ** BigInt(part.exp - minExp)));
  const floorDiv = (a, b) => { const q = a / b; return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q; };
  const ceilDiv = (a, b) => { const q = a / b; return a % b !== 0n && (a < 0n) === (b < 0n) ? q + 1n : q; };

  function expBounds(parts) {
    let minExp = Infinity, maxExp = -Infinity;
    for (const part of parts) {
      if (part.digits === 0n) continue;
      if (part.exp < minExp) minExp = part.exp;
      if (part.exp > maxExp) maxExp = part.exp;
    }
    if (minExp === Infinity) return { minExp: 0, maxExp: 0, ok: true, empty: true };
    return { minExp, maxExp, ok: Number.isSafeInteger(minExp) && Number.isSafeInteger(maxExp) && maxExp - minExp <= MAX_DECIMAL_EXPONENT_SPREAD, empty: false };
  }

  function decimalPlaces(value) {
    if (!Number.isFinite(value)) return 0;
    const [mantissa, expPart] = String(value).toLowerCase().split("e");
    const dot = mantissa.indexOf(".");
    return Math.max(0, (dot < 0 ? 0 : mantissa.length - dot - 1) - (expPart ? Number(expPart) : 0));
  }

  function multiplyDecimal(a, b) {
    const product = a * b;
    if (!Number.isFinite(product) || product === 0) return product === 0 ? 0 : product;
    const pa = parseDecimal(a), pb = parseDecimal(b), exp = pa.exp + pb.exp;
    if (!Number.isSafeInteger(exp)) return product;
    const exact = formatDecimal(pa.digits * pb.digits, exp);
    return Number.isFinite(exact) ? (exact === 0 ? 0 : exact) : product;
  }

  function parseCcuiNumericValue(value) {
    if (isFiniteNumeric(value)) return { ok: true, empty: false, value: Object.is(value, -0) ? 0 : value };
    if (value === "") return { ok: true, empty: true, value: "" };
    if (typeof value === "string") {
      const t = value.trim();
      if (t !== "" && NUMERIC_STRING_PATTERN.test(t)) {
        const num = Number(t);
        if (isFiniteNumeric(num)) return { ok: true, empty: false, value: Object.is(num, -0) ? 0 : num };
      }
    }
    return { ok: false };
  }

  function createRangeGrid(range) {
    if (!range) return null;
    const { min, max, step } = range;
    if (![min, max, step].every(Number.isFinite) || step <= 0 || min >= max) return null;
    const parts = [min, max, step].map(parseDecimal), bounds = expBounds(parts);
    if (bounds.empty || !bounds.ok) return null;
    const [minS, maxS, stepS] = parts.map(p => scaleDecimal(p, bounds.minExp));
    if (stepS <= 0n || minS >= maxS || stepS > maxS - minS) return null;
    const maxK = (maxS - minS) / stepS, effectiveMaxS = minS + maxK * stepS;
    return {
      min, max, step, minS, maxS, stepS, maxK, minExp: bounds.minExp, maxExp: bounds.maxExp,
      effectiveMax: formatDecimal(effectiveMaxS, bounds.minExp), maxReachable: effectiveMaxS === maxS, decimals: Math.max(0, -bounds.minExp),
    };
  }

  function snapGridIndex(grid, value, requireInBounds) {
    if (requireInBounds && (value < grid.min || value > grid.max)) return null;
    const valPart = parseDecimal(value), valExp = valPart.digits === 0n ? grid.minExp : valPart.exp;
    const commonExp = Math.min(grid.minExp, valExp), highExp = Math.max(grid.maxExp, valExp);
    if (Number.isSafeInteger(commonExp) && Number.isSafeInteger(highExp) && highExp - commonExp <= MAX_DECIMAL_EXPONENT_SPREAD) {
      const factor = 10n ** BigInt(grid.minExp - commonExp);
      const minScaled = grid.minS * factor, maxScaled = grid.maxS * factor, stepScaled = grid.stepS * factor;
      const valScaled = scaleDecimal(valPart, commonExp);
      if (requireInBounds && (valScaled < minScaled || valScaled > maxScaled)) return null;
      if (valScaled <= minScaled) return { k: 0n, exact: valScaled === minScaled };
      const diff = valScaled - minScaled, rem = diff % stepScaled;
      let k = diff / stepScaled + (rem * 2n >= stepScaled ? 1n : 0n);
      if (k > grid.maxK) k = grid.maxK;
      return { k, exact: (minScaled + k * stepScaled) === valScaled };
    }
    if (!requireInBounds) {
      if (value <= grid.min) return { k: 0n, exact: value === grid.min };
      if (value >= grid.max) return { k: grid.maxK, exact: false };
    }
    const rawK = Math.round((value - grid.min) / grid.step);
    if (Number.isFinite(rawK) && Math.abs(rawK) <= Number.MAX_SAFE_INTEGER) {
      let bk = BigInt(rawK);
      if (bk < 0n) bk = 0n;
      if (bk > grid.maxK) bk = grid.maxK;
      return { k: bk, exact: false };
    }
    return null;
  }

  function normalizeControlValue(value, grid, fallbackDecimals = 0) {
    if (!Number.isFinite(value)) return value;
    if (grid) {
      const res = snapGridIndex(grid, value, false);
      if (res !== null) {
        const snapped = formatDecimal(grid.minS + res.k * grid.stepS, grid.minExp);
        if (Number.isFinite(snapped)) return snapped === 0 ? 0 : snapped;
      }
    }
    const decimals = grid ? grid.decimals : fallbackDecimals;
    const normalized = decimals > 0 && decimals <= 100 ? Number(value.toFixed(decimals)) : value;
    return normalized === 0 ? 0 : normalized;
  }

  function alignCcuiRange(min, max, step, value) {
    if (![min, max, step, value].every(isFiniteNumeric)) return null;
    const grid = createRangeGrid({ min, max, step });
    if (!grid || value < min || value > max || !isFiniteNumeric(grid.effectiveMax)) return null;
    const res = snapGridIndex(grid, value, true);
    if (res === null) return null;
    const snapped = formatDecimal(grid.minS + res.k * grid.stepS, grid.minExp);
    if (!isFiniteNumeric(snapped)) return null;
    return { value: snapped, adjustedFrom: res.exact || snapped === value ? null : value, effectiveMax: grid.effectiveMax, maxReachable: grid.maxReachable };
  }

  function snapToStepGrid(min, max, step, value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return value;
    const grid = createRangeGrid({ min, max, step });
    if (!grid) {
      if ([min, max, step].every(v => typeof v === "number" && Number.isFinite(v)) && step > 0 && min < max) {
        const clamped = Math.min(max, Math.max(min, value));
        return clamped === 0 ? 0 : clamped;
      }
      return value;
    }
    return normalizeControlValue(Math.min(grid.max, Math.max(grid.min, value)), grid);
  }

  function numberConstraints(node) {
    const min = toFiniteNumber(node?.min), max = toFiniteNumber(node?.max), step = toFiniteNumber(node?.step);
    return { min, max, step, hasMin: isFiniteNumeric(min), hasMax: isFiniteNumeric(max), hasStep: isFiniteNumeric(step) && step > 0 };
  }

  function snapNumberGrid(gridParts, exp, hasMin, hasMax, k) {
    const baseS = scaleDecimal(gridParts[0], exp), stepS = scaleDecimal(gridParts[1], exp);
    const minS = hasMin ? scaleDecimal(gridParts[2], exp) : null;
    const maxS = hasMax ? scaleDecimal(gridParts[hasMin ? 3 : 2], exp) : null;
    const minK = minS !== null ? ceilDiv(minS - baseS, stepS) : null;
    const maxK = maxS !== null ? floorDiv(maxS - baseS, stepS) : null;
    if (minK !== null && maxK !== null && minK > maxK) return null;
    if (minK !== null && k < minK) k = minK;
    if (maxK !== null && k > maxK) k = maxK;
    let snapped = formatDecimal(baseS + k * stepS, exp);
    if (!isFiniteNumeric(snapped)) {
      const altK = k > 0n ? k - 1n : k + 1n;
      if ((minK === null || altK >= minK) && (maxK === null || altK <= maxK)) snapped = formatDecimal(baseS + altK * stepS, exp);
    }
    return isFiniteNumeric(snapped) ? (snapped === 0 ? 0 : snapped) : null;
  }

  function alignCcuiNumberInput(node, value) {
    if (!isFiniteNumeric(value)) return value;
    const { min, max, step, hasMin, hasMax, hasStep } = numberConstraints(node);
    if (!hasMin && !hasMax && !hasStep) return value === 0 ? 0 : value;
    if (hasMin && hasMax && min > max) return value;
    let clamped = hasMin && value < min ? min : value;
    if (hasMax && clamped > max) clamped = max;
    if (clamped === 0) clamped = 0;
    if (!hasStep) return clamped;
    const base = hasMin ? min : 0;
    const rawParts = [clamped, base, step, ...(hasMin ? [min] : []), ...(hasMax ? [max] : [])].map(parseDecimal);
    const gridParts = rawParts.slice(1), allBounds = expBounds(rawParts);
    if (allBounds.ok) {
      const exp = allBounds.minExp;
      const valS = scaleDecimal(rawParts[0], exp), baseS = scaleDecimal(gridParts[0], exp), stepS = scaleDecimal(gridParts[1], exp);
      const snapped = snapNumberGrid(gridParts, exp, hasMin, hasMax, floorDiv((valS - baseS) * 2n + stepS, stepS * 2n));
      if (snapped !== null) return snapped;
    } else {
      const gridBounds = expBounds(gridParts), rawK = Math.round((clamped - base) / step);
      if (gridBounds.ok && Number.isFinite(rawK) && Math.abs(rawK) <= Number.MAX_SAFE_INTEGER) {
        const snapped = snapNumberGrid(gridParts, gridBounds.minExp, hasMin, hasMax, BigInt(rawK));
        if (snapped !== null) return snapped;
      }
    }
    return clamped;
  }

  function validateNumberInput(node, value) {
    if (!isFiniteNumeric(value)) return false;
    const { min, max, step, hasMin, hasMax, hasStep } = numberConstraints(node);
    if ((hasMin && hasMax && min > max) || (hasMin && value < min) || (hasMax && value > max)) return false;
    if (!hasStep) return true;
    const base = hasMin ? min : 0, parts = [value, base, step].map(parseDecimal), bounds = expBounds(parts);
    if (bounds.empty) return true;
    if (bounds.ok) return (scaleDecimal(parts[0], bounds.minExp) - scaleDecimal(parts[1], bounds.minExp)) % scaleDecimal(parts[2], bounds.minExp) === 0n;
    const gridBounds = expBounds(parts.slice(1));
    if (parts[0].digits !== 0n && parts[0].exp < gridBounds.minExp) return false;
    const diff = (value - base) / step;
    return Number.isFinite(diff) && Math.abs(diff - Math.round(diff)) <= 1e-9;
  }

  const api = Object.freeze({
    CCUI_UI_TYPES, CCUI_CHART_KINDS, CCUI_UI_OPERATIONS, CCUI_UI_FIELDS,
    CCUI_UI_TYPE_SET, CCUI_CHART_KIND_SET, CCUI_UI_OPERATION_SET,
    CCUI_LAYOUT_TYPES, CCUI_CONTROL_TYPES, CCUI_CHOICE_CONTROLS, CCUI_INTERACTIVE_CONTROLS,
    CCUI_TONES, CCUI_VARIANTS, CCUI_ALIGNMENTS, CCUI_INPUT_TYPES, CCUI_LIMITS, CCUI_KEY_PATTERN, CCUI_RESERVED_KEYS,
    MAX_DECIMAL_EXPONENT_SPREAD, parseDecimal, formatDecimal, floorDiv, ceilDiv, decimalPlaces, multiplyDecimal,
    createRangeGrid, normalizeControlValue, alignCcuiRange, alignCcuiNumberInput, validateNumberInput, parseCcuiNumericValue, snapToStepGrid,
    isCcuiStateKey, isPlainObject, isFiniteNumeric, isBoundedString, toFiniteNumber, isScalar,
    isBoundedListItem, isCcuiStateValue, cloneCcuiStateValue, ccuiStateValueEqual, utf8ByteLength, jsonUtf8ByteLength,
  });

  if (typeof module === "object" && module && module.exports) module.exports = api;
  root.__ccuiCore = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
