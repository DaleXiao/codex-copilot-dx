import { CCUI_CHART_KINDS } from "./catalog.mjs";

export const CCUI_UI_TYPES = Object.freeze([
  "stack", "row", "grid", "heading", "text", "metric", "slider", "input", "textarea", "checkbox", "switch", "select", "tabs", "tabPanel", "radio", "button", "chart", "table", "progress", "badge", "divider", "accordion", "image", "diagram",
]);
export const CCUI_UI_NODES = 96;
export const CCUI_UI_DEPTH = 8;
export const CCUI_UI_BYTES = 32 * 1024;
export const CCUI_UI_REQUEST_BYTES = 768 * 1024;
export const CCUI_UI_STATE_KEYS = 64;
export const CCUI_UI_TEXT = 1000;
export const CCUI_UI_OPERATIONS = Object.freeze(["add", "subtract", "multiply", "divide", "min", "max", "round", "clamp", "if", "eq", "gt", "gte", "lt", "lte", "and", "or", "not"]);

const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const numericStringPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const reserved = new Set(["constructor", "prototype", "__proto__"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const numeric = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e12;
const string = (value, max = CCUI_UI_TEXT) => typeof value === "string" && value.length <= max;
const key = value => typeof value === "string" && keyPattern.test(value) && !reserved.has(value.toLowerCase());
export const isCcuiStateKey = key;
const tones = new Set(["muted", "good", "warn", "bad"]);
const MAX_DECIMAL_EXPONENT_SPREAD = 24;

export function parseCcuiNumericValue(value) {
  if (numeric(value)) return { ok: true, empty: false, value: Object.is(value, -0) ? 0 : value };
  if (value === "") return { ok: true, empty: true, value: "" };
  if (typeof value === "string") {
    const t = value.trim();
    if (t !== "" && numericStringPattern.test(t)) {
      const num = Number(t);
      if (numeric(num)) return { ok: true, empty: false, value: Object.is(num, -0) ? 0 : num };
    }
  }
  return { ok: false };
}

function parseDecimal(num) {
  const normalized = Object.is(num, -0) ? "0" : String(num).toLowerCase();
  const [mantissa, expPart] = normalized.split("e"), baseExp = expPart ? Number(expPart) : 0;
  const dot = mantissa.indexOf("."), digits = dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  return { digits: BigInt(digits), exp: baseExp - (dot < 0 ? 0 : mantissa.length - dot - 1) };
}
function formatDecimal(scaled, scale) {
  if (scaled === 0n) return 0;
  const negative = scaled < 0n, raw = (negative ? -scaled : scaled).toString();
  let text;
  if (scale >= 0) text = raw + "0".repeat(scale);
  else { const shift = -scale;text = raw.length > shift ? `${raw.slice(0, raw.length - shift)}.${raw.slice(raw.length - shift)}` : `0.${"0".repeat(shift - raw.length)}${raw}`; }
  return Number(negative ? `-${text}` : text);
}
function floorDiv(a, b) {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}
function ceilDiv(a, b) {
  const q = a / b;
  return a % b !== 0n && a > 0n ? q + 1n : q;
}
export function alignCcuiNumberInput(node, value) {
  if (!numeric(value)) return value;
  const hasMin = numeric(node?.min), hasMax = numeric(node?.max), hasStep = numeric(node?.step) && node.step > 0;
  if (!hasMin && !hasMax && !hasStep) return value === 0 ? 0 : value;
  if (hasMin && hasMax && node.min > node.max) return value;
  let clamped = value;
  if (hasMin && clamped < node.min) clamped = node.min;
  if (hasMax && clamped > node.max) clamped = node.max;
  if (clamped === 0) clamped = 0;
  if (!hasStep) return clamped;
  const base = hasMin ? node.min : 0;
  const rawParts = [clamped, base, node.step, ...(hasMin ? [node.min] : []), ...(hasMax ? [node.max] : [])].map(parseDecimal);
  const nonZero = rawParts.filter(part => part.digits !== 0n);
  const scaleTo = (part, minExp) => part.digits === 0n ? 0n : part.digits * (10n ** BigInt(part.exp - minExp));
  const minExp = nonZero.length ? Math.min(...nonZero.map(part => part.exp)) : 0;
  const maxExp = nonZero.length ? Math.max(...nonZero.map(part => part.exp)) : 0;
  if (Number.isSafeInteger(minExp) && Number.isSafeInteger(maxExp) && maxExp - minExp <= MAX_DECIMAL_EXPONENT_SPREAD) {
    const valS = scaleTo(rawParts[0], minExp), baseS = scaleTo(rawParts[1], minExp), stepS = scaleTo(rawParts[2], minExp);
    const minS = hasMin ? scaleTo(rawParts[3], minExp) : null;
    const maxS = hasMax ? scaleTo(rawParts[hasMin ? 4 : 3], minExp) : null;
    const minK = minS !== null ? ceilDiv(minS - baseS, stepS) : null;
    const maxK = maxS !== null ? floorDiv(maxS - baseS, stepS) : null;
    if (minK !== null && maxK !== null && minK > maxK) return clamped;
    let k = floorDiv((valS - baseS) * 2n + stepS, stepS * 2n);
    if (minK !== null && k < minK) k = minK;
    if (maxK !== null && k > maxK) k = maxK;
    let snapped = formatDecimal(baseS + k * stepS, minExp);
    if (!numeric(snapped)) {
      const altK = k > 0n ? k - 1n : k + 1n;
      if ((minK === null || altK >= minK) && (maxK === null || altK <= maxK)) {
        snapped = formatDecimal(baseS + altK * stepS, minExp);
      }
    }
    if (numeric(snapped)) return snapped === 0 ? 0 : snapped;
  } else {
    const gridParts = rawParts.slice(1);
    const gridNonZero = gridParts.filter(part => part.digits !== 0n);
    const gridMinExp = gridNonZero.length ? Math.min(...gridNonZero.map(part => part.exp)) : 0;
    const gridMaxExp = gridNonZero.length ? Math.max(...gridNonZero.map(part => part.exp)) : 0;
    const rawK = Math.round((clamped - base) / node.step);
    if (Number.isSafeInteger(gridMinExp) && Number.isSafeInteger(gridMaxExp)
      && gridMaxExp - gridMinExp <= MAX_DECIMAL_EXPONENT_SPREAD
      && Number.isFinite(rawK) && Math.abs(rawK) <= Number.MAX_SAFE_INTEGER) {
      const baseS = scaleTo(gridParts[0], gridMinExp), stepS = scaleTo(gridParts[1], gridMinExp);
      const minS = hasMin ? scaleTo(gridParts[2], gridMinExp) : null;
      const maxS = hasMax ? scaleTo(gridParts[hasMin ? 3 : 2], gridMinExp) : null;
      const minK = minS !== null ? ceilDiv(minS - baseS, stepS) : null;
      const maxK = maxS !== null ? floorDiv(maxS - baseS, stepS) : null;
      if (minK === null || maxK === null || minK <= maxK) {
        let k = BigInt(rawK);
        if (minK !== null && k < minK) k = minK;
        if (maxK !== null && k > maxK) k = maxK;
        let snapped = formatDecimal(baseS + k * stepS, gridMinExp);
        if (!numeric(snapped)) {
          const altK = k > 0n ? k - 1n : k + 1n;
          if ((minK === null || altK >= minK) && (maxK === null || altK <= maxK)) {
            snapped = formatDecimal(baseS + altK * stepS, gridMinExp);
          }
        }
        if (numeric(snapped)) return snapped === 0 ? 0 : snapped;
      }
    }
  }
  return clamped;
}
export function alignCcuiRange(min, max, step, value) {
  const gridParts = [min, max, step].map(parseDecimal), gridNonZero = gridParts.filter(part => part.digits !== 0n);
  if (!gridNonZero.length) return null;
  const gridMinExp = Math.min(...gridNonZero.map(part => part.exp)), gridMaxExp = Math.max(...gridNonZero.map(part => part.exp));
  if (!Number.isSafeInteger(gridMinExp) || !Number.isSafeInteger(gridMaxExp) || gridMaxExp - gridMinExp > MAX_DECIMAL_EXPONENT_SPREAD) return null;
  const [minG, maxG, stepG] = gridParts.map(part => part.digits === 0n ? 0n : part.digits * (10n ** BigInt(part.exp - gridMinExp)));
  if (stepG <= 0n || minG >= maxG || stepG > maxG - minG) return null;
  if (!numeric(value) || value < min || value > max) return null;
  const maxK = (maxG - minG) / stepG;
  const effectiveMaxS = minG + maxK * stepG;
  const effectiveMax = formatDecimal(effectiveMaxS, gridMinExp);
  if (!numeric(effectiveMax)) return null;
  const valPart = parseDecimal(value);
  const valExp = valPart.digits === 0n ? gridMinExp : valPart.exp;
  const minExp = Math.min(gridMinExp, valExp), maxExp = Math.max(gridMaxExp, valExp);
  let k = null, exact = false;
  if (Number.isSafeInteger(minExp) && Number.isSafeInteger(maxExp) && maxExp - minExp <= MAX_DECIMAL_EXPONENT_SPREAD) {
    const scaleGrid = 10n ** BigInt(gridMinExp - minExp);
    const minS = minG * scaleGrid, maxS = maxG * scaleGrid, stepS = stepG * scaleGrid;
    const valS = valPart.digits === 0n ? 0n : valPart.digits * (10n ** BigInt(valExp - minExp));
    if (valS < minS || valS > maxS) return null;
    const diff = valS - minS, rem = diff % stepS;
    k = diff / stepS + (rem * 2n >= stepS ? 1n : 0n);
    if (k > maxK) k = maxK;
    exact = (minS + k * stepS) === valS;
  } else {
    const rawK = Math.round((value - min) / step);
    if (Number.isFinite(rawK) && Math.abs(rawK) <= Number.MAX_SAFE_INTEGER) {
      let bk = BigInt(rawK);
      if (bk < 0n) bk = 0n;
      if (bk > maxK) bk = maxK;
      k = bk;
    }
  }
  if (k === null) return null;
  const snappedS = minG + k * stepG;
  const snapped = formatDecimal(snappedS, gridMinExp);
  if (!numeric(snapped)) return null;
  return { value: snapped, adjustedFrom: exact ? null : (snapped === value ? null : value), effectiveMax, maxReachable: effectiveMaxS === maxG };
}
const layouts = new Set(["stack", "row", "grid", "tabPanel"]);
const controls = new Set(["slider", "input", "textarea", "checkbox", "switch", "select", "tabs", "radio"]);
const CHOICE_CONTROLS = new Set(["select", "tabs", "radio"]);
const fields = new Set(["id", "type", "children", "label", "text", "value", "key", "min", "max", "step", "unit", "placeholder", "inputType", "options", "action", "variant", "disabled", "visible", "kind", "labels", "series", "data", "height", "columns", "rows", "tone", "level", "gap", "align", "wrap", "title", "open", "src", "alt", "asset", "nodes", "edges", "direction", "searchable", "sortable"]);
const byType = {
  stack: ["children", "gap", "align", "visible"], row: ["children", "gap", "align", "wrap", "visible"], grid: ["children", "columns", "gap", "align", "visible"],
  tabPanel: ["children", "key", "value", "gap", "visible"],
  heading: ["text", "level", "tone", "visible"], text: ["text", "tone", "visible"], metric: ["label", "value", "unit", "tone", "key", "visible"],
  slider: ["label", "key", "min", "max", "step", "value", "unit", "disabled", "visible"],
  input: ["label", "key", "value", "placeholder", "inputType", "min", "max", "step", "disabled", "visible"], textarea: ["label", "key", "value", "placeholder", "disabled", "visible"],
  checkbox: ["label", "key", "value", "disabled", "visible"], switch: ["label", "key", "value", "disabled", "visible"],
  select: ["label", "key", "value", "options", "disabled", "visible"], tabs: ["label", "key", "value", "options", "disabled", "visible"], radio: ["label", "key", "value", "options", "disabled", "visible"],
  button: ["label", "action", "variant", "disabled", "visible"], chart: ["label", "kind", "labels", "series", "data", "key", "height", "unit", "visible"],
  table: ["label", "columns", "rows", "searchable", "sortable", "visible"], progress: ["label", "value", "max", "tone", "visible"], badge: ["text", "tone", "visible"], divider: ["visible"],
  accordion: ["title", "children", "open", "key", "visible"], image: ["src", "asset", "alt", "visible"], diagram: ["label", "direction", "nodes", "edges", "visible"],
};

function fail(message) { throw Error(message); }
function field(value, name, limit = CCUI_UI_TEXT) {
  if (!string(value, limit)) fail(`CCUI ${name} must be text of at most ${limit} characters.`);
  return value;
}
function finite(value, name) {
  if (!numeric(value)) fail(`CCUI ${name} must be a finite number within ±1e12.`);
  return value;
}
const CCUI_UI_LIST_ITEMS = 48;
function scalar(value, name = "state value", textLimit = CCUI_UI_TEXT) {
  if (typeof value === "boolean" || numeric(value) || string(value, textLimit)) return value;
  fail(`CCUI ${name} must be text, a finite number, or a boolean.`);
}
function boundedListItem(item) {
  if (typeof item === "boolean" || numeric(item) || string(item, 200)) return item;
  if (object(item)
    && Object.keys(item).every(k => k === "id" || k === "text" || k === "done")
    && string(item.text, 200)
    && typeof item.done === "boolean"
    && (item.id === undefined || string(item.id, 64))) {
    return item.id !== undefined ? { id: item.id, text: item.text, done: item.done } : { text: item.text, done: item.done };
  }
  fail("CCUI state list items must be bounded scalars or checklist entries.");
}
function stateEntryValue(value, allowLists = false) {
  if (typeof value === "boolean" || numeric(value) || string(value)) return value;
  if (allowLists && Array.isArray(value) && value.length <= CCUI_UI_LIST_ITEMS) {
    return value.map(boundedListItem);
  }
  fail("CCUI state value must be text, a finite number, a boolean, or a bounded list.");
}
export function cloneCcuiStateValue(value) {
  if (!Array.isArray(value)) return value;
  return value.map(item => (item && typeof item === "object" ? { ...item } : item));
}
export function ccuiStateValueEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (Object.is(x, y)) continue;
    if (!x || !y || typeof x !== "object" || typeof y !== "object") return false;
    if (x.id !== y.id || x.text !== y.text || x.done !== y.done) return false;
  }
  return true;
}
function ref(value, keys) {
  if (!key(value)) fail("CCUI state keys must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,63} and cannot be reserved names.");
  keys?.add(value);
  return value;
}
function expression(value, keys, depth = 0) {
  if (depth > 8) fail("CCUI expressions are too deep.");
  if (typeof value === "boolean" || numeric(value) || string(value) || value === null) return value;
  if (!object(value)) fail("CCUI values must be text, numbers, booleans, state references, or safe expressions.");
  const names = Object.keys(value);
  if (names.length === 1 && names[0] === "ref") return { ref: ref(value.ref, keys) };
  if (names.length !== 2 || !names.includes("op") || !names.includes("args") || !CCUI_UI_OPERATIONS.includes(value.op)
    || !Array.isArray(value.args) || value.args.length > 8) fail("CCUI expression is not supported.");
  if (value.op === "not" && value.args.length !== 1
    || value.op === "round" && (value.args.length < 1 || value.args.length > 2)
    || ["subtract", "divide", "eq", "gt", "gte", "lt", "lte"].includes(value.op) && value.args.length !== 2
    || value.op === "clamp" && value.args.length !== 3
    || value.op === "if" && value.args.length !== 3
    || ["add", "multiply", "min", "max", "and", "or"].includes(value.op) && value.args.length < 2) fail("CCUI expression has invalid arguments.");
  return { op: value.op, args: value.args.map(item => expression(item, keys, depth + 1)) };
}
function state(value, keys = new Set(), { allowLists = false } = {}) {
  if (value === undefined) return undefined;
  if (!object(value) || Object.keys(value).length > CCUI_UI_STATE_KEYS) fail("CCUI state must contain at most 64 named values.");
  const output = Object.create(null);
  for (const [name, item] of Object.entries(value)) {
    ref(name, keys);
    output[name] = stateEntryValue(item, allowLists);
  }
  if (allowLists && Buffer.byteLength(JSON.stringify(output)) > CCUI_UI_BYTES) fail("CCUI state exceeds its byte limit.");
  return output;
}
function options(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32) fail("CCUI choices must contain 1–32 options.");
  const seen = new Set();
  return value.map(item => {
    const entry = typeof item === "string" ? { label: item, value: item } : item;
    if (!object(entry) || Object.keys(entry).some(name => !["label", "value"].includes(name)) || !string(entry.label, 100) || !entry.label.trim()
      || !(string(entry.value, 100) || numeric(entry.value) || typeof entry.value === "boolean")) fail("CCUI choice has invalid fields.");
    const id = String(entry.value);
    if (seen.has(id)) fail("CCUI choices must have distinct values.");
    seen.add(id);
    return { label: entry.label, value: entry.value };
  });
}
function action(value, keys) {
  if (!object(value) || Object.keys(value).some(name => !["set", "toggle", "share", "message"].includes(name))
    || !Object.keys(value).length) fail("CCUI action is invalid.");
  const result = {};
  if (value.set !== undefined) {
    if (!object(value.set) || Object.keys(value.set).length > CCUI_UI_STATE_KEYS) fail("CCUI action state is invalid.");
    result.set = Object.create(null);
    for (const [name, item] of Object.entries(value.set)) result.set[ref(name, keys)] = expression(item, keys);
  }
  if (value.toggle !== undefined) result.toggle = ref(value.toggle, keys);
  if (value.share !== undefined) {
    if (typeof value.share !== "boolean") fail("CCUI share action must be boolean.");
    result.share = value.share;
  }
  if (value.message !== undefined) result.message = typeof value.message === "string" ? field(value.message, "action message", 500) : expression(value.message, keys);
  return result;
}
function series(value, keys) {
  if (!Array.isArray(value) || value.length > 8) fail("CCUI chart series must contain at most 8 series.");
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(name => !["label", "values"].includes(name)) || !string(item.label, 100)
      || !Array.isArray(item.values) || item.values.length > 64) fail("CCUI chart series is invalid.");
    return { label: item.label, values: item.values.map(entry => expression(entry, keys)) };
  });
}
function columns(value) {
  if (!Array.isArray(value) || !value.length || value.length > 12) fail("CCUI tables need 1–12 columns.");
  const seen = new Set();
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(name => !["key", "label"].includes(name)) || !key(item.key) || !string(item.label, 100)) fail("CCUI table column is invalid.");
    if (seen.has(item.key)) fail("CCUI table columns must be distinct.");
    seen.add(item.key);
    return { key: item.key, label: item.label };
  });
}
function rows(value, columns, keys) {
  if (!Array.isArray(value) || value.length > 64) fail("CCUI tables allow at most 64 rows.");
  return value.map(item => {
    if (!object(item) || Object.keys(item).length > columns.length) fail("CCUI table row is invalid.");
    const output = Object.create(null);
    for (const [name, entry] of Object.entries(item)) {
      if (!columns.some(column => column.key === name)) fail("CCUI table row names must match a column.");
      output[name] = expression(entry, keys);
    }
    return output;
  });
}
function diagramNodes(value) {
  if (!Array.isArray(value) || value.length > 32) fail("CCUI diagrams allow at most 32 nodes.");
  const seen = new Set();
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(name => !["id", "label", "subtitle", "group", "tone", "x", "y"].includes(name)) || !key(item.id) || !string(item.label, 100)
      || (item.subtitle !== undefined && !string(item.subtitle, 100))
      || (item.group !== undefined && !string(item.group, 64))
      || (item.tone !== undefined && !tones.has(item.tone))
      || (item.x !== undefined && (!numeric(item.x) || item.x < 0 || item.x > 1000))
      || (item.y !== undefined && (!numeric(item.y) || item.y < 0 || item.y > 1000))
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
function diagramEdges(value, nodes) {
  if (!Array.isArray(value) || value.length > 64) fail("CCUI diagrams allow at most 64 edges.");
  const ids = new Set(nodes.map(item => item.id));
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(name => !["from", "to", "label"].includes(name)) || !ids.has(item.from) || !ids.has(item.to)
      || item.label !== undefined && !string(item.label, 100)) fail("CCUI diagram edge is invalid.");
    return { from: item.from, to: item.to, ...(item.label !== undefined ? { label: item.label } : {}) };
  });
}

