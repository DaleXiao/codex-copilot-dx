"use strict";
// Shared zero-dependency CCUI core for Node (CJS/ESM createRequire) and browser/VM (globalThis.__ccuiCore).
// Schema constants, state predicates/cloning/equality/UTF-8 bytes, exact decimal/step-grid math,
// unified JSON UI validation/patching, expression evaluation, choice reconciliation, and state normalization.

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

  function addDecimal(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return a + b;
    if (a === 0) return Object.is(b, -0) ? 0 : b;
    if (b === 0) return Object.is(a, -0) ? 0 : a;
    const pa = parseDecimal(a), pb = parseDecimal(b);
    const bounds = expBounds([pa, pb]);
    if (!bounds.ok) return a + b;
    const sum = formatDecimal(scaleDecimal(pa, bounds.minExp) + scaleDecimal(pb, bounds.minExp), bounds.minExp);
    return Number.isFinite(sum) ? (sum === 0 ? 0 : sum) : a + b;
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

  function alignWithGrid(grid, value) {
    if (!grid || !isFiniteNumeric(value) || value < grid.min || value > grid.max || !isFiniteNumeric(grid.effectiveMax)) return null;
    const res = snapGridIndex(grid, value, true);
    if (res === null) return null;
    const snapped = formatDecimal(grid.minS + res.k * grid.stepS, grid.minExp);
    if (!isFiniteNumeric(snapped)) return null;
    return { value: snapped, adjustedFrom: res.exact || snapped === value ? null : value, effectiveMax: grid.effectiveMax, maxReachable: grid.maxReachable };
  }

  function alignCcuiRange(min, max, step, value) {
    if (![min, max, step, value].every(isFiniteNumeric)) return null;
    return alignWithGrid(createRangeGrid({ min, max, step }), value);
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

  // --- 4. Choice & Tree Indexing (WeakMap-cached) ---
  const isStateMap = value => Object.prototype.toString.call(value) === "[object Map]";
  const stateHas = (state, k) => (isStateMap(state) ? state.has(k) : Boolean(state && Object.hasOwn(state, k)));
  const stateGet = (state, k) => (isStateMap(state) ? state.get(k) : state[k]);
  const nodeInputType = node => node?.inputType ?? node?.input_type ?? node?.kind ?? node?.format;
  const controlKey = node => (isCcuiStateKey(node?.key) ? node.key : isCcuiStateKey(node?.id) ? node.id : null);
  const treeIndexCache = new WeakMap();
  const EMPTY_CHOICE_MAP = new Map();
  const EMPTY_KEY_SET = new Set();

  function choiceOptionValue(item) {
    if (typeof item === "string") return { ok: true, value: item };
    if (isPlainObject(item) && (isBoundedString(item.value, 100) || isFiniteNumeric(item.value) || typeof item.value === "boolean")) return { ok: true, value: item.value };
    return { ok: false };
  }

  function indexCcuiTree(nodes) {
    if (!Array.isArray(nodes)) return null;
    let cached = treeIndexCache.get(nodes);
    if (cached) return cached;
    const choicesByKey = new Map(), numerics = new Map(), interactiveKeys = new Set(), derivedExpr = new Map(), derivedFallback = new Map();
    const pushMap = (map, k, entry) => { let list = map.get(k); if (!list) { list = []; map.set(k, list); } list.push(entry); };
    function visit(node) {
      if (!node || typeof node !== "object") return;
      const type = node.type;
      const isInteractive = CCUI_INTERACTIVE_CONTROLS.has(type);
      const name = isInteractive ? controlKey(node) : null;
      if (name) interactiveKeys.add(name);
      else if (type === "chart" && isCcuiStateKey(node.key)) interactiveKeys.add(node.key);
      if (type === "slider" || (type === "input" && nodeInputType(node) === "number")) {
        if (name) {
          pushMap(numerics, name, type === "slider"
            ? { kind: "slider", node, grid: createRangeGrid(node) }
            : { kind: "number", node });
        }
      } else if (CCUI_CHOICE_CONTROLS.has(type) && Array.isArray(node.options) && node.options.length > 0) {
        const opts = name ? node.options.map(choiceOptionValue).filter(p => p.ok).map(p => p.value) : [];
        if (opts.length) pushMap(choicesByKey, name, { node, opts });
      } else if (type === "button" && isPlainObject(node.action)) {
        if (isPlainObject(node.action.set)) for (const key of Object.keys(node.action.set)) if (isCcuiStateKey(key)) interactiveKeys.add(key);
        if (isCcuiStateKey(node.action.toggle)) interactiveKeys.add(node.action.toggle);
      }
      if (isPlainObject(node.value)) {
        if (isInteractive) {
          if (name && !derivedExpr.has(name)) derivedExpr.set(name, node.value);
        } else if (type !== "tabPanel" && typeof node.key === "string" && !derivedFallback.has(node.key)) {
          derivedFallback.set(node.key, node.value);
        }
      }
      if (Array.isArray(node.children)) node.children.forEach(visit);
    }
    nodes.forEach(visit);
    const choices = new Map();
    for (const [name, list] of choicesByKey) {
      choices.set(name, { list, allowed: list[0].opts.filter(val => list.every(item => item.opts.some(o => o === val))) });
    }
    cached = { choices, numerics, interactiveKeys, derivedExpr, derivedFallback };
    treeIndexCache.set(nodes, cached);
    return cached;
  }

  const collectCcuiChoiceControls = nodes => indexCcuiTree(nodes)?.choices ?? EMPTY_CHOICE_MAP;
  const hasInvalidChoiceIntersection = nodes => { for (const { allowed } of collectCcuiChoiceControls(nodes).values()) if (!allowed.length) return true; return false; };

  function collectCcuiUiKeys(nodes, state) {
    const keys = new Set();
    const addKey = k => { if (isCcuiStateKey(k)) keys.add(k); };
    function walkExpr(value, depth = 0) {
      if (depth > 16 || !value || typeof value !== "object") return;
      if (Array.isArray(value)) { for (const item of value) walkExpr(item, depth + 1); return; }
      if (Object.keys(value).length === 1) addKey(value.ref);
      if (Array.isArray(value.args)) for (const item of value.args) walkExpr(item, depth + 1);
    }
    function visit(item) {
      if (!item || typeof item !== "object") return;
      addKey(item.key);
      if (item.type === "accordion" && !item.key) addKey(item.id);
      for (const prop of ["text", "value", "disabled", "visible"]) walkExpr(item[prop]);
      if (isPlainObject(item.action?.set)) for (const [k, v] of Object.entries(item.action.set)) { addKey(k); walkExpr(v); }
      addKey(item.action?.toggle);
      walkExpr(item.action?.message);
      if (Array.isArray(item.series)) for (const s of item.series) if (Array.isArray(s?.values)) for (const v of s.values) walkExpr(v);
      if (Array.isArray(item.data)) for (const d of item.data) walkExpr(d?.value);
      if (Array.isArray(item.rows)) for (const r of item.rows) if (isPlainObject(r)) for (const v of Object.values(r)) walkExpr(v);
      if (Array.isArray(item.children)) item.children.forEach(visit);
    }
    if (Array.isArray(nodes)) nodes.forEach(visit);
    if (isStateMap(state)) for (const k of state.keys()) addKey(k);
    else if (isPlainObject(state)) for (const k of Object.keys(state)) addKey(k);
    return keys;
  }

  const interactiveCcuiUiKeys = nodes => indexCcuiTree(nodes)?.interactiveKeys ?? EMPTY_KEY_SET;

  // --- 5. Unified JSON UI Validation & Patching ---
  const fail = message => { throw Error(message); };
  const validateText = (value, name, limit = CCUI_LIMITS.text) => (isBoundedString(value, limit) ? value : fail(`CCUI ${name} must be text of at most ${limit} characters.`));
  const validateFinite = (value, name) => (isFiniteNumeric(value) ? value : fail(`CCUI ${name} must be a finite number within ±1e12.`));
  const validateRef = (value, keys) => {
    if (!isCcuiStateKey(value)) fail("CCUI state keys must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,63} and cannot be reserved names.");
    keys?.add(value);
    return value;
  };
  const TEXT_FIELD_LIMITS = [["label", 100], ["title", 100], ["alt", 200], ["placeholder", 200], ["unit", 32], ["asset", 512]];
  const ENUM_FIELDS = [
    ["inputType", CCUI_INPUT_TYPES, "CCUI input type is invalid."],
    ["kind", CCUI_CHART_KIND_SET, "CCUI chart kind is invalid."],
    ["variant", CCUI_VARIANTS, "CCUI button variant is invalid."],
    ["tone", CCUI_TONES, "CCUI tone is invalid."],
    ["align", CCUI_ALIGNMENTS, "CCUI alignment is invalid."],
  ];

  function validateListItem(item) {
    if (!isBoundedListItem(item)) fail("CCUI state list items must be bounded scalars or checklist entries.");
    return isPlainObject(item) ? (item.id !== undefined ? { id: item.id, text: item.text, done: item.done } : { text: item.text, done: item.done }) : item;
  }

  function validateExpression(value, keys, depth = 0) {
    if (depth > CCUI_LIMITS.depth) fail("CCUI expressions are too deep.");
    if (isScalar(value) || value === null) return value;
    if (!isPlainObject(value)) fail("CCUI values must be text, numbers, booleans, state references, or safe expressions.");
    const names = Object.keys(value);
    if (names.length === 1 && names[0] === "ref") return { ref: validateRef(value.ref, keys) };
    if (names.length !== 2 || !names.includes("op") || !names.includes("args") || !CCUI_UI_OPERATION_SET.has(value.op)
      || !Array.isArray(value.args) || value.args.length > 8) fail("CCUI expression is not supported.");
    const count = value.args.length;
    if (value.op === "not" && count !== 1 || value.op === "round" && (count < 1 || count > 2)
      || ["subtract", "divide", "eq", "gt", "gte", "lt", "lte"].includes(value.op) && count !== 2
      || (value.op === "clamp" || value.op === "if") && count !== 3
      || ["add", "multiply", "min", "max", "and", "or"].includes(value.op) && count < 2) fail("CCUI expression has invalid arguments.");
    return { op: value.op, args: value.args.map(item => validateExpression(item, keys, depth + 1)) };
  }

  function validateOptions(value) {
    if (!Array.isArray(value) || !value.length || value.length > 32) fail("CCUI choices must contain 1–32 options.");
    const seen = new Set();
    return value.map(item => {
      const entry = typeof item === "string" ? { label: item, value: item } : item;
      if (!isPlainObject(entry) || Object.keys(entry).some(n => n !== "label" && n !== "value")
        || !isBoundedString(entry.label, 100) || !entry.label.trim()
        || !(isBoundedString(entry.value, 100) || isFiniteNumeric(entry.value) || typeof entry.value === "boolean")) fail("CCUI choice has invalid fields.");
      const id = String(entry.value);
      if (seen.has(id)) fail("CCUI choices must have distinct values.");
      seen.add(id);
      return { label: entry.label, value: entry.value };
    });
  }

  function validateAction(value, keys) {
    if (!isPlainObject(value) || !Object.keys(value).length || Object.keys(value).some(n => !["set", "toggle", "share", "message"].includes(n))) fail("CCUI action is invalid.");
    const result = {};
    if (value.set !== undefined) {
      if (!isPlainObject(value.set) || Object.keys(value.set).length > CCUI_LIMITS.stateKeys) fail("CCUI action state is invalid.");
      result.set = Object.create(null);
      for (const [name, item] of Object.entries(value.set)) result.set[validateRef(name, keys)] = validateExpression(item, keys);
    }
    if (value.toggle !== undefined) result.toggle = validateRef(value.toggle, keys);
    if (value.share !== undefined) { if (typeof value.share !== "boolean") fail("CCUI share action must be boolean."); result.share = value.share; }
    if (value.message !== undefined) result.message = typeof value.message === "string" ? validateText(value.message, "action message", 500) : validateExpression(value.message, keys);
    return result;
  }

  function validateSeries(value, keys) {
    if (!Array.isArray(value) || value.length > 8) fail("CCUI chart series must contain at most 8 series.");
    return value.map(item => {
      if (!isPlainObject(item) || Object.keys(item).some(n => n !== "label" && n !== "values")
        || !isBoundedString(item.label, 100) || !Array.isArray(item.values) || item.values.length > 64) fail("CCUI chart series is invalid.");
      return { label: item.label, values: item.values.map(entry => validateExpression(entry, keys)) };
    });
  }

  function validateColumns(value) {
    if (!Array.isArray(value) || !value.length || value.length > 12) fail("CCUI tables need 1–12 columns.");
    const seen = new Set();
    return value.map(item => {
      if (!isPlainObject(item) || Object.keys(item).some(n => n !== "key" && n !== "label")
        || !isCcuiStateKey(item.key) || !isBoundedString(item.label, 100)) fail("CCUI table column is invalid.");
      if (seen.has(item.key)) fail("CCUI table columns must be distinct.");
      seen.add(item.key);
      return { key: item.key, label: item.label };
    });
  }

  function validateRows(value, cols, keys) {
    if (!Array.isArray(value) || value.length > 64) fail("CCUI tables allow at most 64 rows.");
    return value.map(item => {
      if (!isPlainObject(item) || Object.keys(item).length > cols.length) fail("CCUI table row is invalid.");
      const output = Object.create(null);
      for (const [name, entry] of Object.entries(item)) {
        if (!cols.some(col => col.key === name)) fail("CCUI table row names must match a column.");
        output[name] = validateExpression(entry, keys);
      }
      return output;
    });
  }

  function validateDiagramNodes(value) {
    if (!Array.isArray(value) || value.length > 32) fail("CCUI diagrams allow at most 32 nodes.");
    const seen = new Set();
    return value.map(item => {
      if (!isPlainObject(item) || Object.keys(item).some(n => !["id", "label", "subtitle", "group", "tone", "x", "y"].includes(n))
        || !isCcuiStateKey(item.id) || !isBoundedString(item.label, 100)
        || (item.subtitle !== undefined && !isBoundedString(item.subtitle, 100))
        || (item.group !== undefined && !isBoundedString(item.group, 64))
        || (item.tone !== undefined && !CCUI_TONES.has(item.tone))
        || (item.x !== undefined && (!isFiniteNumeric(item.x) || item.x < 0 || item.x > 1000))
        || (item.y !== undefined && (!isFiniteNumeric(item.y) || item.y < 0 || item.y > 1000))
        || (item.x !== undefined) !== (item.y !== undefined)) fail("CCUI diagram node is invalid.");
      if (seen.has(item.id)) fail("CCUI diagram node IDs must be distinct.");
      seen.add(item.id);
      return {
        id: item.id, label: item.label,
        ...(item.subtitle !== undefined ? { subtitle: item.subtitle } : {}),
        ...(item.group !== undefined ? { group: item.group } : {}),
        ...(item.tone !== undefined ? { tone: item.tone } : {}),
        ...(item.x !== undefined ? { x: item.x, y: item.y } : {}),
      };
    });
  }

  function validateDiagramEdges(value, nodes) {
    if (!Array.isArray(value) || value.length > 64) fail("CCUI diagrams allow at most 64 edges.");
    const ids = new Set(nodes.map(item => item.id));
    return value.map(item => {
      if (!isPlainObject(item) || Object.keys(item).some(n => !["from", "to", "label"].includes(n))
        || !ids.has(item.from) || !ids.has(item.to)
        || (item.label !== undefined && !isBoundedString(item.label, 100))) fail("CCUI diagram edge is invalid.");
      return { from: item.from, to: item.to, ...(item.label !== undefined ? { label: item.label } : {}) };
    });
  }

  function isValidCcuiDiagram(node) {
    if (!isPlainObject(node) || (node.label !== undefined && !isBoundedString(node.label, 100))
      || (node.direction !== undefined && node.direction !== "LR" && node.direction !== "TB")
      || node.nodes === undefined) return false;
    try {
      const parsed = validateDiagramNodes(node.nodes);
      if (node.edges !== undefined) validateDiagramEdges(node.edges, parsed);
      return true;
    } catch { return false; }
  }

  function validateCcuiUi(value, { allowEmptyAssetIds = null } = {}) {
    if (!Array.isArray(value) || value.length > CCUI_LIMITS.nodes || jsonUtf8ByteLength(value, CCUI_LIMITS.bytes) > CCUI_LIMITS.bytes) {
      fail("CCUI interface exceeds its node or byte limit.");
    }
    const ids = new Set(), keys = new Set();
    let count = 0;
    function validateNode(item, depth) {
      if (!isPlainObject(item) || depth > CCUI_LIMITS.depth || ++count > CCUI_LIMITS.nodes) fail("CCUI interface is too deep or has too many nodes.");
      if (!isCcuiStateKey(item.id) || !CCUI_UI_TYPE_SET.has(item.type)) fail("CCUI node needs a unique ID and a supported type.");
      if (ids.has(item.id)) fail("CCUI node IDs must be unique.");
      ids.add(item.id);
      if (Object.keys(item).some(n => n !== "id" && n !== "type" && !CCUI_UI_FIELDS[item.type].includes(n))) fail(`CCUI ${item.type} contains an unsupported field.`);
      const next = { id: item.id, type: item.type };
      if (item.key !== undefined) {
        if (!CCUI_CONTROL_TYPES.has(item.type) && !["chart", "metric", "accordion", "tabPanel"].includes(item.type)) fail("CCUI key is only valid on a control, metric, chart, tabPanel, or accordion.");
        next.key = validateRef(item.key, keys);
      } else if (item.type === "accordion") validateRef(item.id, keys);
      if (item.children !== undefined) {
        if (!Array.isArray(item.children)) fail("CCUI children must be an array.");
        next.children = item.children.map(child => validateNode(child, depth + 1));
      }
      for (const [f, lim] of TEXT_FIELD_LIMITS) if (item[f] !== undefined) next[f] = validateText(item[f], f, lim);
      for (const f of ["text", "value", "disabled", "visible"]) if (item[f] !== undefined) next[f] = validateExpression(item[f], keys);
      if (item.direction !== undefined) next.direction = item.direction === "LR" || item.direction === "TB" ? item.direction : fail("CCUI diagram direction must be LR or TB.");
      for (const f of ["searchable", "sortable", "wrap", "open"]) if (item[f] !== undefined) next[f] = typeof item[f] === "boolean" ? item[f] : fail(`CCUI ${f} must be boolean.`);
      for (const f of ["min", "max", "step", "height", "gap"]) if (item[f] !== undefined) next[f] = validateFinite(item[f], f);
      if (item.step !== undefined && item.step <= 0) fail("CCUI step must be positive.");
      if (item.min !== undefined && item.max !== undefined && item.min >= item.max) fail("CCUI min must be smaller than max.");
      if (item.height !== undefined && (item.height < 100 || item.height > 400)) fail("CCUI chart height must be 100–400.");
      if (item.gap !== undefined && (item.gap < 0 || item.gap > 32)) fail("CCUI gap must be 0–32.");
      for (const [f, set, msg] of ENUM_FIELDS) if (item[f] !== undefined) next[f] = set.has(item[f]) ? item[f] : fail(msg);
      if (item.level !== undefined) next.level = [1, 2, 3].includes(item.level) ? item.level : fail("CCUI heading level must be 1–3.");
      if (item.columns !== undefined) {
        if (item.type === "table") next.columns = validateColumns(item.columns);
        else if (item.type === "grid" && Number.isInteger(item.columns) && item.columns >= 1 && item.columns <= 4) next.columns = item.columns;
        else fail("CCUI columns are invalid for this node.");
      }
      if (item.options !== undefined) next.options = validateOptions(item.options);
      if (item.action !== undefined) next.action = validateAction(item.action, keys);
      if (item.labels !== undefined) {
        if (!Array.isArray(item.labels) || item.labels.length > 64 || item.labels.some(e => !isBoundedString(e, 100))) fail("CCUI chart labels are invalid.");
        next.labels = item.labels.slice();
      }
      if (item.series !== undefined) next.series = validateSeries(item.series, keys);
      if (item.data !== undefined) {
        if (!Array.isArray(item.data) || item.data.length > 64) fail("CCUI chart data is invalid.");
        next.data = item.data.map(entry => {
          if (!isPlainObject(entry) || Object.keys(entry).some(n => n !== "label" && n !== "value") || !isBoundedString(entry.label, 100)) fail("CCUI chart datum is invalid.");
          return { label: entry.label, value: validateExpression(entry.value, keys) };
        });
      }
      if (item.rows !== undefined) { if (!next.columns) fail("CCUI table rows require columns."); next.rows = validateRows(item.rows, next.columns, keys); }
      if (item.nodes !== undefined) next.nodes = validateDiagramNodes(item.nodes);
      if (item.edges !== undefined) { if (!next.nodes) fail("CCUI diagram edges require nodes."); next.edges = validateDiagramEdges(item.edges, next.nodes); }
      if (item.src !== undefined) {
        if (!isBoundedString(item.src, CCUI_LIMITS.bytes) || !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(item.src)) fail("CCUI images must be embedded PNG, JPEG, WebP, or GIF data.");
        next.src = item.src;
      }
      if (CCUI_LAYOUT_TYPES.has(item.type) && !Array.isArray(item.children)) fail("CCUI layout needs children.");
      if (CCUI_CONTROL_TYPES.has(item.type) && (!isCcuiStateKey(item.key) || item.label === undefined)) fail("CCUI controls require a key and label.");
      if (item.type === "slider") {
        if (item.min === undefined || item.max === undefined || item.step === undefined) fail("CCUI sliders require min, max, and step.");
        let initial = item.min;
        const hasLiteralValue = item.value !== undefined && !isPlainObject(item.value);
        if (hasLiteralValue) {
          const parsed = parseCcuiNumericValue(item.value);
          if (!parsed.ok || parsed.empty) fail("CCUI slider value must be a finite number.");
          initial = Math.min(item.max, Math.max(item.min, parsed.value));
        }
        const aligned = alignCcuiRange(item.min, item.max, item.step, initial);
        if (!aligned) fail("CCUI slider has an invalid step grid.");
        if (hasLiteralValue) next.value = aligned.value;
        next.max = aligned.effectiveMax;
      }
      if (item.type === "input" && item.inputType === "number" && item.value !== undefined && !isPlainObject(item.value)) {
        const parsed = parseCcuiNumericValue(item.value);
        if (!parsed.ok) fail("CCUI number input value must be a finite number or empty string.");
        next.value = parsed.empty ? "" : alignCcuiNumberInput(next, parsed.value);
      }
      if (CCUI_CHOICE_CONTROLS.has(item.type) && !next.options) fail("CCUI choices require options.");
      if (item.type === "button" && !next.label) fail("CCUI buttons require a label.");
      if (item.type === "chart" && !next.series && !next.data) fail("CCUI charts require series or data.");
      if (item.type === "table" && !next.columns) fail("CCUI tables require columns.");
      if (item.type === "image" && !next.src && !next.asset && !(next.asset === "" && allowEmptyAssetIds?.has(next.id))) fail("CCUI images require embedded data or an asset reference.");
      if (item.type === "diagram" && !next.nodes) fail("CCUI diagrams require nodes.");
      return next;
    }
    const nodes = value.map(item => validateNode(item, 1));
    if (keys.size > CCUI_LIMITS.stateKeys) fail("CCUI interface references more than 64 state keys.");
    const { choices, numerics } = indexCcuiTree(nodes);
    if (numerics.size) {
      function validateActionSets(item) {
        if (item.action?.set) {
          for (const [targetKey, entry] of Object.entries(item.action.set)) {
            const list = numerics.get(targetKey);
            if (!list || isPlainObject(entry)) continue;
            const kind = list.some(c => c.kind === "slider") ? "slider" : "number";
            const parsed = parseCcuiNumericValue(entry);
            if (kind === "slider" && (!parsed.ok || parsed.empty)) fail(`CCUI action state key ${targetKey} requires a finite number.`);
            if (kind === "number" && !parsed.ok) fail(`CCUI action state key ${targetKey} requires a finite number or empty string.`);
          }
        }
        if (Array.isArray(item.children)) item.children.forEach(validateActionSets);
      }
      nodes.forEach(validateActionSets);
    }
    for (const [name, { allowed }] of choices) if (!allowed.length) fail(`CCUI choice controls sharing key ${name} must have at least one common option.`);
    return { nodes, keys };
  }

  function validateCcuiState(value, allowed, { allowLists = false } = {}) {
    if (value === undefined) return undefined;
    if (!isPlainObject(value) || Object.keys(value).length > CCUI_LIMITS.stateKeys) fail("CCUI state must contain at most 64 named values.");
    const keys = new Set(), output = Object.create(null);
    for (const [name, item] of Object.entries(value)) {
      validateRef(name, keys);
      if (isScalar(item)) output[name] = item;
      else if (allowLists && Array.isArray(item) && item.length <= CCUI_LIMITS.listItems) output[name] = item.map(validateListItem);
      else fail("CCUI state value must be text, a finite number, a boolean, or a bounded list.");
    }
    if (allowLists && jsonUtf8ByteLength(output, CCUI_LIMITS.bytes) > CCUI_LIMITS.bytes) fail("CCUI state exceeds its byte limit.");
    if (allowed) for (const name of keys) if (!allowed.has(name)) fail(`CCUI state key ${name} is not declared by this panel.`);
    return output;
  }

  function applyCcuiUiPatch(nodes, patch) {
    if (!isPlainObject(patch) || Object.keys(patch).some(n => n !== "id" && n !== "set")
      || !isCcuiStateKey(patch.id) || !isPlainObject(patch.set) || !Object.keys(patch.set).length) fail("CCUI patch must name a node and provide fields.");
    let found = false;
    const allowEmptyAssetIds = new Set();
    function collectStripped(item) {
      if (!item || typeof item !== "object") return;
      if (item.type === "image" && item.asset === "") allowEmptyAssetIds.add(item.id);
      if (Array.isArray(item.children)) item.children.forEach(collectStripped);
    }
    function visit(node) {
      if (node.type === "image" && node.asset === "" && !(node.id === patch.id && Object.hasOwn(patch.set, "asset"))) {
        allowEmptyAssetIds.add(node.id);
      }
      if (node.id === patch.id) {
        found = true;
        if (patch.set.id !== undefined && patch.set.id !== node.id || patch.set.type !== undefined && patch.set.type !== node.type) fail("CCUI patches cannot change node IDs or types.");
        if (!Object.hasOwn(patch.set, "children") && Array.isArray(node.children)) node.children.forEach(collectStripped);
        return { ...node, ...patch.set };
      }
      return node.children ? { ...node, children: node.children.map(visit) } : node;
    }
    const next = nodes.map(visit);
    if (!found) fail("CCUI patch node does not exist.");
    return validateCcuiUi(next, allowEmptyAssetIds.size ? { allowEmptyAssetIds } : undefined);
  }

  function isValidCcuiUi(nodes, { allowEmpty = true } = {}) {
    if (!Array.isArray(nodes)) return false;
    if (!nodes.length) return Boolean(allowEmpty);
    try { validateCcuiUi(nodes); return true; } catch { return false; }
  }

  // --- 6. Unified Expression Evaluation (Map or plain object state) ---
  function derivedCcuiValue(name, state, nodes, depth = 0, seen = null) {
    if (depth > CCUI_LIMITS.depth || !Array.isArray(nodes) || stateHas(state, name) || seen?.has(name)) return undefined;
    const idx = indexCcuiTree(nodes);
    const target = idx?.derivedExpr.get(name) ?? idx?.derivedFallback.get(name);
    if (!target) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    const raw = evaluateCcuiExpression(target, state, nodes, depth + 1, nextSeen);
    if (!isScalar(raw)) return undefined;
    const norm = tryNormalizeCcuiStateValue(name, raw, nodes, null);
    return norm.ok ? norm.value : undefined;
  }

  function evaluateCcuiExpression(expr, state, nodes, depth = 0, seen = null) {
    if (depth > CCUI_LIMITS.depth || expr === null || typeof expr !== "object") {
      return (typeof expr === "string" && expr.length <= 300000) || typeof expr === "boolean" || (typeof expr === "number" && Number.isFinite(expr)) ? expr : undefined;
    }
    if (Array.isArray(expr)) return undefined;
    if (typeof expr.ref === "string") {
      if (!isCcuiStateKey(expr.ref)) return undefined;
      return stateHas(state, expr.ref) ? stateGet(state, expr.ref) : derivedCcuiValue(expr.ref, state, nodes, depth, seen);
    }
    if (!CCUI_UI_OPERATION_SET.has(expr.op) || !Array.isArray(expr.args) || expr.args.length > 12) return undefined;
    const args = expr.args.map(item => evaluateCcuiExpression(item, state, nodes, depth + 1, seen));
    if (expr.op === "if") return args[0] ? args[1] : args[2];
    if (expr.op === "and") return args.every(Boolean);
    if (expr.op === "or") return args.some(Boolean);
    if (expr.op === "not") return !args[0];
    if (expr.op === "eq") return args[0] === args[1];
    if (expr.op === "gt" || expr.op === "gte" || expr.op === "lt" || expr.op === "lte") {
      const a = toFiniteNumber(args[0]), b = toFiniteNumber(args[1]);
      if (a === undefined || b === undefined) return false;
      return expr.op === "gt" ? a > b : expr.op === "gte" ? a >= b : expr.op === "lt" ? a < b : a <= b;
    }
    const numbers = args.map(toFiniteNumber);
    if (!numbers.length || numbers.some(item => item === undefined)) return undefined;
    let result;
    if (expr.op === "add") result = numbers.reduce((s, x) => s + x, 0);
    else if (expr.op === "subtract") result = numbers.slice(1).reduce((s, x) => s - x, numbers[0]);
    else if (expr.op === "multiply") result = numbers.reduce((p, x) => p * x, 1);
    else if (expr.op === "divide") result = numbers.slice(1).reduce((q, x) => q / x, numbers[0]);
    else if (expr.op === "min") result = Math.min(...numbers);
    else if (expr.op === "max") result = Math.max(...numbers);
    else if (expr.op === "round") result = Number(numbers[0].toFixed(Math.min(12, Math.max(0, numbers[1] || 0))));
    else if (expr.op === "clamp") result = Math.min(Math.max(numbers[0], numbers[1] ?? -Infinity), numbers[2] ?? Infinity);
    return Number.isFinite(result) ? result : undefined;
  }

  // --- 7. Unified Choice Reconciliation, Normalization & Defaults ---
  function applyRangeSpec(spec, value, cachedGrid) {
    const parsed = parseCcuiNumericValue(value);
    if (!parsed.ok || parsed.empty) return { ok: false, reason: "slider" };
    if (isFiniteNumeric(spec.min) && isFiniteNumeric(spec.max) && isFiniteNumeric(spec.step) && spec.min < spec.max && spec.step > 0) {
      const clamped = Math.min(spec.max, Math.max(spec.min, parsed.value));
      const grid = cachedGrid !== undefined ? cachedGrid : createRangeGrid(spec);
      const aligned = alignWithGrid(grid, clamped);
      return { ok: true, value: aligned ? aligned.value : (clamped === 0 ? 0 : clamped) };
    }
    return { ok: true, value: parsed.value };
  }

  const throwNormalizeError = (name, reason) => fail(
    reason === "slider" ? `CCUI state key ${name} requires a finite number.`
      : reason === "number" ? `CCUI state key ${name} requires a finite number or empty string.`
        : `CCUI state key ${name} must match one of the available options.`
  );

  function tryNormalizeCcuiStateValue(key, value, nodes = null, ranges = null, dynamicRanges = null) {
    let normalized = value;
    const idx = indexCcuiTree(nodes);
    if (idx) {
      for (const { kind, node, grid } of idx.numerics.get(key) || []) {
        if (kind === "slider") {
          const res = applyRangeSpec(node, normalized, grid);
          if (!res.ok) return res;
          normalized = res.value;
        } else {
          const parsed = parseCcuiNumericValue(normalized);
          if (!parsed.ok) return { ok: false, reason: "number" };
          normalized = parsed.empty ? "" : alignCcuiNumberInput(node, parsed.value);
        }
      }
      const choice = idx.choices.get(key);
      if (choice) {
        const matchedIndex = choice.allowed.findIndex(val => val === normalized);
        if (matchedIndex < 0) return { ok: false, reason: "choice" };
        normalized = choice.allowed[matchedIndex];
      }
    }
    for (const source of [ranges, dynamicRanges]) {
      if (!source) continue;
      const specs = Array.isArray(source) ? source.filter(r => r?.key === key)
        : isStateMap(source) ? (source.has(key) ? [source.get(key)] : [])
          : isPlainObject(source) ? [source] : [];
      for (const spec of specs) {
        const res = applyRangeSpec(spec, normalized);
        if (!res.ok) return res;
        normalized = res.value;
      }
    }
    return { ok: true, value: normalized };
  }

  function normalizeCcuiState(nodes, state) {
    if (!state || typeof state !== "object" || Array.isArray(state)) return state;
    const next = { ...state };
    for (const name of Object.keys(next)) {
      if (!isCcuiStateKey(name)) continue;
      const res = tryNormalizeCcuiStateValue(name, next[name], nodes, null);
      if (!res.ok) throwNormalizeError(name, res.reason);
      next[name] = res.value;
    }
    return next;
  }

  function normalizeCcuiRanges(ranges, state) {
    if (!Array.isArray(ranges) || !ranges.length || !state || typeof state !== "object" || Array.isArray(state)) return state;
    const next = { ...state };
    for (const r of ranges) {
      if (r && isCcuiStateKey(r.key) && Object.hasOwn(next, r.key)) {
        const res = applyRangeSpec(r, next[r.key]);
        if (!res.ok) throwNormalizeError(r.key, res.reason);
        next[r.key] = res.value;
      }
    }
    return next;
  }

  function reconcileCcuiChoiceState(nodes, state, { skip = null, reconcileAbsent = true, onReconcile = null } = {}) {
    const asMap = isStateMap(state);
    if (!asMap && (!state || typeof state !== "object" || Array.isArray(state))) return state;
    const choices = collectCcuiChoiceControls(nodes);
    const next = asMap ? new Map(state) : { ...state };
    if (!choices.size) return next;
    const setNext = (k, v) => (asMap ? next.set(k, v) : (next[k] = v));
    for (const [name, { list, allowed }] of choices) {
      if (!allowed.length || skip?.has(name)) continue;
      if (stateHas(next, name)) {
        const current = stateGet(next, name), matchedIndex = allowed.findIndex(val => val === current);
        if (matchedIndex >= 0) { setNext(name, allowed[matchedIndex]); continue; }
        let fallback = allowed[0];
        for (const { node } of list) {
          if (node.value !== undefined) {
            const idx = allowed.findIndex(val => val === evaluateCcuiExpression(node.value, next, nodes, 0, new Set([name])));
            if (idx >= 0) { fallback = allowed[idx]; break; }
          }
        }
        setNext(name, fallback);
        onReconcile?.(name, fallback, true);
        continue;
      }
      if (!reconcileAbsent || !list.some(({ node }) => node.value !== undefined)) continue;
      const evaluated = list.map(({ node }) => {
        if (node.value === undefined) return { hasValue: false, valid: false, value: undefined };
        const value = evaluateCcuiExpression(node.value, next, nodes, 0, new Set([name]));
        const idx = allowed.findIndex(val => val === value);
        return { hasValue: true, valid: idx >= 0, value: idx >= 0 ? allowed[idx] : value };
      });
      if (evaluated.every(item => item.hasValue && item.valid && item.value === evaluated[0].value)) continue;
      const validFirst = evaluated.find(item => item.valid);
      const fallback = validFirst ? validFirst.value : allowed[0];
      setNext(name, fallback);
      onReconcile?.(name, fallback, false);
    }
    return next;
  }

  function ccuiUiState(nodes, initial, { reconcileChoices = true } = {}) {
    const keys = new Set(), defaults = Object.create(null);
    function visit(node) {
      if (!node || typeof node !== "object") return;
      if (node.key) keys.add(node.key);
      if (node.type === "accordion" && !node.key) { keys.add(node.id); defaults[node.id] = node.open === true; }
      if (node.type === "accordion" && node.key && node.open !== undefined) defaults[node.key] = node.open;
      if (node.type !== "tabPanel" && node.key && node.value !== undefined && isScalar(node.value)) defaults[node.key] = node.value;
      if (node.key && node.value === undefined) {
        if (node.type === "slider" && isFiniteNumeric(node.min)) defaults[node.key] = node.min;
        else if (node.type === "checkbox" || node.type === "switch") defaults[node.key] = false;
        else if (CCUI_CHOICE_CONTROLS.has(node.type) && node.options?.length) {
          const first = choiceOptionValue(node.options[0]);
          if (first.ok) defaults[node.key] = first.value;
        }
      }
      if (Array.isArray(node.children)) node.children.forEach(visit);
    }
    if (Array.isArray(nodes)) nodes.forEach(visit);
    if (initial) for (const [name, value] of Object.entries(initial)) { validateRef(name, keys); defaults[name] = value; }
    if (reconcileChoices) {
      const skip = initial ? new Set(Object.keys(initial)) : null;
      const normalized = normalizeCcuiState(nodes, reconcileCcuiChoiceState(nodes, defaults, { skip }));
      for (const [name, value] of Object.entries(normalized)) defaults[name] = value;
    }
    return { state: defaults, keys };
  }

  function collectCcuiUiDefaults(nodes) {
    const rawDefaults = new Map(), defaults = new Map(), backendKeys = new Set();
    if (!Array.isArray(nodes)) return { defaults, backendKeys };
    const choices = collectCcuiChoiceControls(nodes);
    function visit(node) {
      if (!node || typeof node !== "object") return;
      if (node.type !== "tabPanel") {
        const name = isCcuiStateKey(node.key) ? node.key : CCUI_INTERACTIVE_CONTROLS.has(node.type) && isCcuiStateKey(node.id) ? node.id : null;
        if (name) {
          const isExpr = node.value !== null && typeof node.value === "object";
          const isChoice = CCUI_CHOICE_CONTROLS.has(node.type), choiceAllowed = isChoice ? choices.get(name)?.allowed : null;
          if (isCcuiStateKey(node.key) && node.value !== undefined && isScalar(node.value)
            && (tryNormalizeCcuiStateValue(name, node.value, nodes, null).ok || (isChoice && choiceAllowed?.length))) backendKeys.add(name);
          if (isCcuiStateKey(node.key) && node.value === undefined
            && ((node.type === "slider" && typeof node.min === "number" && isScalar(node.min))
              || node.type === "checkbox" || node.type === "switch" || (isChoice && choiceAllowed?.length))) backendKeys.add(name);
          if (node.type === "accordion" && (!isCcuiStateKey(node.key) || node.open !== undefined)) backendKeys.add(name);
          let value = isExpr ? undefined : node.value;
          if (node.value === undefined) {
            if (node.type === "slider") value = toFiniteNumber(node.min) ?? 0;
            else if (node.type === "checkbox" || node.type === "switch") value = false;
            else if (node.type === "accordion" && (!node.key || node.open !== undefined)) value = node.open === true;
          }
          if (isChoice && choiceAllowed?.length && !isExpr && (node.value === undefined || !choiceAllowed.includes(value))) value = choiceAllowed[0];
          if (isScalar(value)) rawDefaults.set(name, value);
        }
      }
      if (Array.isArray(node.children)) node.children.forEach(visit);
    }
    nodes.forEach(visit);
    for (const [name, value] of rawDefaults) {
      const norm = tryNormalizeCcuiStateValue(name, value, nodes, null);
      if (norm.ok) defaults.set(name, norm.value);
    }
    return { defaults, backendKeys };
  }

  const api = Object.freeze({
    CCUI_UI_TYPES, CCUI_CHART_KINDS, CCUI_UI_OPERATIONS, CCUI_UI_FIELDS,
    CCUI_UI_TYPE_SET, CCUI_CHART_KIND_SET, CCUI_UI_OPERATION_SET,
    CCUI_LAYOUT_TYPES, CCUI_CONTROL_TYPES, CCUI_CHOICE_CONTROLS, CCUI_INTERACTIVE_CONTROLS,
    CCUI_TONES, CCUI_VARIANTS, CCUI_ALIGNMENTS, CCUI_INPUT_TYPES, CCUI_LIMITS, CCUI_KEY_PATTERN, CCUI_RESERVED_KEYS,
    MAX_DECIMAL_EXPONENT_SPREAD, parseDecimal, formatDecimal, floorDiv, ceilDiv, decimalPlaces, multiplyDecimal, addDecimal,
    createRangeGrid, normalizeControlValue, alignCcuiRange, alignCcuiNumberInput, validateNumberInput, parseCcuiNumericValue, snapToStepGrid,
    isCcuiStateKey, isPlainObject, isFiniteNumeric, isBoundedString, toFiniteNumber, isScalar,
    isBoundedListItem, isCcuiStateValue, cloneCcuiStateValue, ccuiStateValueEqual, utf8ByteLength, jsonUtf8ByteLength,
    collectCcuiChoiceControls, hasInvalidChoiceIntersection, collectCcuiUiKeys, interactiveCcuiUiKeys,
    validateCcuiUi, validateCcuiState, applyCcuiUiPatch, isValidCcuiUi, isValidCcuiDiagram,
    evaluateCcuiExpression, derivedCcuiValue,
    reconcileCcuiChoiceState, tryNormalizeCcuiStateValue, normalizeCcuiState, normalizeCcuiRanges, ccuiUiState, collectCcuiUiDefaults,
  });

  if (typeof module === "object" && module && module.exports) module.exports = api;
  root.__ccuiCore = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