export function validateCcuiUi(value) {
  if (!Array.isArray(value) || value.length > CCUI_UI_NODES || Buffer.byteLength(JSON.stringify(value)) > CCUI_UI_BYTES) fail("CCUI interface exceeds its node or byte limit.");
  const ids = new Set(), keys = new Set();let count = 0;
  function node(value, depth) {
    if (!object(value) || depth > CCUI_UI_DEPTH || ++count > CCUI_UI_NODES) fail("CCUI interface is too deep or has too many nodes.");
    if (!key(value.id) || !CCUI_UI_TYPES.includes(value.type)) fail("CCUI node needs a unique ID and a supported type.");
    if (ids.has(value.id)) fail("CCUI node IDs must be unique.");
    ids.add(value.id);
    if (Object.keys(value).some(name => !fields.has(name) || !["id", "type", ...byType[value.type]].includes(name))) fail(`CCUI ${value.type} contains an unsupported field.`);
    const next = { id: value.id, type: value.type };
    if (value.key !== undefined) {
      if (!controls.has(value.type) && !["chart", "metric", "accordion", "tabPanel"].includes(value.type)) fail("CCUI key is only valid on a control, metric, chart, tabPanel, or accordion.");
      next.key = ref(value.key, keys);
    } else if (value.type === "accordion") ref(value.id, keys);
    if (value.children !== undefined) {
      if (!Array.isArray(value.children)) fail("CCUI children must be an array.");
      next.children = value.children.map(child => node(child, depth + 1));
    }
    if (value.label !== undefined) next.label = field(value.label, "label", 100);
    if (value.title !== undefined) next.title = field(value.title, "title", 100);
    if (value.alt !== undefined) next.alt = field(value.alt, "alt", 200);
    if (value.placeholder !== undefined) next.placeholder = field(value.placeholder, "placeholder", 200);
    if (value.unit !== undefined) next.unit = field(value.unit, "unit", 32);
    if (value.text !== undefined) next.text = expression(value.text, keys);
    if (value.value !== undefined) next.value = expression(value.value, keys);
    if (value.disabled !== undefined) next.disabled = expression(value.disabled, keys);
    if (value.visible !== undefined) next.visible = expression(value.visible, keys);
    if (value.direction !== undefined) {
      if (!["LR", "TB"].includes(value.direction)) fail("CCUI diagram direction must be LR or TB.");
      next.direction = value.direction;
    }
    for (const name of ["searchable", "sortable"]) if (value[name] !== undefined) {
      if (typeof value[name] !== "boolean") fail(`CCUI ${name} must be boolean.`);
      next[name] = value[name];
    }
    if (value.asset !== undefined) next.asset = field(value.asset, "asset", 512);
    for (const name of ["min", "max", "step", "height", "gap"]) if (value[name] !== undefined) next[name] = finite(value[name], name);
    if (value.step !== undefined && value.step <= 0) fail("CCUI step must be positive.");
    if (value.min !== undefined && value.max !== undefined && value.min >= value.max) fail("CCUI min must be smaller than max.");
    if (value.height !== undefined && (value.height < 100 || value.height > 400)) fail("CCUI chart height must be 100–400.");
    if (value.gap !== undefined && (value.gap < 0 || value.gap > 32)) fail("CCUI gap must be 0–32.");
    if (value.inputType !== undefined) {
      if (!["text", "number", "date", "time"].includes(value.inputType)) fail("CCUI input type is invalid.");
      next.inputType = value.inputType;
    }
    if (value.kind !== undefined) {
      if (!CCUI_CHART_KINDS.includes(value.kind)) fail("CCUI chart kind is invalid.");
      next.kind = value.kind;
    }
    if (value.variant !== undefined) {
      if (!["primary", "secondary", "ghost"].includes(value.variant)) fail("CCUI button variant is invalid.");
      next.variant = value.variant;
    }
    if (value.tone !== undefined) {
      if (!tones.has(value.tone)) fail("CCUI tone is invalid.");
      next.tone = value.tone;
    }
    if (value.level !== undefined) {
      if (![1, 2, 3].includes(value.level)) fail("CCUI heading level must be 1–3.");
      next.level = value.level;
    }
    if (value.columns !== undefined) {
      if (value.type === "table") next.columns = columns(value.columns);
      else if (value.type === "grid" && Number.isInteger(value.columns) && value.columns >= 1 && value.columns <= 4) next.columns = value.columns;
      else fail("CCUI columns are invalid for this node.");
    }
    if (value.align !== undefined) {
      if (!["start", "center", "end", "stretch"].includes(value.align)) fail("CCUI alignment is invalid.");
      next.align = value.align;
    }
    for (const name of ["wrap", "open"]) if (value[name] !== undefined) {
      if (typeof value[name] !== "boolean") fail(`CCUI ${name} must be boolean.`);
      next[name] = value[name];
    }
    if (value.options !== undefined) next.options = options(value.options);
    if (value.action !== undefined) next.action = action(value.action, keys);
    if (value.labels !== undefined) {
      if (!Array.isArray(value.labels) || value.labels.length > 64 || value.labels.some(item => !string(item, 100))) fail("CCUI chart labels are invalid.");
      next.labels = value.labels.slice();
    }
    if (value.series !== undefined) next.series = series(value.series, keys);
    if (value.data !== undefined) {
      if (!Array.isArray(value.data) || value.data.length > 64) fail("CCUI chart data is invalid.");
      next.data = value.data.map(item => {
        if (!object(item) || Object.keys(item).some(name => !["label", "value"].includes(name)) || !string(item.label, 100)) fail("CCUI chart datum is invalid.");
        return { label: item.label, value: expression(item.value, keys) };
      });
    }
    if (value.rows !== undefined) {
      if (!next.columns) fail("CCUI table rows require columns.");
      next.rows = rows(value.rows, next.columns, keys);
    }
    if (value.nodes !== undefined) next.nodes = diagramNodes(value.nodes);
    if (value.edges !== undefined) {
      if (!next.nodes) fail("CCUI diagram edges require nodes.");
      next.edges = diagramEdges(value.edges, next.nodes);
    }
    if (value.src !== undefined) {
      if (!string(value.src, 32 * 1024) || !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.src)) fail("CCUI images must be embedded PNG, JPEG, WebP, or GIF data.");
      next.src = value.src;
    }
    if (layouts.has(value.type) && !Array.isArray(value.children)) fail("CCUI layout needs children.");
    if (controls.has(value.type) && (!key(value.key) || value.label === undefined)) fail("CCUI controls require a key and label.");
    if (value.type === "slider") {
      if (value.min === undefined || value.max === undefined || value.step === undefined) fail("CCUI sliders require min, max, and step.");
      let initial = value.min;
      const hasLiteralValue = value.value !== undefined && !object(value.value);
      if (hasLiteralValue) {
        const parsed = parseCcuiNumericValue(value.value);
        if (!parsed.ok || parsed.empty) fail("CCUI slider value must be a finite number.");
        initial = Math.min(value.max, Math.max(value.min, parsed.value));
      }
      const aligned = alignCcuiRange(value.min, value.max, value.step, initial);
      if (!aligned) fail("CCUI slider has an invalid step grid.");
      if (hasLiteralValue) next.value = aligned.value;
      next.max = aligned.effectiveMax;
    }
    if (value.type === "input" && value.inputType === "number" && value.value !== undefined && !object(value.value)) {
      const parsed = parseCcuiNumericValue(value.value);
      if (!parsed.ok) fail("CCUI number input value must be a finite number or empty string.");
      if (parsed.empty) next.value = "";
      else next.value = (value.min !== undefined || value.max !== undefined || value.step !== undefined)
        ? alignCcuiNumberInput(next, parsed.value)
        : parsed.value;
    }
    if (["select", "tabs", "radio"].includes(value.type) && !next.options) fail("CCUI choices require options.");
    if (value.type === "button" && !next.label) fail("CCUI buttons require a label.");
    if (value.type === "chart" && !next.series && !next.data) fail("CCUI charts require series or data.");
    if (value.type === "table" && !next.columns) fail("CCUI tables require columns.");
    if (value.type === "image" && !next.src && !next.asset) fail("CCUI images require embedded data or an asset reference.");
    if (value.type === "diagram" && !next.nodes) fail("CCUI diagrams require nodes.");
    return next;
  }
  const nodes = value.map(item => node(item, 1));
  if (keys.size > CCUI_UI_STATE_KEYS) fail("CCUI interface references more than 64 state keys.");
  const numericControls = new Map();
  function collectNumericControls(item) {
    if (item.type === "slider" && key(item.key)) numericControls.set(item.key, "slider");
    else if (item.type === "input" && item.inputType === "number" && key(item.key) && !numericControls.has(item.key)) numericControls.set(item.key, "number");
    if (Array.isArray(item.children)) item.children.forEach(collectNumericControls);
  }
  nodes.forEach(collectNumericControls);
  if (numericControls.size) {
    function validateActionSets(item) {
      if (item.action?.set) {
        for (const [targetKey, entry] of Object.entries(item.action.set)) {
          const kind = numericControls.get(targetKey);
          if (!kind || object(entry)) continue;
          const parsed = parseCcuiNumericValue(entry);
          if (kind === "slider" && (!parsed.ok || parsed.empty)) fail(`CCUI action state key ${targetKey} requires a finite number.`);
          if (kind === "number" && !parsed.ok) fail(`CCUI action state key ${targetKey} requires a finite number or empty string.`);
        }
      }
      if (Array.isArray(item.children)) item.children.forEach(validateActionSets);
    }
    nodes.forEach(validateActionSets);
  }
  for (const [name, { allowed }] of collectCcuiChoiceControls(nodes)) {
    if (!allowed.length) fail(`CCUI choice controls sharing key ${name} must have at least one common option.`);
  }
  return { nodes, keys };
}

export function validateCcuiState(value, allowed, options = {}) {
  const keys = new Set();
  const output = state(value, keys, options);
  if (output && allowed) for (const name of keys) if (!allowed.has(name)) fail(`CCUI state key ${name} is not declared by this panel.`);
  return output;
}

function choiceOptionValue(item) {
  if (typeof item === "string") return { ok: true, value: item };
  if (object(item) && (string(item.value, 100) || numeric(item.value) || typeof item.value === "boolean")) return { ok: true, value: item.value };
  return { ok: false };
}

function collectCcuiChoiceControls(nodes) {
  const byKey = new Map();
  function visit(node) {
    if (CHOICE_CONTROLS.has(node?.type) && key(node.key) && Array.isArray(node.options) && node.options.length > 0) {
      const opts = [];
      for (const item of node.options) {
        const parsed = choiceOptionValue(item);
        if (parsed.ok) opts.push(parsed.value);
      }
      if (opts.length) {
        let list = byKey.get(node.key);
        if (!list) { list = []; byKey.set(node.key, list); }
        list.push({ node, opts });
      }
    }
    if (Array.isArray(node?.children)) node.children.forEach(visit);
  }
  if (Array.isArray(nodes)) nodes.forEach(visit);
  const result = new Map();
  for (const [name, list] of byKey) {
    const allowed = list[0].opts.filter(val => list.every(item => item.opts.some(o => o === val)));
    result.set(name, { list, allowed });
  }
  return result;
}

const EXPR_INTERACTIVE_TYPES = new Set(["slider", "input", "textarea", "checkbox", "switch", "select", "tabs", "radio", "accordion"]);
const toExprNumber = value => typeof value === "number" && Number.isFinite(value) ? value
  : typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : undefined;

function tryNormalizeCcuiValue(nodes, name, raw) {
  if (!(typeof raw === "boolean" || numeric(raw) || string(raw))) return { ok: false };
  try {
    const normalized = normalizeCcuiState(nodes, { [name]: raw });
    return { ok: true, value: normalized[name] };
  } catch {
    return { ok: false };
  }
}

function derivedCcuiValue(name, state, nodes, depth, seen) {
  if (depth > 8 || !Array.isArray(nodes) || (state && Object.hasOwn(state, name)) || seen?.has(name)) return undefined;
  let expr = null, fallback = null;
  function visit(node) {
    if (expr || !node || typeof node !== "object") return;
    if (object(node.value)) {
      if (EXPR_INTERACTIVE_TYPES.has(node.type)) {
        const nodeKey = key(node.key) ? node.key : key(node.id) ? node.id : null;
        if (nodeKey === name) { expr = node.value; return; }
      } else if (!fallback && node.type !== "tabPanel" && node.key === name) {
        fallback = node.value;
      }
    }
    if (Array.isArray(node.children)) node.children.forEach(visit);
  }
  nodes.forEach(visit);
  const target = expr ?? fallback;
  if (!target) return undefined;
  const nextSeen = new Set(seen);
  nextSeen.add(name);
  const raw = evaluateCcuiExpression(target, state, nodes, depth + 1, nextSeen);
  const norm = tryNormalizeCcuiValue(nodes, name, raw);
  return norm.ok ? norm.value : undefined;
}

export function evaluateCcuiExpression(expr, state, nodes, depth = 0, seen = null) {
  if (depth > 8 || expr === null || typeof expr !== "object") {
    return (typeof expr === "string" && expr.length <= 300000) || typeof expr === "boolean" || (typeof expr === "number" && Number.isFinite(expr))
      ? expr
      : undefined;
  }
  if (Array.isArray(expr)) return undefined;
  if (typeof expr.ref === "string") {
    if (!key(expr.ref)) return undefined;
    if (state && Object.hasOwn(state, expr.ref)) return state[expr.ref];
    return derivedCcuiValue(expr.ref, state, nodes, depth, seen);
  }
  if (!CCUI_UI_OPERATIONS.includes(expr.op) || !Array.isArray(expr.args) || expr.args.length > 12) return undefined;
  const args = expr.args.map(item => evaluateCcuiExpression(item, state, nodes, depth + 1, seen));
  if (expr.op === "if") return args[0] ? args[1] : args[2];
  if (expr.op === "and") return args.every(Boolean);
  if (expr.op === "or") return args.some(Boolean);
  if (expr.op === "not") return !args[0];
  if (expr.op === "eq") return args[0] === args[1];
  if (["gt", "gte", "lt", "lte"].includes(expr.op)) {
    const [a, b] = args.map(toExprNumber);
    if (a === undefined || b === undefined) return false;
    return expr.op === "gt" ? a > b : expr.op === "gte" ? a >= b : expr.op === "lt" ? a < b : a <= b;
  }
  const numbers = args.map(toExprNumber);
  if (!numbers.length || numbers.some(item => item === undefined)) return undefined;
  let result;
  if (expr.op === "add") result = numbers.reduce((sum, item) => sum + item, 0);
  if (expr.op === "subtract") result = numbers.slice(1).reduce((sum, item) => sum - item, numbers[0]);
  if (expr.op === "multiply") result = numbers.reduce((product, item) => product * item, 1);
  if (expr.op === "divide") result = numbers.slice(1).reduce((quotient, item) => quotient / item, numbers[0]);
  if (expr.op === "min") result = Math.min(...numbers);
  if (expr.op === "max") result = Math.max(...numbers);
  if (expr.op === "round") result = Number(numbers[0].toFixed(Math.min(12, Math.max(0, numbers[1] || 0))));
  if (expr.op === "clamp") result = Math.min(Math.max(numbers[0], numbers[1] ?? -Infinity), numbers[2] ?? Infinity);
  return Number.isFinite(result) ? result : undefined;
}

export function reconcileCcuiChoiceState(nodes, state, { skip = null, reconcileAbsent = true } = {}) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  const choices = collectCcuiChoiceControls(nodes);
  if (!choices.size) return { ...state };
  const next = { ...state };
  for (const [name, { list, allowed }] of choices) {
    if (!allowed.length || skip?.has(name)) continue;
    if (Object.hasOwn(next, name)) {
      const current = next[name];
      const matchedIndex = allowed.findIndex(val => val === current);
      if (matchedIndex >= 0) { next[name] = allowed[matchedIndex]; continue; }
      let fallback = allowed[0];
      for (const { node } of list) {
        if (node.value !== undefined) {
          const candidate = object(node.value)
            ? evaluateCcuiExpression(node.value, next, nodes, 0, new Set([name]))
            : node.value;
          const idx = allowed.findIndex(val => val === candidate);
          if (idx >= 0) { fallback = allowed[idx]; break; }
        }
      }
      next[name] = fallback;
      continue;
    }
    if (!reconcileAbsent) continue;
    if (!list.some(({ node }) => node.value !== undefined)) continue;
    const evaluated = list.map(({ node }) => {
      if (node.value === undefined) return { hasValue: false, valid: false, value: undefined };
      const value = object(node.value)
        ? evaluateCcuiExpression(node.value, next, nodes, 0, new Set([name]))
        : node.value;
      const idx = allowed.findIndex(val => val === value);
      return { hasValue: true, valid: idx >= 0, value: idx >= 0 ? allowed[idx] : value };
    });
    if (evaluated.every(item => item.hasValue && item.valid)
      && evaluated.every(item => item.value === evaluated[0].value)) continue;
    const validFirst = evaluated.find(item => item.valid);
    let fallback = validFirst ? validFirst.value : allowed[0];
    if (!validFirst) {
      for (const { node } of list) {
        if (node.value !== undefined && !object(node.value)) {
          const idx = allowed.findIndex(val => val === node.value);
          if (idx >= 0) { fallback = allowed[idx]; break; }
        }
      }
    }
    next[name] = fallback;
  }
  return next;
}

export function normalizeCcuiState(nodes, state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  const next = { ...state };
  function visit(node) {
    if (node?.type === "slider" && key(node.key) && Object.hasOwn(next, node.key)) {
      const parsed = parseCcuiNumericValue(next[node.key]);
      if (!parsed.ok || parsed.empty) fail(`CCUI state key ${node.key} requires a finite number.`);
      if (numeric(node.min) && numeric(node.max) && numeric(node.step)) {
        const clamped = Math.min(node.max, Math.max(node.min, parsed.value));
        const aligned = alignCcuiRange(node.min, node.max, node.step, clamped);
        next[node.key] = aligned ? aligned.value : clamped;
      } else {
        next[node.key] = parsed.value;
      }
    } else if (node?.type === "input" && node.inputType === "number" && key(node.key) && Object.hasOwn(next, node.key)) {
      const parsed = parseCcuiNumericValue(next[node.key]);
      if (!parsed.ok) fail(`CCUI state key ${node.key} requires a finite number or empty string.`);
      if (parsed.empty) {
        next[node.key] = "";
      } else {
        next[node.key] = (numeric(node.min) || numeric(node.max) || (numeric(node.step) && node.step > 0))
          ? alignCcuiNumberInput(node, parsed.value)
          : parsed.value;
      }
    }
    if (Array.isArray(node?.children)) node.children.forEach(visit);
  }
  if (Array.isArray(nodes)) nodes.forEach(visit);
  for (const [name, { allowed }] of collectCcuiChoiceControls(nodes)) {
    if (!Object.hasOwn(next, name)) continue;
    const matchedIndex = allowed.findIndex(val => val === next[name]);
    if (matchedIndex < 0) fail(`CCUI state key ${name} must match one of the available options.`);
    next[name] = allowed[matchedIndex];
  }
  return next;
}

export function normalizeCcuiRanges(ranges, state) {
  if (!Array.isArray(ranges) || !ranges.length || !state || typeof state !== "object" || Array.isArray(state)) return state;
  const next = { ...state };
  for (const r of ranges) {
    if (r && key(r.key) && Object.hasOwn(next, r.key)) {
      const parsed = parseCcuiNumericValue(next[r.key]);
      if (!parsed.ok || parsed.empty) fail(`CCUI state key ${r.key} requires a finite number.`);
      if (numeric(r.min) && numeric(r.max) && numeric(r.step)) {
        const clamped = Math.min(r.max, Math.max(r.min, parsed.value));
        const aligned = alignCcuiRange(r.min, r.max, r.step, clamped);
        next[r.key] = aligned ? aligned.value : clamped;
      } else {
        next[r.key] = parsed.value;
      }
    }
  }
  return next;
}

export function ccuiUiState(nodes, initial, { reconcileChoices = true } = {}) {
  const keys = new Set();
  const defaults = Object.create(null);
  function visit(node) {
    if (node.key) keys.add(node.key);
    if (node.type === "accordion" && !node.key) { keys.add(node.id);defaults[node.id] = node.open === true; }
    if (node.type === "accordion" && node.key && node.open !== undefined) defaults[node.key] = node.open;
    if (node.key && node.value !== undefined && (typeof node.value === "boolean" || numeric(node.value) || string(node.value))) defaults[node.key] = node.value;
    if (node.key && node.value === undefined && node.type === "slider" && numeric(node.min)) defaults[node.key] = node.min;
    if (node.key && node.value === undefined && ["checkbox", "switch"].includes(node.type)) defaults[node.key] = false;
    if (node.key && node.value === undefined && CHOICE_CONTROLS.has(node.type) && node.options?.length) {
      const first = choiceOptionValue(node.options[0]);
      if (first.ok) defaults[node.key] = first.value;
    }
    if (node.children) node.children.forEach(visit);
  }
  nodes.forEach(visit);
  if (initial) for (const [name, value] of Object.entries(initial)) { ref(name, keys); defaults[name] = value; }
  if (reconcileChoices) {
    const skip = initial ? new Set(Object.keys(initial)) : null;
    const reconciled = reconcileCcuiChoiceState(nodes, defaults, { skip });
    for (const [name, value] of Object.entries(reconciled)) defaults[name] = value;
    const normalized = normalizeCcuiState(nodes, defaults);
    for (const [name, value] of Object.entries(normalized)) defaults[name] = value;
  }
  return { state: defaults, keys };
}

export function applyCcuiUiPatch(nodes, patch) {
  if (!object(patch) || Object.keys(patch).some(name => !["id", "set"].includes(name)) || !key(patch.id) || !object(patch.set) || !Object.keys(patch.set).length) fail("CCUI patch must name a node and provide fields.");
  let found = false;
  function visit(node) {
    if (node.id === patch.id) {
      found = true;
      if (patch.set.id !== undefined && patch.set.id !== node.id || patch.set.type !== undefined && patch.set.type !== node.type) fail("CCUI patches cannot change node IDs or types.");
      return { ...node, ...patch.set };
    }
    return node.children ? { ...node, children: node.children.map(visit) } : node;
  }
  const next = nodes.map(visit);
  if (!found) fail("CCUI patch node does not exist.");
  return validateCcuiUi(next);
}

const valueSchema = { anyOf: [{ type: "string", maxLength: CCUI_UI_TEXT }, { type: "number" }, { type: "boolean" }, { type: "null" }, { type: "object", properties: { ref: { type: "string" }, op: { type: "string", enum: CCUI_UI_OPERATIONS }, args: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: true } } }, additionalProperties: false }] };
const checklistItemSchema = { type: "object", properties: { id: { type: "string", maxLength: 64 }, text: { type: "string", maxLength: 200 }, done: { type: "boolean" } }, required: ["text", "done"], additionalProperties: false };
const listValueSchema = { type: "array", maxItems: CCUI_UI_LIST_ITEMS, items: { anyOf: [{ type: "string", maxLength: 200 }, { type: "number" }, { type: "boolean" }, checklistItemSchema] } };
const stateSchema = { type: "object", maxProperties: CCUI_UI_STATE_KEYS, additionalProperties: { anyOf: [{ type: "string", maxLength: CCUI_UI_TEXT }, { type: "number" }, { type: "boolean" }, listValueSchema] } };
const optionSchema = { type: "object", properties: { label: { type: "string" }, value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } }, required: ["label", "value"], additionalProperties: false };
const seriesSchema = { type: "object", properties: { label: { type: "string" }, values: { type: "array", maxItems: 64, items: valueSchema } }, required: ["label", "values"], additionalProperties: false };
const datumSchema = { type: "object", properties: { label: { type: "string" }, value: valueSchema }, required: ["label", "value"], additionalProperties: false };
const columnSchema = { type: "object", properties: { key: { type: "string", pattern: keyPattern.source }, label: { type: "string" } }, required: ["key", "label"], additionalProperties: false };
const diagramNodeSchema = { type: "object", properties: { id: { type: "string", pattern: keyPattern.source }, label: { type: "string" }, subtitle: { type: "string" }, group: { type: "string" }, tone: { type: "string", enum: [...tones] }, x: { type: "number" }, y: { type: "number" } }, required: ["id", "label"], additionalProperties: false };
const edgeSchema = { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, label: { type: "string" } }, required: ["from", "to"], additionalProperties: false };
const actionSchema = { type: "object", properties: { set: { type: "object", additionalProperties: valueSchema }, toggle: { type: "string" }, share: { type: "boolean" }, message: valueSchema }, additionalProperties: false };
export const ccuiUiSchema = { type: "array", maxItems: CCUI_UI_NODES, description: "Composable panel nodes. IDs are stable. Use children for layout and named state keys for linked controls.", items: { type: "object", properties: {
  id: { type: "string", pattern: keyPattern.source }, type: { type: "string", enum: CCUI_UI_TYPES }, children: { type: "array", items: { type: "object", additionalProperties: true } },
  label: { type: "string" }, text: valueSchema, value: valueSchema, key: { type: "string", pattern: keyPattern.source }, min: { type: "number" }, max: { type: "number" }, step: { type: "number" }, unit: { type: "string" },
  placeholder: { type: "string" }, inputType: { type: "string", enum: ["text", "number", "date", "time"] }, options: { type: "array", items: { anyOf: [{ type: "string" }, optionSchema] } }, action: actionSchema, variant: { type: "string" }, disabled: valueSchema, visible: valueSchema,
  kind: { type: "string", enum: CCUI_CHART_KINDS }, labels: { type: "array", items: { type: "string" } }, series: { type: "array", items: seriesSchema }, data: { type: "array", items: datumSchema }, height: { type: "number" }, columns: { anyOf: [{ type: "integer" }, { type: "array", items: columnSchema }] }, rows: { type: "array", items: { type: "object", additionalProperties: true } }, searchable: { type: "boolean" }, sortable: { type: "boolean" },
  tone: { type: "string", enum: [...tones] }, level: { type: "integer" }, gap: { type: "number" }, align: { type: "string" }, wrap: { type: "boolean" }, title: { type: "string" }, open: { type: "boolean" }, src: { type: "string" }, asset: { type: "string" }, alt: { type: "string" }, direction: { type: "string", enum: ["LR", "TB"] }, nodes: { type: "array", items: diagramNodeSchema }, edges: { type: "array", items: edgeSchema },
}, required: ["id", "type"], additionalProperties: false } };
export const ccuiStateSchema = stateSchema;
