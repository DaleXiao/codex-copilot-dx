"use strict";
// Zero-eval, CSP-proof, fuel-bounded CCUI v2 sandbox runtime + 66-component composite lowering.
// Runs directly inside panel.html with zero eval / new Function / network / DOM / prototype access.
// All 66 high-level JSX components lower cleanly to 14 atomic host primitives.

(function initCcuiSandbox(root) {
  "use strict";
  const MAX_FUEL = 5000;
  const MAX_DEPTH = 32;
  const MAX_NODES = 600;
  const MAX_LOWERED_NODES = 1200;
  const MAX_ARRAY = 512;
  const MAX_STRING = 65536;
  const MAX_OBJECT_KEYS = 256;
  const MAX_CALL_ARGS = 64;
  const MAX_JSON_NODES = 2000;
  const MAX_TIMERS = 4;
  const MAX_HOOKS = 256;
  const FORBIDDEN = new Set(["__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
  const SAFE_ARR = new Set(["map", "filter", "reduce", "forEach", "find", "findIndex", "some", "every", "includes", "indexOf", "lastIndexOf", "slice", "concat", "join", "flat", "flatMap", "sort", "reverse", "at"]);
  const SAFE_STR = new Set(["trim", "trimStart", "trimEnd", "slice", "substring", "split", "toLowerCase", "toUpperCase", "includes", "startsWith", "endsWith", "indexOf", "lastIndexOf", "replace", "replaceAll", "padStart", "padEnd", "repeat", "concat", "at"]);
  const SAFE_NUM = new Set(["toFixed", "toPrecision", "toString"]);
  const SIGNAL = Object.freeze({ RET: Symbol("ret"), BRK: Symbol("brk"), CNT: Symbol("cnt") });
  const STATE_KEY = Symbol("ccuiStateKey");
  const WRAPPER_STATE_KEY = Symbol("ccuiWrapperStateKey");
  const programSiteKeyCache = new WeakMap();

  function buildProgramSiteKeys(program) {
    if (!program || typeof program !== "object") return new WeakMap();
    let cached = programSiteKeyCache.get(program);
    if (cached) return cached;
    cached = new WeakMap();
    const jsxNodes = [];
    const labelCounts = new Map();
    const visit = n => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { for (let i = 0; i < n.length; i++) visit(n[i]); return; }
      if (n.k === "jsx") {
        let staticLabel = "";
        const props = Array.isArray(n.props) ? n.props : [];
        if (!props.some(pr => pr.spread)) {
          const lp = props.find(pr => (pr.name === "title" || pr.name === "label" || pr.name === "ariaLabel")
            && pr.val?.k === "lit" && typeof pr.val.v === "string" && pr.val.v.trim());
          if (lp) staticLabel = lp.val.v.trim().slice(0, 64);
        }
        jsxNodes.push({ node: n, tag: n.tag || "", staticLabel });
        if (staticLabel) {
          const lk = `${n.tag || ""}:${staticLabel}`;
          labelCounts.set(lk, (labelCounts.get(lk) || 0) + 1);
        }
      }
      for (const v of Object.values(n)) if (v && typeof v === "object") visit(v);
    };
    visit(program.body);
    for (let i = 0; i < jsxNodes.length; i++) {
      const { node, tag, staticLabel } = jsxNodes[i];
      const lk = staticLabel ? `${tag}:${staticLabel}` : "";
      cached.set(node, lk && labelCounts.get(lk) === 1 ? `l:${staticLabel}` : `ast:${i}`);
    }
    programSiteKeyCache.set(program, cached);
    return cached;
  }

  function isProgramReplacement(prev, next) {
    if (!prev || prev === next) return false;
    const prevHasId = prev.programId !== undefined && prev.programId !== null;
    const nextHasId = next.programId !== undefined && next.programId !== null;
    if (prevHasId || nextHasId) {
      return prevHasId && nextHasId ? prev.programId !== next.programId : true;
    }
    const prevFinal = typeof prev.final === "boolean" ? prev.final : !prev.streaming;
    return prevFinal;
  }

  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const toNum = v => typeof v === "number" && Number.isFinite(v) ? v : (typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : 0);
  const safeText = v => {
    if (v === null || v === undefined) return "";
    if (typeof v === "string") return v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (typeof v === "object") return Array.isArray(v) ? "[Array]" : "[Object]";
    if (typeof v === "function") return "[Function]";
    return String(v);
  };
  const safeLeafText = v => {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    return safeText(v);
  };
  function isValidRangeSpec(min, max, step) {
    if (root.__ccuiCore?.isFiniteNumeric && root.__ccuiCore?.createRangeGrid) {
      return root.__ccuiCore.isFiniteNumeric(min)
        && root.__ccuiCore.isFiniteNumeric(max)
        && root.__ccuiCore.isFiniteNumeric(step)
        && Boolean(root.__ccuiCore.createRangeGrid({ min, max, step }));
    }
    return [min, max, step].every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e12)
      && step > 0 && min < max && step <= max - min + 1e-12 * Math.max(1, Math.abs(min), Math.abs(max));
  }
  function addDec(a, b) {
    if (root.__ccuiCore?.addDecimal) return root.__ccuiCore.addDecimal(a, b);
    const sum = a + b;
    if (!Number.isFinite(sum)) return sum;
    const rounded = Number(sum.toPrecision(15));
    return rounded === 0 ? 0 : rounded;
  }
  function snapToStepGrid(min, max, step, value) {
    if (typeof value !== "number" || !Number.isFinite(value) || !isValidRangeSpec(min, max, step)) return value;
    if (root.__ccuiCore?.snapToStepGrid) return root.__ccuiCore.snapToStepGrid(min, max, step, value);
    const clamped = Math.min(max, Math.max(min, value));
    const maxK = Math.floor((max - min) / step + 1e-12);
    if (maxK < 1 || !Number.isFinite(maxK)) return clamped === 0 ? 0 : clamped;
    const k = Math.min(maxK, Math.max(0, Math.round((clamped - min) / step)));
    const snapped = Number((min + k * step).toPrecision(15));
    return Number.isFinite(snapped) ? (snapped === 0 ? 0 : snapped) : clamped;
  }

  function flatKids(list, out = [], depth = 0, ancestors = new Set(), max = MAX_LOWERED_NODES) {
    if (list === null || list === undefined || typeof list === "boolean") return out;
    if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded.");
    if (Array.isArray(list)) {
      if (ancestors.has(list)) throw Error("CCUI circular children array.");
      if (list.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
      ancestors.add(list);
      try {
        for (let i = 0; i < list.length; i++) flatKids(list[i], out, depth + 1, ancestors, max);
      } finally {
        ancestors.delete(list);
      }
      return out;
    }
    if (out.length >= max) throw Error("CCUI rendered node limit exceeded.");
    out.push(list);
    return out;
  }

  const prim = (p, props, children, key, lowerBudget) => {
    if (lowerBudget && ++lowerBudget.count > lowerBudget.max) throw Error("CCUI rendered node limit exceeded.");
    const out = { $p: p, props: props || {}, children: flatKids(children, [], 0, new Set(), lowerBudget ? lowerBudget.max : MAX_LOWERED_NODES) };
    const k = key !== undefined ? key : out.props.key;
    if (k !== undefined) out.key = safeText(k);
    return out;
  };
  const textOf = children => {
    let out = "";
    for (const c of flatKids(children)) {
      if (typeof c === "string" || typeof c === "number") {
        const s = String(c);
        if (out.length + s.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
        out += s;
      }
    }
    return out;
  };
  const normOpts = opts => (Array.isArray(opts) ? opts : []).slice(0, 64).map(o => typeof o === "string" || typeof o === "number"
    ? { label: String(o), value: o }
    : isObj(o) ? { label: safeText(o.label ?? o.value ?? ""), value: o.value, ...(o.disabled ? { disabled: true } : {}) } : null).filter(Boolean);

  function validateVNodeTree(tree, maxNodes = MAX_LOWERED_NODES) {
    let count = 0;
    const ancestors = new Set();
    function walk(node, depth) {
      if (node === null || node === undefined || typeof node === "boolean") return;
      if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded.");
      if (++count > maxNodes) throw Error("CCUI rendered node limit exceeded.");
      if (typeof node === "string" || typeof node === "number") return;
      if (typeof node !== "object") return;
      if (ancestors.has(node)) throw Error("CCUI circular rendered node.");
      ancestors.add(node);
      try {
        if (Array.isArray(node.children)) {
          for (let i = 0; i < node.children.length; i++) walk(node.children[i], depth + 1);
        }
      } finally {
        ancestors.delete(node);
      }
    }
    for (let i = 0; i < tree.length; i++) walk(tree[i], 0);
  }

  // --- Declarative lowering of 66 public JSX components -> 14 atomic primitives ---
  function lower(tag, props, children, rt, sid, lowerBudget = { count: 0, max: MAX_LOWERED_NODES }, siteKey = undefined) {
    const emit = (kind, pr, ch, key) => prim(kind, pr, ch, key, lowerBudget);
    const p = props || {};
    const kids = flatKids(children, [], 0, new Set(), lowerBudget.max);
    const explicitKey = p.key !== undefined ? safeText(p.key) : undefined;
    const staticId = typeof sid === "string" && sid ? sid : "";
    const hint = p.valueKey !== undefined && p.valueKey !== null && safeText(p.valueKey) !== ""
      ? `${tag}:${safeText(p.valueKey)}${staticId ? `:${staticId}` : ""}`
      : (staticId ? `${tag}::${staticId}` : undefined);
    const w = (node) => {
      if (!node || typeof node !== "object") return node;
      if (explicitKey !== undefined) return { ...node, key: explicitKey };
      if (hint !== undefined) return { ...node, hint };
      return node;
    };
    const bindVal = (fallback) => p.valueKey ? rt.useValue(safeText(p.valueKey), p.defaultValue ?? p.value ?? fallback)
      : [p.value ?? fallback, p.onChange];
    const widgetState = (initial) => {
      if (typeof rt.useWidgetState !== "function") return rt.useState(initial);
      const base = explicitKey !== undefined ? `${tag}:k:${explicitKey}`
        : (p.valueKey !== undefined && p.valueKey !== null && safeText(p.valueKey) !== "" ? `${tag}:vk:${safeText(p.valueKey)}`
        : (siteKey ? `${tag}:${siteKey}` : `${tag}:t:${staticId || safeText(p.title || p.label || "")}`));
      return rt.useWidgetState(base, initial);
    };

    switch (tag) {
      case "": return kids;
      // 1. Layout (10) -> box / divider
      case "Stack": return w(emit("box", { variant: "stack", gap: p.gap ?? 10, align: p.align, justify: p.justify }, kids));
      case "Row": return w(emit("box", { variant: "row", gap: p.gap ?? 8, align: p.align ?? "center", justify: p.justify, wrap: p.wrap !== false }, kids));
      case "Grid": return w(emit("box", { variant: "grid", columns: p.columns ?? 2, gap: p.gap ?? 10, align: p.align }, kids));
      case "Card": return w(emit("box", { variant: "card", title: p.title, subtitle: p.subtitle, tone: p.tone, gap: p.gap ?? 10 }, kids));
      case "Section": return w(emit("box", { variant: "section", title: p.title, subtitle: p.subtitle, gap: p.gap ?? 8 }, kids));
      case "SplitPane": return w(emit("box", { variant: "split", ratio: p.ratio ?? "1fr 1fr", gap: p.gap ?? 12 }, kids));
      case "ScrollArea": return w(emit("box", { variant: "scroll", maxHeight: p.maxHeight ?? 260, gap: p.gap ?? 8 }, kids));
      case "Center": return w(emit("box", { variant: "center", gap: p.gap ?? 8 }, kids));
      case "Spacer": return w(emit("box", { variant: "spacer", size: p.size ?? 8 }, []));
      case "Divider": return w(emit("divider", { label: p.label }, []));
      // 2. Typography & Feedback (10) -> text / box / markdown
      case "Heading": return w(emit("text", { variant: "heading", level: p.level ?? 2, tone: p.tone, text: p.text ?? textOf(kids) }, []));
      case "Text": return w(emit("text", { variant: "body", tone: p.tone, bold: p.bold, mono: p.mono, text: p.text ?? textOf(kids) }, []));
      case "Badge": return w(emit("text", { variant: "badge", tone: p.tone, text: p.text ?? p.label ?? textOf(kids) }, []));
      case "Tag": return w(emit("text", { variant: "tag", tone: p.tone, text: p.text ?? p.label ?? textOf(kids), onRemove: p.onRemove }, []));
      case "Kbd": return w(emit("text", { variant: "kbd", text: p.text ?? textOf(kids) }, []));
      case "Callout": return w(emit("box", { variant: "callout", title: p.title, tone: p.tone ?? "info", gap: 6 }, kids.length ? kids : (p.text ? [emit("text", { variant: "body", text: p.text }, [])] : [])));
      case "Alert": return w(emit("box", { variant: "alert", title: p.title, tone: p.tone ?? "warn", gap: 6 }, kids.length ? kids : (p.text ? [emit("text", { variant: "body", text: p.text }, [])] : [])));
      case "EmptyState": return w(emit("box", { variant: "empty", title: p.title || "No items", subtitle: p.description || p.subtitle }, kids));
      case "KeyValue": {
        const items = Array.isArray(p.items) ? p.items.slice(0, 40) : [];
        return w(emit("box", { variant: "kv", gap: 6 }, items.map((it, i) =>
          emit("box", { variant: "kvRow", key: String(i) }, [
            emit("text", { variant: "muted", text: safeText(it?.label ?? "") }, []),
            emit("text", { variant: "body", bold: true, tone: it?.tone, text: safeText(it?.value ?? "") }, []),
          ]))));
      }
      case "Markdown": return w(emit("markdown", { text: safeText(p.text ?? textOf(kids)) }, []));
      // 3. Form Controls (16) -> field (+ composites)
      case "Slider": {
        const min = toNum(p.min ?? 0), max = toNum(p.max ?? 100), step = toNum(p.step ?? 1);
        const [rawV, set] = bindVal(min);
        const snap = rt.snapRange || snapToStepGrid;
        const validRange = isValidRangeSpec(min, max, step);
        const v = validRange ? snap(min, max, step, toNum(rawV)) : toNum(rawV);
        const boundKey = p.valueKey ? safeText(p.valueKey)
          : (typeof set === "function" ? (set[STATE_KEY] || (typeof set[WRAPPER_STATE_KEY] === "function" ? set[WRAPPER_STATE_KEY]() : set[WRAPPER_STATE_KEY])) : undefined);
        if (boundKey && validRange) {
          rt.registerRange?.(boundKey, { min, max, step });
          if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, rawV)) rt.scheduleNormalize?.(boundKey, v);
        }
        const onChange = set ? (val => {
          const rawNum = toNum(val);
          const snapped = validRange ? snap(min, max, step, rawNum) : rawNum;
          if (set[STATE_KEY]) set(snapped, rawNum);
          else set(snapped);
        }) : undefined;
        return w(emit("field", { kind: "slider", label: p.label, min, max, step, unit: p.unit, value: v, disabled: p.disabled, onChange }, []));
      }
      case "RangeSlider": {
        const min = toNum(p.min ?? 0), max = toNum(p.max ?? 100), step = toNum(p.step ?? 1) || 1;
        const snap = rt.snapRange || snapToStepGrid;
        const [pair, set] = bindVal([min, max]);
        const lo = snap(min, max, step, Array.isArray(pair) ? toNum(pair[0]) : min);
        const hi = snap(min, max, step, Array.isArray(pair) ? toNum(pair[1]) : max);
        return w(emit("box", { variant: "card", title: p.label, subtitle: `${lo}${p.unit ? " " + p.unit : ""} – ${hi}${p.unit ? " " + p.unit : ""}`, gap: 6 }, [
          emit("field", { key: "lo", kind: "slider", label: p.minLabel || "Min", min, max, step, unit: p.unit, value: lo, disabled: p.disabled, onChange: v => set?.([Math.min(snap(min, max, step, toNum(v)), hi), hi]) }, []),
          emit("field", { key: "hi", kind: "slider", label: p.maxLabel || "Max", min, max, step, unit: p.unit, value: hi, disabled: p.disabled, onChange: v => set?.([lo, Math.max(snap(min, max, step, toNum(v)), lo)]) }, []),
        ]));
      }
      case "Input": {
        const [v, set] = bindVal("");
        return w(emit("field", { kind: p.inputType || p.type || "text", label: p.label, value: v, placeholder: p.placeholder, min: p.min, max: p.max, step: p.step, disabled: p.disabled, onChange: set }, []));
      }
      case "NumberInput": {
        const [v, set] = bindVal(p.min ?? 0);
        const rawStep = p.step !== undefined ? toNum(p.step) : 1;
        const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
        const hasMin = p.min !== undefined && p.min !== null && p.min !== "" && Number.isFinite(Number(p.min));
        const hasMax = p.max !== undefined && p.max !== null && p.max !== "" && Number.isFinite(Number(p.max));
        const minVal = hasMin ? Number(p.min) : -Infinity;
        const maxVal = hasMax ? Number(p.max) : Infinity;
        const boundsValid = !(hasMin && hasMax && minVal > maxVal);
        const clampN = n => {
          let out = toNum(n);
          if (boundsValid) {
            if (hasMin) out = Math.max(minVal, out);
            if (hasMax) out = Math.min(maxVal, out);
          }
          return Object.is(out, -0) ? 0 : out;
        };
        const onInput = val => {
          const n = toNum(val);
          if (boundsValid && ((hasMin && n < minVal) || (hasMax && n > maxVal))) return false;
          set?.(Object.is(n, -0) ? 0 : n);
          return true;
        };
        const onBlur = val => {
          const clamped = clampN(val);
          const curNum = typeof v === "number" && Number.isFinite(v) ? v
            : (typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : NaN);
          if (!Object.is(clamped, curNum)) set?.(clamped);
        };
        return w(emit("box", { variant: "row", gap: 6, align: "end", wrap: false }, [
          emit("field", { key: "num", kind: "number", label: p.label, value: v, min: p.min, max: p.max, step, unit: p.unit, disabled: p.disabled, onChange: onInput, onBlur }, []),
          emit("button", { key: "dec", label: "−", variant: "secondary", disabled: p.disabled, onClick: () => set?.(clampN(addDec(toNum(v), -step))) }, []),
          emit("button", { key: "inc", label: "+", variant: "secondary", disabled: p.disabled, onClick: () => set?.(clampN(addDec(toNum(v), step))) }, []),
        ]));
      }
      case "Textarea": {
        const [v, set] = bindVal("");
        return w(emit("field", { kind: "textarea", label: p.label, value: v, placeholder: p.placeholder, disabled: p.disabled, onChange: set }, []));
      }
      case "Checkbox": {
        const [v, set] = bindVal(Boolean(p.checked ?? p.value));
        const val = p.valueKey ? Boolean(v) : Boolean(p.checked ?? v);
        return w(emit("field", { kind: "checkbox", label: p.label, value: val, disabled: p.disabled, onChange: set }, []));
      }
      case "Switch": {
        const [v, set] = bindVal(Boolean(p.checked ?? p.value));
        const val = p.valueKey ? Boolean(v) : Boolean(p.checked ?? v);
        return w(emit("field", { kind: "switch", label: p.label, value: val, disabled: p.disabled, onChange: set }, []));
      }
      case "Select": {
        const opts = normOpts(p.options);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(emit("field", { kind: "select", label: p.label, options: opts, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "RadioGroup": {
        const opts = normOpts(p.options);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(emit("field", { kind: "radio", label: p.label, options: opts, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "SegmentedControl": {
        const opts = normOpts(p.options || p.items);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(emit("switcher", { kind: "segmented", label: p.label, items: opts, value: v, disabled: Boolean(p.disabled), onChange: set }, []));
      }
      case "DatePicker": {
        const [v, set] = bindVal("");
        return w(emit("field", { kind: "date", label: p.label, value: v, min: p.min, max: p.max, disabled: p.disabled, onChange: set }, []));
      }
      case "TimePicker": {
        const [v, set] = bindVal("");
        return w(emit("field", { kind: "time", label: p.label, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "ColorPicker": {
        const [v, set] = bindVal("#257de0");
        return w(emit("field", { kind: "color", label: p.label, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "Combobox": {
        const opts = normOpts(p.options);
        const [q, setQ] = widgetState("");
        const [v, set] = bindVal(opts[0]?.value ?? "");
        const filtered = q ? opts.filter(o => o.label.toLowerCase().includes(safeText(q).toLowerCase())) : opts;
        return w(emit("box", { variant: "stack", gap: 6 }, [
          emit("field", { key: "filter", kind: "text", label: p.label, placeholder: p.placeholder || "Filter…", value: q, onChange: setQ }, []),
          emit("field", { key: "select", kind: "select", label: "", options: filtered.length ? filtered : opts, value: v, disabled: p.disabled, onChange: set }, []),
        ]));
      }
      case "MultiSelect": {
        const opts = normOpts(p.options);
        const [cur, set] = bindVal([]);
        const selected = Array.isArray(cur) ? cur : [];
        const toggle = val => {
          const has = selected.includes(val);
          set?.(has ? selected.filter(x => x !== val) : [...selected, val]);
        };
        return w(emit("box", { variant: "stack", gap: 6 }, [
          ...(p.label ? [emit("text", { key: "lbl", variant: "muted", text: safeText(p.label) }, [])] : []),
          emit("box", { key: "opts", variant: "row", gap: 6, wrap: true }, opts.map(o =>
            emit("button", { key: `opt:${typeof o.value}:${safeText(o.value)}`, label: o.label, variant: selected.includes(o.value) ? "primary" : "secondary", pressed: selected.includes(o.value), disabled: Boolean(p.disabled || o.disabled), onClick: () => toggle(o.value) }, []))),
        ]));
      }
      case "TagInput": {
        const [draft, setDraft] = widgetState("");
        const [cur, set] = bindVal([]);
        const tags = Array.isArray(cur) ? cur.slice(0, 32) : [];
        const add = () => {
          const clean = safeText(draft || "").trim().slice(0, 200);
          if (!clean || tags.includes(clean) || tags.length >= 32) return;
          set?.([...tags, clean]); setDraft("");
        };
        return w(emit("box", { variant: "stack", gap: 6 }, [
          emit("box", { key: "bar", variant: "row", gap: 6, align: "end", wrap: false }, [
            emit("field", { key: "draft", kind: "text", label: p.label, placeholder: p.placeholder || "Add tag…", value: draft, onChange: setDraft }, []),
            emit("button", { key: "add", label: p.addLabel || "Add", variant: "secondary", onClick: add }, []),
          ]),
          emit("box", { key: "tags", variant: "row", gap: 6, wrap: true }, tags.map((t, i) =>
            emit("text", { variant: "tag", key: `tag:${safeText(t)}:${i}`, text: safeText(t), onRemove: () => set?.(tags.filter((_, idx) => idx !== i)) }, []))),
        ]));
      }
      // 4. Actions (5) -> button / box
      case "Button": return w(emit("button", { label: p.label ?? textOf(kids) ?? "Action", variant: p.variant ?? "secondary", disabled: p.disabled, onClick: p.onClick }, []));
      case "IconButton": return w(emit("button", { label: p.icon || p.label || "•", ariaLabel: p.label || p.ariaLabel, variant: p.variant ?? "ghost", disabled: p.disabled, onClick: p.onClick }, []));
      case "CopyButton": return w(emit("button", { label: p.label || "Copy", variant: p.variant ?? "secondary", copyText: safeText(p.text ?? p.value ?? ""), disabled: p.disabled }, []));
      case "ToggleButton": {
        const [on, set] = bindVal(Boolean(p.pressed ?? p.value));
        const active = p.valueKey ? Boolean(on) : Boolean(p.pressed ?? on);
        return w(emit("button", { label: p.label ?? textOf(kids), variant: active ? "primary" : "secondary", pressed: active, disabled: p.disabled, onClick: () => set?.(!active) }, []));
      }
      case "ConfirmBar": return w(emit("box", { variant: "callout", tone: p.tone || "warn", gap: 8 }, [
        emit("text", { variant: "body", text: safeText(p.message || "Confirm this action?") }, []),
        emit("box", { variant: "row", gap: 6 }, [
          emit("button", { label: p.confirmLabel || "Confirm", variant: "primary", onClick: p.onConfirm }, []),
          ...(p.onCancel ? [emit("button", { label: p.cancelLabel || "Cancel", variant: "ghost", onClick: p.onCancel }, [])] : []),
        ]),
      ]));
      // 5. Navigation & Overlays (10) -> switcher / disclosure
      case "Tabs": {
        const items = normOpts(p.items || p.options);
        const [cur, set] = p.valueKey
          ? rt.useValue(safeText(p.valueKey), p.defaultValue ?? items[0]?.value ?? "")
          : (p.value !== undefined ? [p.value, p.onChange] : widgetState(p.defaultValue ?? items[0]?.value ?? ""));
        const filtered = kids.filter(k => !k || k.$p !== "tabPanel" || k.props.value === cur);
        return w(emit("box", { variant: "stack", gap: 8 }, [
          emit("switcher", { key: "tabs-bar", kind: "tabs", label: p.label, items, value: cur, disabled: Boolean(p.disabled), onChange: set }, []),
          ...filtered.map((k, idx) => (k?.$p === "tabPanel" ? emit("box", { key: `tab:${safeText(k.props.value ?? idx)}`, variant: "stack", gap: 8 }, k.children) : k)),
        ]));
      }
      case "TabPanel": return w(emit("tabPanel", { value: p.value }, kids));
      case "Accordion":
      case "Collapsible": {
        const [open, set] = p.open !== undefined ? [Boolean(p.open), p.onToggle] : widgetState(Boolean(p.defaultOpen));
        return w(emit("disclosure", { kind: "accordion", title: p.title || p.label || "Details", open: Boolean(open), onToggle: set }, kids));
      }
      case "Stepper": {
        const steps = normOpts(p.steps || p.items);
        const [idx, set] = p.active !== undefined ? [toNum(p.active), p.onChange] : widgetState(0);
        return w(emit("switcher", { kind: "stepper", items: steps, value: idx, disabled: Boolean(p.disabled), onChange: set }, kids));
      }
      case "Carousel": {
        const slides = Array.isArray(p.items) && p.items.length ? p.items : kids;
        const [idx, set] = widgetState(0);
        const safeIdx = slides.length ? Math.max(0, Math.min(slides.length - 1, toNum(idx))) : 0;
        const current = slides[safeIdx];
        const body = current && typeof current === "object" && current.$p ? [current]
          : isObj(current) ? [emit("box", { variant: "card", title: current.title, subtitle: current.subtitle }, current.text ? [emit("text", { variant: "body", text: safeText(current.text) }, [])] : [])]
          : [emit("text", { variant: "body", text: safeText(current ?? "") }, [])];
        return w(emit("box", { variant: "stack", gap: 8 }, [
          ...body,
          emit("box", { variant: "row", gap: 8, justify: "between" }, [
            emit("button", { label: "←", variant: "secondary", disabled: safeIdx <= 0, onClick: () => set(safeIdx - 1) }, []),
            emit("text", { variant: "muted", text: `${slides.length ? safeIdx + 1 : 0} / ${slides.length}` }, []),
            emit("button", { label: "→", variant: "secondary", disabled: safeIdx >= slides.length - 1, onClick: () => set(safeIdx + 1) }, []),
          ]),
        ]));
      }
      case "Modal":
      case "Drawer":
      case "Popover":
      case "Tooltip": {
        const [open, set] = p.open !== undefined ? [Boolean(p.open), p.onOpenChange] : widgetState(false);
        return w(emit("disclosure", { kind: tag.toLowerCase(), title: p.title || p.label, triggerLabel: p.triggerLabel || p.label || tag, text: p.text, open: Boolean(open), onToggle: set }, kids));
      }
      // 6. Data Viz, Developer & Media (16)
      case "Metric": return w(emit("metric", { kind: "metric", label: p.label, value: p.value, unit: p.unit, tone: p.tone }, []));
      case "StatCard": return w(emit("metric", { kind: "stat", label: p.label, value: p.value, delta: p.delta, unit: p.unit, tone: p.tone, values: p.sparkline }, []));
      case "Progress": return w(emit("metric", { kind: "progress", label: p.label, value: p.value, max: p.max ?? 100, tone: p.tone }, []));
      case "RingProgress": return w(emit("metric", { kind: "ring", label: p.label, value: p.value, max: p.max ?? 100, tone: p.tone, unit: p.unit }, []));
      case "Sparkline": return w(emit("metric", { kind: "sparkline", label: p.label, values: p.values || p.data || [], tone: p.tone }, []));
      case "Chart": return w(emit("chart", { kind: p.kind || "line", label: p.label, labels: p.labels, series: p.series, data: p.data, height: p.height, unit: p.unit, onSelect: p.onSelect }, []));
      case "DataTable": return w(emit("table", { label: p.label, columns: p.columns, rows: p.rows, searchable: p.searchable, sortable: p.sortable, pageSize: p.pageSize, selectedRow: p.selectedRow, onSelect: p.onSelect }, []));
      case "ComparisonMatrix": return w(emit("table", { label: p.label || p.title, columns: p.columns, rows: p.rows, searchable: false, sortable: Boolean(p.sortable), compact: true }, []));
      case "Diagram": return w(emit("diagram", { label: p.label, direction: p.direction || "LR", nodes: p.nodes, edges: p.edges, selectedId: p.selectedId, onSelect: p.onSelect }, []));
      case "CodeBlock": return w(emit("code", { kind: "code", code: safeText(p.code ?? textOf(kids)), language: p.language, title: p.title, copyable: p.copyable !== false }, []));
      case "DiffViewer": return w(emit("code", { kind: "diff", before: safeText(p.before ?? ""), after: safeText(p.after ?? ""), title: p.title }, []));
      case "TreeView": {
        const ancestors = new Set();
        const renderBranch = (item, depth, idx) => {
          if (depth > 5) return null;
          if (!isObj(item) && !Array.isArray(item)) return emit("text", { variant: "code", text: safeLeafText(item) }, []);
          if (ancestors.has(item)) return emit("text", { variant: "code", text: "[Circular]" }, []);
          ancestors.add(item);
          try {
            const entries = Array.isArray(item)
              ? item.slice(0, 32).map((v, i) => [`[${i}]`, v])
              : Object.entries(item).slice(0, 32);
            const rows = [];
            for (let i = 0; i < entries.length; i++) {
              const [k, v] = entries[i];
              if (isObj(v) || Array.isArray(v)) {
                if (ancestors.has(v)) {
                  rows.push(emit("box", { variant: "kvRow", key: `${depth}-${idx}-${i}` }, [
                    emit("text", { variant: "muted", text: safeLeafText(k) }, []),
                    emit("text", { variant: "code", text: "[Circular]" }, []),
                  ]));
                } else {
                  const count = Array.isArray(v) ? v.length : Object.keys(v).length;
                  const child = renderBranch(v, depth + 1, i);
                  rows.push(emit("disclosure", { kind: "accordion", title: `${safeLeafText(k)} (${count})`, open: depth < 1 }, child ? [child] : []));
                }
              } else {
                rows.push(emit("box", { variant: "kvRow", key: `${depth}-${idx}-${i}` }, [
                  emit("text", { variant: "muted", text: safeLeafText(k) }, []),
                  emit("text", { variant: "code", text: safeLeafText(v) }, []),
                ]));
              }
            }
            return emit("box", { variant: "stack", gap: 4 }, rows);
          } finally {
            ancestors.delete(item);
          }
        };
        return w(emit("box", { variant: "card", title: p.title, gap: 6 }, [renderBranch(p.data ?? {}, 0, 0)].filter(Boolean)));
      }
      case "Timeline": {
        const items = Array.isArray(p.items) ? p.items.slice(0, 32) : [];
        return w(emit("box", { variant: "timeline", gap: 8 }, items.map((it, i) =>
          emit("box", { variant: "timelineItem", tone: it?.tone, key: String(i) }, [
            emit("box", { variant: "row", gap: 8, justify: "between" }, [
              emit("text", { variant: "body", bold: true, text: safeText(it?.title ?? "") }, []),
              ...(it?.time ? [emit("text", { variant: "muted", text: safeText(it.time) }, [])] : []),
            ]),
            ...(it?.detail ? [emit("text", { variant: "muted", text: safeText(it.detail) }, [])] : []),
          ]))));
      }
      case "EditableList": {
        const [draft, setDraft] = widgetState("");
        const [list, set] = bindVal([]);
        const items = Array.isArray(list) ? list.slice(0, 48) : [];
        const toListItem = (x, nextDone) => {
          if (isObj(x)) {
            const text = safeText(x.text ?? x.label ?? "").slice(0, 200);
            const id = x.id !== undefined && x.id !== null ? safeText(x.id).slice(0, 64) : undefined;
            return id !== undefined ? { id, text, done: nextDone } : { text, done: nextDone };
          }
          return { text: safeText(x).slice(0, 200), done: nextDone };
        };
        const cleanExisting = x => (isObj(x) ? toListItem(x, Boolean(x.done)) : x);
        const add = () => {
          const clean = safeText(draft || "").trim().slice(0, 200);
          if (!clean || items.length >= 48) return;
          set?.([...items.map(cleanExisting), { id: String(Date.now()), text: clean, done: false }]); setDraft("");
        };
        return w(emit("box", { variant: "stack", gap: 8 }, [
          emit("box", { key: "bar", variant: "row", gap: 6, align: "end", wrap: false }, [
            emit("field", { key: "draft", kind: "text", label: p.label, placeholder: p.placeholder || "Add item…", value: draft, onChange: setDraft }, []),
            emit("button", { key: "add", label: p.addLabel || "Add", variant: "primary", onClick: add }, []),
          ]),
          ...items.map((it, i) => {
            const label = isObj(it) ? safeText(it.text ?? it.label ?? "") : safeText(it);
            const done = isObj(it) ? Boolean(it.done) : false;
            return emit("box", { variant: "row", gap: 6, justify: "between", key: safeText(isObj(it) && it.id ? it.id : i) }, [
              emit("field", { key: "chk", kind: "checkbox", label, value: done, onChange: v => set?.(items.map((x, j) => j === i ? toListItem(x, Boolean(v)) : cleanExisting(x))) }, []),
              emit("button", { key: "rm", label: "×", variant: "ghost", ariaLabel: "Remove", onClick: () => set?.(items.filter((_, j) => j !== i).map(cleanExisting)) }, []),
            ]);
          }),
        ]));
      }
      case "Image": return w(emit("media", { kind: "image", src: p.src, asset: p.asset, alt: p.alt || p.label || "", loading: Boolean(p.loading) }, []));
      default: return null;
    }
  }

  // --- Fuel-bounded AST evaluator ---
  function createInstance({ readValue, writeValue, onAction, onRerender, snapRange, registerRange, clearRanges }) {
    let localSlots = [], memoSlots = [], timers = [];
    const widgetSlots = new Map();
    let currentProgram = null;
    let inEvent = false;
    let renderDepth = 0, eventDepth = 0, timerDepth = 0, callDepth = 0;
    const makeBudget = () => ({ fuel: 0, nodes: 0, lower: { count: 0, max: MAX_LOWERED_NODES } });
    let budget = makeBudget();
    const owned = new WeakSet();
    const safeFacades = new WeakSet();

    const own = v => {
      if (v && typeof v === "object") owned.add(v);
      return v;
    };

    function tick(cost = 1) {
      budget.fuel += cost;
      if (budget.fuel > MAX_FUEL) throw Error("CCUI execution budget exceeded.");
    }

    function checkString(s) {
      if (typeof s === "string" && s.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
      return s;
    }

    function checkArray(a) {
      if (a.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
      return a;
    }

    function boundedArrayToString(arr, depth, ancestors, state) {
      if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded.");
      if (ancestors.has(arr)) return "";
      checkArray(arr);
      ancestors.add(arr);
      const parts = [];
      try {
        for (let i = 0; i < arr.length; i++) {
          tick();
          if (i > 0) {
            state.len += 1;
            if (state.len > MAX_STRING) throw Error("CCUI string budget exceeded.");
          }
          const item = arr[i];
          let piece;
          if (item === null || item === undefined) piece = "";
          else if (Array.isArray(item)) piece = boundedArrayToString(item, depth + 1, ancestors, state);
          else {
            piece = typeof item === "string" ? checkString(item)
              : (typeof item === "object" ? "[object Object]" : (typeof item === "function" ? "[Function]" : checkString(String(item))));
            state.len += piece.length;
            if (state.len > MAX_STRING) throw Error("CCUI string budget exceeded.");
          }
          parts.push(piece);
        }
        return parts.join(",");
      } finally {
        ancestors.delete(arr);
      }
    }

    function safeToString(v) {
      if (v === null) return "null";
      if (v === undefined) return "undefined";
      if (typeof v === "string") return checkString(v);
      if (typeof v === "number" || typeof v === "boolean") return String(v);
      if (typeof v === "symbol") return String(v);
      if (Array.isArray(v)) return boundedArrayToString(v, 0, new Set(), { len: 0 });
      if (typeof v === "object") return "[object Object]";
      if (typeof v === "function") return "[Function]";
      return checkString(String(v));
    }

    function safeToNumber(v) {
      if (typeof v === "number") return v;
      if (typeof v === "string") return Number(checkString(v));
      if (typeof v === "boolean" || v === null || v === undefined) return Number(v);
      if (Array.isArray(v)) return Number(safeToString(v));
      return NaN;
    }

    function safeAdd(l, r) {
      if (typeof l === "number" && typeof r === "number") return l + r;
      if (typeof l === "string" || typeof r === "string"
        || (typeof l === "object" && l !== null) || (typeof r === "object" && r !== null)
        || typeof l === "function" || typeof r === "function") {
        const ls = typeof l === "string" ? checkString(l) : safeToString(l);
        const rs = typeof r === "string" ? checkString(r) : safeToString(r);
        if (ls.length + rs.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
        return ls + rs;
      }
      return l + r;
    }

    function safeCompare(op, l, r) {
      const lObj = (typeof l === "object" && l !== null) || typeof l === "function";
      const rObj = (typeof r === "object" && r !== null) || typeof r === "function";
      if (op === "==" || op === "!=") {
        if (lObj && rObj) return op === "==" ? l === r : l !== r;
        const lv = lObj ? safeToString(l) : l;
        const rv = rObj ? safeToString(r) : r;
        return op === "==" ? lv == rv : lv != rv;
      }
      const lv = lObj ? safeToString(l) : l;
      const rv = rObj ? safeToString(r) : r;
      if (op === "<") return lv < rv;
      if (op === "<=") return lv <= rv;
      if (op === ">") return lv > rv;
      return lv >= rv;
    }

    function safeReplace(str, search, replacement, all) {
      checkString(str);
      const needle = safeToString(search);
      const repl = safeToString(replacement);
      if (!all) {
        tick();
        if (needle === "") {
          if (repl.length + str.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
          return repl + str;
        }
        const idx = str.indexOf(needle);
        if (idx < 0) return str;
        if (str.length - needle.length + repl.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
        return str.slice(0, idx) + repl + str.slice(idx + needle.length);
      }
      if (needle === "") {
        const outLen = str.length + (str.length + 1) * repl.length;
        if (outLen > MAX_STRING) throw Error("CCUI string budget exceeded.");
        if (repl === "") { tick(); return str; }
        let out = repl;
        for (let i = 0; i < str.length; i++) {
          tick();
          out += str[i] + repl;
        }
        return out;
      }
      let out = "", pos = 0;
      while (true) {
        tick();
        const idx = str.indexOf(needle, pos);
        if (idx < 0) {
          const tail = str.slice(pos);
          if (out.length + tail.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
          return out + tail;
        }
        const segLen = idx - pos;
        if (out.length + segLen + repl.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
        out += str.slice(pos, idx) + repl;
        pos = idx + needle.length;
      }
    }

    function cloneIntoOwned(v, depth = 0, seen = new Set()) {
      if (v === null || typeof v !== "object") return typeof v === "string" ? checkString(v) : v;
      if (depth > MAX_DEPTH || seen.has(v)) return undefined;
      seen.add(v);
      try {
        if (Array.isArray(v)) {
          const len = Math.min(v.length, MAX_ARRAY);
          const out = own([]);
          for (let i = 0; i < len; i++) {
            tick();
            out.push(cloneIntoOwned(v[i], depth + 1, seen));
          }
          return out;
        }
        const out = own(Object.create(null));
        const keys = Object.keys(v).slice(0, MAX_OBJECT_KEYS);
        for (let i = 0; i < keys.length; i++) {
          tick();
          const k = keys[i];
          if (FORBIDDEN.has(k)) continue;
          out[k] = cloneIntoOwned(v[k], depth + 1, seen);
        }
        return out;
      } finally {
        seen.delete(v);
      }
    }

    function safeJsonStringify(val, replacer, space) {
      tick();
      let indentUnit = "";
      if (typeof space === "number" && Number.isFinite(space)) {
        indentUnit = " ".repeat(Math.max(0, Math.min(10, Math.trunc(space))));
      } else if (typeof space === "string") {
        indentUnit = checkString(space).slice(0, 10);
      }
      let allowKeys = null;
      if (Array.isArray(replacer)) {
        checkArray(replacer);
        allowKeys = new Set();
        for (let i = 0; i < replacer.length; i++) {
          tick();
          const item = replacer[i];
          if (typeof item === "string" || typeof item === "number") allowKeys.add(String(item));
        }
      }
      let nodes = 0, outLen = 0;
      const parts = [];
      const ancestors = new Set();
      const emitChunk = s => {
        outLen += s.length;
        if (outLen > MAX_STRING) throw Error("CCUI string budget exceeded.");
        parts.push(s);
      };
      const isSerializable = v => v !== undefined && typeof v !== "function" && typeof v !== "symbol";

      function serialize(v, depth) {
        tick();
        if (++nodes > MAX_JSON_NODES) throw Error("CCUI JSON budget exceeded.");
        if (depth > MAX_DEPTH) throw Error("CCUI JSON depth limit exceeded.");
        if (v === null) { emitChunk("null"); return true; }
        const t = typeof v;
        if (t === "boolean") { emitChunk(v ? "true" : "false"); return true; }
        if (t === "number") { emitChunk(Number.isFinite(v) ? String(v) : "null"); return true; }
        if (t === "string") { checkString(v); emitChunk(JSON.stringify(v)); return true; }
        if (t !== "object") return false;
        if (ancestors.has(v)) throw TypeError("Converting circular structure to JSON");
        ancestors.add(v);
        try {
          if (Array.isArray(v)) {
            checkArray(v);
            if (v.length === 0) { emitChunk("[]"); return true; }
            emitChunk("[");
            const innerIndent = indentUnit ? "\n" + indentUnit.repeat(depth + 1) : "";
            const closeIndent = indentUnit ? "\n" + indentUnit.repeat(depth) : "";
            for (let i = 0; i < v.length; i++) {
              if (i > 0) emitChunk(",");
              if (innerIndent) emitChunk(innerIndent);
              const item = v[i];
              if (!isSerializable(item)) {
                tick();
                if (++nodes > MAX_JSON_NODES) throw Error("CCUI JSON budget exceeded.");
                emitChunk("null");
              } else {
                serialize(item, depth + 1);
              }
            }
            if (closeIndent) emitChunk(closeIndent);
            emitChunk("]");
            return true;
          }
          const keys = Object.keys(v);
          if (keys.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
          const validKeys = [];
          for (let i = 0; i < keys.length; i++) {
            tick();
            const k = keys[i];
            if (FORBIDDEN.has(k)) continue;
            if (allowKeys && !allowKeys.has(k)) continue;
            if (isSerializable(v[k])) validKeys.push(k);
          }
          if (validKeys.length === 0) { emitChunk("{}"); return true; }
          emitChunk("{");
          const innerIndent = indentUnit ? "\n" + indentUnit.repeat(depth + 1) : "";
          const closeIndent = indentUnit ? "\n" + indentUnit.repeat(depth) : "";
          const colon = indentUnit ? ": " : ":";
          for (let i = 0; i < validKeys.length; i++) {
            const k = validKeys[i];
            if (i > 0) emitChunk(",");
            if (innerIndent) emitChunk(innerIndent);
            checkString(k);
            emitChunk(JSON.stringify(k));
            emitChunk(colon);
            serialize(v[k], depth + 1);
          }
          if (closeIndent) emitChunk(closeIndent);
          emitChunk("}");
          return true;
        } finally {
          ancestors.delete(v);
        }
      }

      if (!isSerializable(val)) return undefined;
      serialize(val, 0);
      return parts.join("");
    }

    function safeJsonParse(str) {
      tick();
      if (typeof str !== "string") throw Error("JSON.parse requires a string.");
      if (str.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
      const raw = JSON.parse(str);
      let nodes = 0;
      function sanitize(v, depth) {
        tick();
        if (++nodes > MAX_JSON_NODES) throw Error("CCUI JSON budget exceeded.");
        if (depth > MAX_DEPTH) throw Error("CCUI JSON depth limit exceeded.");
        if (v === null || typeof v === "boolean" || typeof v === "number") return v;
        if (typeof v === "string") return checkString(v);
        if (Array.isArray(v)) {
          checkArray(v);
          const out = own([]);
          for (let i = 0; i < v.length; i++) out.push(sanitize(v[i], depth + 1));
          return out;
        }
        if (typeof v === "object") {
          const keys = Object.keys(v);
          if (keys.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
          const out = own(Object.create(null));
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (FORBIDDEN.has(k)) continue;
            out[k] = sanitize(v[k], depth + 1);
          }
          return out;
        }
        return undefined;
      }
      return sanitize(raw, 0);
    }

    function clearTimers() {
      if (typeof clearInterval === "function") for (const slot of timers) clearInterval(slot.id);
      timers = [];
    }

    // Build per-instance frozen safe facades for Math / Number / String / Boolean / Array / Object / JSON
    const safeMath = (() => {
      const m = Object.create(null);
      for (const k of Object.getOwnPropertyNames(Math)) {
        if (FORBIDDEN.has(k)) continue;
        const v = Math[k];
        if (typeof v === "function") {
          m[k] = Object.freeze((...args) => {
            tick();
            if (args.length > MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
            const nums = new Array(args.length);
            for (let i = 0; i < args.length; i++) nums[i] = safeToNumber(args[i]);
            return v(...nums);
          });
        } else if (typeof v === "number") {
          m[k] = v;
        }
      }
      return Object.freeze(m);
    })();

    const safeNumber = (...args) => {
      tick();
      return args.length === 0 ? 0 : safeToNumber(args[0]);
    };
    Object.assign(safeNumber, {
      isFinite: Object.freeze(v => { tick(); return Number.isFinite(v); }),
      isNaN: Object.freeze(v => { tick(); return Number.isNaN(v); }),
      isInteger: Object.freeze(v => { tick(); return Number.isInteger(v); }),
      isSafeInteger: Object.freeze(v => { tick(); return Number.isSafeInteger(v); }),
      parseInt: Object.freeze((v, r) => { tick(); return Number.parseInt(safeToString(v), r); }),
      parseFloat: Object.freeze(v => { tick(); return Number.parseFloat(safeToString(v)); }),
      MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
      MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
      EPSILON: Number.EPSILON,
      NaN: Number.NaN,
      POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
      NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
    });
    Object.freeze(safeNumber);
    safeFacades.add(safeNumber);

    const safeString = (...args) => {
      tick();
      return args.length === 0 ? "" : safeToString(args[0]);
    };
    safeString.fromCharCode = Object.freeze((...codes) => {
      tick();
      if (codes.length > MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
      return checkString(String.fromCharCode(...codes));
    });
    Object.freeze(safeString);
    safeFacades.add(safeString);

    const safeBoolean = v => { tick(); return Boolean(v); };
    Object.freeze(safeBoolean);
    safeFacades.add(safeBoolean);

    const safeArray = Object.freeze({
      isArray: Object.freeze(v => { tick(); return Array.isArray(v); }),
      from: Object.freeze((v, mapFn) => {
        tick();
        if (v === null || v === undefined) return own([]);
        if (mapFn !== undefined && typeof mapFn !== "function") throw Error("Array.from mapper must be a function.");
        const out = own([]);
        if (typeof v === "string") {
          checkString(v);
          let idx = 0;
          for (const ch of v) {
            tick();
            if (out.length >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
            out.push(mapFn ? mapFn(ch, idx) : ch);
            idx++;
          }
          return out;
        }
        if (typeof v === "object") {
          const rawLen = v.length;
          if (rawLen === Infinity) throw Error("CCUI array budget exceeded.");
          const len = rawLen === undefined ? 0 : Math.trunc(safeToNumber(rawLen));
          if (!Number.isFinite(len) || len < 0) return out;
          if (len > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
          for (let i = 0; i < len; i++) {
            tick();
            const item = Object.hasOwn(v, i) ? v[i] : undefined;
            out.push(mapFn ? mapFn(item, i) : item);
          }
          return out;
        }
        return out;
      }),
    });

    const safeObject = Object.freeze({
      keys: Object.freeze(o => {
        tick();
        if (!isObj(o)) return own([]);
        const ks = Object.keys(o);
        if (ks.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
        const out = own([]);
        for (let i = 0; i < ks.length; i++) {
          tick();
          if (!FORBIDDEN.has(ks[i])) out.push(ks[i]);
        }
        return out;
      }),
      values: Object.freeze(o => {
        tick();
        if (!isObj(o)) return own([]);
        const ks = Object.keys(o);
        if (ks.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
        const out = own([]);
        for (let i = 0; i < ks.length; i++) {
          tick();
          if (!FORBIDDEN.has(ks[i])) out.push(o[ks[i]]);
        }
        return out;
      }),
      entries: Object.freeze(o => {
        tick();
        if (!isObj(o)) return own([]);
        const ks = Object.keys(o);
        if (ks.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
        const out = own([]);
        for (let i = 0; i < ks.length; i++) {
          tick();
          if (!FORBIDDEN.has(ks[i])) out.push(own([ks[i], o[ks[i]]]));
        }
        return out;
      }),
      fromEntries: Object.freeze(e => {
        tick();
        const out = own(Object.create(null));
        if (!Array.isArray(e)) return out;
        checkArray(e);
        let count = 0;
        for (let i = 0; i < e.length; i++) {
          tick();
          const pair = e[i];
          if (!Array.isArray(pair)) continue;
          const k = safeToString(pair[0]);
          if (FORBIDDEN.has(k)) continue;
          if (!Object.hasOwn(out, k) && ++count > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
          out[k] = pair[1];
        }
        return out;
      }),
    });

    const safeJson = Object.freeze({
      parse: Object.freeze(safeJsonParse),
      stringify: Object.freeze(safeJsonStringify),
    });

    function makeEnv(ctx) {
      const env = Object.create(null);
      env.useValue = (key, initial) => {
        tick();
        if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(key) || FORBIDDEN.has(key.toLowerCase())) {
          throw Error("Invalid useValue key");
        }
        let val = readValue(key);
        if (val === undefined && initial !== undefined) {
          writeValue(key, initial, false);
          val = readValue(key);
          if (val === undefined) val = initial;
        }
        const safeVal = cloneIntoOwned(val);
        const setter = (next, raw) => {
          tick();
          const cur = cloneIntoOwned(readValue(key));
          const resolved = typeof next === "function" ? next(cur) : next;
          writeValue(key, resolved, true, raw !== undefined ? { raw } : undefined);
        };
        setter[STATE_KEY] = key;
        return own([safeVal, setter]);
      };
      env.useState = initial => {
        tick();
        if (ctx.stateCursor >= MAX_HOOKS) throw Error("CCUI hook limit exceeded.");
        const idx = ctx.stateCursor++;
        if (!(idx in localSlots)) localSlots[idx] = typeof initial === "function" ? initial() : initial;
        return own([localSlots[idx], next => {
          tick();
          localSlots[idx] = typeof next === "function" ? next(localSlots[idx]) : next;
          onRerender();
        }]);
      };
      env.useMemo = (fn, deps) => {
        tick();
        if (ctx.memoCursor >= MAX_HOOKS) throw Error("CCUI hook limit exceeded.");
        const idx = ctx.memoCursor++;
        const prev = memoSlots[idx];
        let same = false;
        if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length) {
          checkArray(deps);
          same = true;
          for (let i = 0; i < deps.length; i++) {
            tick();
            if (!Object.is(deps[i], prev.deps[i])) { same = false; break; }
          }
        }
        if (same) return prev.val;
        const val = typeof fn === "function" ? fn() : undefined;
        memoSlots[idx] = { deps: Array.isArray(deps) ? checkArray(deps).slice() : null, val };
        return val;
      };
      env.useInterval = (fn, ms) => {
        tick();
        const delay = Math.max(100, toNum(ms) || 1000);
        if (ctx.newTimers.length < MAX_TIMERS && typeof fn === "function") ctx.newTimers.push({ fn, delay });
      };
      env.actions = Object.freeze({
        share: Object.freeze(() => { if (!inEvent) throw Error("actions.share requires a user click"); return onAction({ share: true }); }),
        message: Object.freeze(text => { if (!inEvent) throw Error("actions.message requires a user click"); return onAction({ message: safeToString(text || "").slice(0, 500) }); }),
      });
      env.Math = safeMath;
      env.Number = safeNumber;
      env.String = safeString;
      env.Boolean = safeBoolean;
      env.Array = safeArray;
      env.Object = safeObject;
      env.JSON = safeJson;
      env.parseInt = safeNumber.parseInt;
      env.parseFloat = safeNumber.parseFloat;
      env.isNaN = safeNumber.isNaN;
      env.isFinite = safeNumber.isFinite;
      env.clamp = Object.freeze((v, lo, hi) => { tick(); return Math.min(Math.max(toNum(v), toNum(lo)), toNum(hi)); });
      env.round = Object.freeze((v, digits = 0) => { tick(); return Number(toNum(v).toFixed(Math.min(12, Math.max(0, Math.trunc(toNum(digits)))))); });
      env.range = Object.freeze((n, start = 0) => {
        tick();
        const len = Math.max(0, Math.trunc(toNum(n)));
        if (len > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
        const st = toNum(start);
        const out = own([]);
        for (let i = 0; i < len; i++) { tick(); out.push(st + i); }
        return out;
      });
      env.formatNumber = Object.freeze((v, digits = 2) => {
        tick();
        const n = safeToNumber(v);
        return Number.isFinite(n) ? checkString(new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.min(12, Math.max(0, Math.trunc(toNum(digits)))) }).format(n)) : "";
      });
      env.formatCurrency = Object.freeze((v, currency = "USD") => {
        tick();
        const n = safeToNumber(v);
        try { return checkString(new Intl.NumberFormat(undefined, { style: "currency", currency: safeToString(currency) }).format(n)); }
        catch { return safeToString(v ?? ""); }
      });
      env.formatPercent = Object.freeze((v, digits = 1) => {
        tick();
        const n = safeToNumber(v);
        return Number.isFinite(n) ? checkString(`${(n * 100).toFixed(Math.min(6, Math.max(0, Math.trunc(toNum(digits)))))}%`) : "";
      });
      return env;
    }

    function createScope(parent) {
      return { parent, vars: Object.create(null) };
    }
    function lookup(scope, name) {
      for (let s = scope; s; s = s.parent) if (Object.hasOwn(s.vars, name)) return s.vars[name];
      return undefined;
    }
    function assignVar(scope, name, value) {
      for (let s = scope; s; s = s.parent) if (Object.hasOwn(s.vars, name)) { s.vars[name] = value; return value; }
      throw Error(`Undeclared variable: ${name}`);
    }

    function bindPat(pat, val, scope, ctx, depth) {
      if (!pat) return;
      tick();
      if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded.");
      if (pat.p === "id") { scope.vars[pat.name] = val; return; }
      if (pat.p === "arr") {
        const arr = Array.isArray(val) ? val : [];
        for (let i = 0; i < pat.items.length; i++) {
          if (pat.items[i]) bindPat(pat.items[i], arr[i], scope, ctx, depth + 1);
        }
        return;
      }
      if (pat.p === "obj") {
        const obj = isObj(val) ? val : {};
        for (const prop of pat.props) {
          if (FORBIDDEN.has(prop.key)) throw Error(`Disallowed property: ${prop.key}`);
          const v = Object.hasOwn(obj, prop.key) ? obj[prop.key] : (prop.def ? evalExpr(prop.def, scope, ctx, depth + 1) : undefined);
          bindPat(prop.bind, v, scope, ctx, depth + 1);
        }
      }
    }

    function safeArrMethod(obj, key) {
      switch (key) {
        case "map": return fn => {
          if (typeof fn !== "function") throw Error("Array.map callback must be a function.");
          checkArray(obj);
          const len = obj.length, out = own([]);
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); out.push(fn(obj[i], i, obj)); }
          return out;
        };
        case "filter": return fn => {
          if (typeof fn !== "function") throw Error("Array.filter callback must be a function.");
          checkArray(obj);
          const len = obj.length, out = own([]);
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); const v = obj[i]; if (fn(v, i, obj)) out.push(v); }
          return out;
        };
        case "reduce": return (fn, ...rest) => {
          if (typeof fn !== "function") throw Error("Array.reduce callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          let i = 0, acc;
          if (rest.length > 0) acc = rest[0];
          else {
            if (len === 0) throw TypeError("Reduce of empty array with no initial value");
            acc = obj[0]; i = 1;
          }
          for (; i < len; i++) { tick(); checkArray(obj); acc = fn(acc, obj[i], i, obj); }
          return acc;
        };
        case "forEach": return fn => {
          if (typeof fn !== "function") throw Error("Array.forEach callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); fn(obj[i], i, obj); }
          return undefined;
        };
        case "find": return fn => {
          if (typeof fn !== "function") throw Error("Array.find callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); const v = obj[i]; if (fn(v, i, obj)) return v; }
          return undefined;
        };
        case "findIndex": return fn => {
          if (typeof fn !== "function") throw Error("Array.findIndex callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); if (fn(obj[i], i, obj)) return i; }
          return -1;
        };
        case "some": return fn => {
          if (typeof fn !== "function") throw Error("Array.some callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); if (fn(obj[i], i, obj)) return true; }
          return false;
        };
        case "every": return fn => {
          if (typeof fn !== "function") throw Error("Array.every callback must be a function.");
          checkArray(obj);
          const len = obj.length;
          for (let i = 0; i < len; i++) { tick(); checkArray(obj); if (!fn(obj[i], i, obj)) return false; }
          return true;
        };
        case "includes": return (v, from) => {
          checkArray(obj);
          tick(Math.max(1, Math.ceil(obj.length / 32)));
          return from === undefined ? obj.includes(v) : obj.includes(v, safeToNumber(from));
        };
        case "indexOf": return (v, from) => {
          checkArray(obj);
          tick(Math.max(1, Math.ceil(obj.length / 32)));
          return from === undefined ? obj.indexOf(v) : obj.indexOf(v, safeToNumber(from));
        };
        case "lastIndexOf": return (v, from) => {
          checkArray(obj);
          tick(Math.max(1, Math.ceil(obj.length / 32)));
          return from === undefined ? obj.lastIndexOf(v) : obj.lastIndexOf(v, safeToNumber(from));
        };
        case "slice": return (start, end) => {
          checkArray(obj); tick();
          const out = start === undefined ? obj.slice()
            : end === undefined ? obj.slice(safeToNumber(start))
            : obj.slice(safeToNumber(start), safeToNumber(end));
          checkArray(out);
          return own(out);
        };
        case "reverse": return () => { checkArray(obj); tick(); return own(obj.slice().reverse()); };
        case "at": return idx => { checkArray(obj); tick(); return obj.at(safeToNumber(idx)); };
        case "concat": return (...args) => {
          checkArray(obj);
          if (args.length > MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
          const out = own(obj.slice());
          for (let i = 0; i < args.length; i++) {
            tick();
            const a = args[i];
            if (Array.isArray(a)) {
              if (out.length + a.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
              for (let j = 0; j < a.length; j++) { tick(); out.push(a[j]); }
            } else {
              if (out.length + 1 > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
              out.push(a);
            }
          }
          return out;
        };
        case "join": return sep => {
          checkArray(obj);
          const s = sep === undefined ? "," : safeToString(sep);
          let out = "";
          for (let i = 0; i < obj.length; i++) {
            tick();
            const item = obj[i];
            const piece = item === null || item === undefined ? "" : safeToString(item);
            const addLen = (i > 0 ? s.length : 0) + piece.length;
            if (out.length + addLen > MAX_STRING) throw Error("CCUI string budget exceeded.");
            out += (i > 0 ? s : "") + piece;
          }
          return out;
        };
        case "flat": return (depthArg = 1) => {
          checkArray(obj);
          const dNum = depthArg === undefined ? 1 : safeToNumber(depthArg);
          const maxD = dNum === Infinity ? MAX_DEPTH : Math.max(0, Math.min(MAX_DEPTH, Math.trunc(dNum) || 0));
          const out = own([]);
          const flattenInto = (src, d, ancestors) => {
            checkArray(src);
            if (ancestors.has(src)) throw Error("CCUI circular array in flat.");
            ancestors.add(src);
            try {
              for (let i = 0; i < src.length; i++) {
                tick();
                const item = src[i];
                if (d > 0 && Array.isArray(item)) flattenInto(item, d - 1, ancestors);
                else {
                  if (out.length >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
                  out.push(item);
                }
              }
            } finally {
              ancestors.delete(src);
            }
          };
          flattenInto(obj, maxD, new Set());
          return out;
        };
        case "flatMap": return fn => {
          if (typeof fn !== "function") throw Error("Array.flatMap callback must be a function.");
          checkArray(obj);
          const out = own([]);
          for (let i = 0; i < obj.length; i++) {
            tick();
            checkArray(obj);
            const mapped = fn(obj[i], i, obj);
            if (Array.isArray(mapped)) {
              if (out.length + mapped.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
              for (let j = 0; j < mapped.length; j++) { tick(); out.push(mapped[j]); }
            } else {
              if (out.length >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
              out.push(mapped);
            }
          }
          return out;
        };
        case "sort": return cmp => {
          checkArray(obj);
          if (cmp !== undefined && typeof cmp !== "function") throw Error("Array.sort comparator must be a function.");
          if (cmp) {
            const copy = own(obj.slice());
            copy.sort((a, b) => { tick(); return cmp(a, b); });
            return copy;
          }
          const keyed = obj.map(v => { tick(); return { v, k: v === undefined ? null : safeToString(v) }; });
          keyed.sort((a, b) => {
            tick();
            if (a.k === null) return b.k === null ? 0 : 1;
            if (b.k === null) return -1;
            return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
          });
          const out = own([]);
          for (let i = 0; i < keyed.length; i++) out.push(keyed[i].v);
          return out;
        };
        default: return undefined;
      }
    }

    function safeStrMethod(obj, key) {
      switch (key) {
        case "repeat": return count => {
          tick();
          checkString(obj);
          const n = count === undefined ? 0 : Math.trunc(safeToNumber(count));
          if (!Number.isFinite(n) || n < 0) throw RangeError("Invalid count value");
          if (obj.length === 0) return "";
          if (n > Math.floor(MAX_STRING / obj.length)) throw Error("CCUI string budget exceeded.");
          return checkString(obj.repeat(n));
        };
        case "padStart":
        case "padEnd": return (targetLen, padStr) => {
          tick();
          checkString(obj);
          const len = targetLen === undefined ? 0 : Math.trunc(safeToNumber(targetLen));
          if (!Number.isFinite(len) || len > MAX_STRING) throw Error("CCUI string budget exceeded.");
          if (len <= obj.length) return obj;
          const fill = padStr === undefined ? " " : safeToString(padStr);
          return checkString(obj[key](len, fill));
        };
        case "concat": return (...args) => {
          checkString(obj);
          if (args.length > MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
          let out = obj;
          for (let i = 0; i < args.length; i++) {
            tick();
            const s = safeToString(args[i]);
            if (out.length + s.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
            out += s;
          }
          return out;
        };
        case "replace": return (search, replacement) => safeReplace(obj, search, replacement, false);
        case "replaceAll": return (search, replacement) => safeReplace(obj, search, replacement, true);
        case "split": return (sep, limit) => {
          tick();
          checkString(obj);
          if (sep !== undefined && typeof sep !== "string") throw Error("CCUI string.split requires a string separator.");
          let maxParts = MAX_ARRAY + 1;
          if (limit !== undefined) {
            const lim = Math.trunc(safeToNumber(limit));
            if (!Number.isFinite(lim) || lim < 0) maxParts = MAX_ARRAY + 1;
            else maxParts = Math.min(MAX_ARRAY + 1, lim);
          }
          const res = obj.split(sep, maxParts);
          if (res.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
          tick(Math.max(1, Math.ceil(res.length / 8)));
          return own(res);
        };
        case "toUpperCase":
        case "toLowerCase":
        case "trim":
        case "trimStart":
        case "trimEnd": return () => { tick(); checkString(obj); return checkString(obj[key]()); };
        case "slice":
        case "substring": return (a, b) => {
          tick(); checkString(obj);
          return checkString(b === undefined ? obj[key](safeToNumber(a)) : obj[key](safeToNumber(a), safeToNumber(b)));
        };
        case "at": return idx => { tick(); checkString(obj); return obj.at(safeToNumber(idx)); };
        case "includes":
        case "startsWith":
        case "endsWith":
        case "indexOf":
        case "lastIndexOf": return (needle, pos) => {
          tick(); checkString(obj);
          const s = safeToString(needle);
          return pos === undefined ? obj[key](s) : obj[key](s, safeToNumber(pos));
        };
        default: return undefined;
      }
    }

    function safeGet(obj, prop) {
      if (obj === null || obj === undefined) return undefined;
      const key = typeof prop === "string" ? checkString(prop) : safeToString(prop);
      if (FORBIDDEN.has(key)) throw Error(`Disallowed property: ${key}`);
      if (Array.isArray(obj)) {
        if (key === "length") return obj.length;
        if (/^(?:0|[1-9]\d*)$/.test(key)) return obj[Number(key)];
        if (SAFE_ARR.has(key)) return safeArrMethod(obj, key);
        return undefined;
      }
      if (typeof obj === "string") {
        if (key === "length") return obj.length;
        if (/^(?:0|[1-9]\d*)$/.test(key)) return obj[Number(key)];
        if (SAFE_STR.has(key)) return safeStrMethod(obj, key);
        return undefined;
      }
      if (typeof obj === "number") {
        if (SAFE_NUM.has(key)) return (...args) => {
          tick();
          const nums = args.map(a => a === undefined ? undefined : safeToNumber(a));
          return checkString(obj[key](...nums));
        };
        return undefined;
      }
      if (typeof obj === "function") {
        if (safeFacades.has(obj) && key !== "name" && key !== "length" && key !== "arguments" && key !== "caller" && Object.hasOwn(obj, key)) {
          return obj[key];
        }
        return undefined;
      }
      if (typeof obj === "object" && Object.hasOwn(obj, key)) return obj[key];
      return undefined;
    }

    function detectWrapperStateKey(params, body, scope) {
      if (!Array.isArray(params) || params.length !== 1 || params[0].rest || params[0].pat?.p !== "id") return undefined;
      if (!Array.isArray(body) || body.length !== 1) return undefined;
      const paramName = params[0].pat.name;
      const stmt = body[0];
      const call = stmt.k === "ret" ? stmt.arg : (stmt.k === "expr" ? stmt.expr : null);
      if (call?.k !== "call" || call.callee?.k !== "id" || call.args?.length !== 1 || call.args[0].spread) return undefined;
      const arg = call.args[0].expr;
      const passesParam = (arg?.k === "id" && arg.name === paramName)
        || (arg?.k === "call" && arg.callee?.k === "id" && arg.callee.name === "Number"
          && arg.args?.length === 1 && !arg.args[0].spread && arg.args[0].expr?.k === "id" && arg.args[0].expr.name === paramName)
        || (arg?.k === "un" && arg.op === "+" && arg.arg?.k === "id" && arg.arg.name === paramName);
      if (!passesParam) return undefined;
      const target = lookup(scope, call.callee.name);
      return typeof target === "function"
        ? (target[STATE_KEY] || (typeof target[WRAPPER_STATE_KEY] === "string" ? target[WRAPPER_STATE_KEY] : undefined))
        : undefined;
    }

    function mutateMember(memNode, scope, ctx, depth, updateFn) {
      if (memNode.optional) throw Error("Invalid member assignment.");
      const obj = evalExpr(memNode.obj, scope, ctx, depth + 1);
      const prop = safeToString(memNode.computed ? evalExpr(memNode.prop, scope, ctx, depth + 1) : memNode.prop);
      if (!obj || (typeof obj !== "object" && typeof obj !== "function") || FORBIDDEN.has(prop)) {
        throw Error("Invalid member assignment.");
      }
      if (Object.isFrozen(obj) || !owned.has(obj)) {
        throw Error("CCUI cannot mutate read-only or host objects.");
      }
      if (Array.isArray(obj)) {
        if (prop === "length") {
          const res = updateFn(obj.length);
          if (typeof res.next !== "number" || !Number.isInteger(res.next) || res.next < 0 || res.next > MAX_ARRAY) {
            throw Error("CCUI array budget exceeded.");
          }
          obj.length = res.next;
          return res.ret;
        }
        if (!/^(?:0|[1-9]\d*)$/.test(prop)) throw Error("CCUI invalid array index assignment.");
        const idx = Number(prop);
        if (idx >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
        const res = updateFn(obj[idx]);
        obj[idx] = res.next;
        return res.ret;
      }
      if (!Object.hasOwn(obj, prop) && Object.keys(obj).length >= MAX_OBJECT_KEYS) {
        throw Error("CCUI object budget exceeded.");
      }
      const res = updateFn(Object.hasOwn(obj, prop) ? obj[prop] : undefined);
      obj[prop] = res.next;
      return res.ret;
    }

    function evalExpr(node, scope, ctx, depth) {
      if (!node) return undefined;
      tick();
      if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded.");
      switch (node.k) {
        case "lit": return node.v;
        case "id": return lookup(scope, node.name);
        case "tpl": {
          let out = "";
          for (let i = 0; i < node.parts.length; i++) {
            const v = evalExpr(node.parts[i], scope, ctx, depth + 1);
            const piece = v === undefined || v === null ? "" : safeToString(v);
            if (out.length + piece.length > MAX_STRING) throw Error("CCUI string budget exceeded.");
            out += piece;
          }
          return out;
        }
        case "arr": {
          const out = own([]);
          for (const it of node.items) {
            tick();
            const v = evalExpr(it.expr, scope, ctx, depth + 1);
            if (it.spread) {
              if (Array.isArray(v)) {
                if (out.length + v.length > MAX_ARRAY) throw Error("CCUI array budget exceeded.");
                for (let i = 0; i < v.length; i++) { tick(); out.push(v[i]); }
              } else if (typeof v === "string") {
                checkString(v);
                for (const ch of v) {
                  tick();
                  if (out.length >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
                  out.push(ch);
                }
              } else {
                throw Error("CCUI spread target is not iterable.");
              }
            } else {
              if (out.length >= MAX_ARRAY) throw Error("CCUI array budget exceeded.");
              out.push(v);
            }
          }
          return out;
        }
        case "obj": {
          const out = own(Object.create(null));
          let keyCount = 0;
          for (const pr of node.props) {
            tick();
            if (pr.spread) {
              const v = evalExpr(pr.expr, scope, ctx, depth + 1);
              if (isObj(v)) {
                const keys = Object.keys(v);
                if (keys.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
                for (let i = 0; i < keys.length; i++) {
                  tick();
                  const k = keys[i];
                  if (FORBIDDEN.has(k)) continue;
                  if (!Object.hasOwn(out, k) && ++keyCount > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
                  out[k] = v[k];
                }
              }
            } else {
              const k = safeToString(pr.computed ? evalExpr(pr.key, scope, ctx, depth + 1) : pr.key);
              if (FORBIDDEN.has(k)) throw Error(`Disallowed property: ${k}`);
              const val = evalExpr(pr.val, scope, ctx, depth + 1);
              if (!Object.hasOwn(out, k) && ++keyCount > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
              out[k] = val;
            }
          }
          return out;
        }
        case "fn": {
          const captured = scope;
          const fnVal = (...callArgs) => {
            tick();
            if (++callDepth > MAX_DEPTH) { callDepth--; throw Error("CCUI recursion limit exceeded."); }
            try {
              const fnScope = createScope(captured);
              for (let i = 0; i < node.params.length; i++) {
                const param = node.params[i];
                const val = param.rest
                  ? own(callArgs.slice(i, i + MAX_ARRAY))
                  : (callArgs[i] !== undefined ? callArgs[i] : (param.def ? evalExpr(param.def, fnScope, ctx, 0) : undefined));
                bindPat(param.pat, val, fnScope, ctx, 0);
              }
              const r = evalBlock(node.body, fnScope, ctx, 0);
              return r?.sig === SIGNAL.RET ? r.val : undefined;
            } finally {
              callDepth--;
            }
          };
          const wrappedKey = detectWrapperStateKey(node.params, node.body, captured);
          if (wrappedKey) fnVal[WRAPPER_STATE_KEY] = wrappedKey;
          return fnVal;
        }
        case "un": {
          if (node.op === "++" || node.op === "--") {
            const delta = node.op === "++" ? 1 : -1;
            if (node.arg.k === "id") {
              const prev = toNum(lookup(scope, node.arg.name));
              const next = prev + delta;
              assignVar(scope, node.arg.name, next);
              return node.prefix ? next : prev;
            }
            if (node.arg.k === "mem") {
              return mutateMember(node.arg, scope, ctx, depth, cur => {
                const prev = toNum(cur);
                const next = prev + delta;
                return { next, ret: node.prefix ? next : prev };
              });
            }
            throw Error("Invalid update target.");
          }
          const v = evalExpr(node.arg, scope, ctx, depth + 1);
          if (node.op === "!") return !v;
          if (node.op === "-") return -safeToNumber(v);
          if (node.op === "+") return +safeToNumber(v);
          if (node.op === "typeof") return typeof v;
          return undefined;
        }
        case "bin": {
          const l = evalExpr(node.left, scope, ctx, depth + 1);
          if (node.op === "&&") return l ? evalExpr(node.right, scope, ctx, depth + 1) : l;
          if (node.op === "||") return l ? l : evalExpr(node.right, scope, ctx, depth + 1);
          if (node.op === "??") return l !== null && l !== undefined ? l : evalExpr(node.right, scope, ctx, depth + 1);
          const r = evalExpr(node.right, scope, ctx, depth + 1);
          switch (node.op) {
            case "+": return safeAdd(l, r);
            case "-": return safeToNumber(l) - safeToNumber(r);
            case "*": return safeToNumber(l) * safeToNumber(r);
            case "/": return safeToNumber(l) / safeToNumber(r);
            case "%": return safeToNumber(l) % safeToNumber(r);
            case "**": return safeToNumber(l) ** safeToNumber(r);
            case "===": return l === r;
            case "!==": return l !== r;
            case "==":
            case "!=":
            case "<":
            case "<=":
            case ">":
            case ">=": return safeCompare(node.op, l, r);
            default: return undefined;
          }
        }
        case "cond": return evalExpr(node.test, scope, ctx, depth + 1)
          ? evalExpr(node.cons, scope, ctx, depth + 1) : evalExpr(node.alt, scope, ctx, depth + 1);
        case "asg": {
          const rhs = evalExpr(node.right, scope, ctx, depth + 1);
          const applyOp = cur => node.op === "=" ? rhs
            : node.op === "+=" ? safeAdd(cur, rhs)
            : node.op === "-=" ? safeToNumber(cur) - safeToNumber(rhs)
            : node.op === "*=" ? safeToNumber(cur) * safeToNumber(rhs)
            : safeToNumber(cur) / safeToNumber(rhs);
          if (node.left.k === "id") return assignVar(scope, node.left.name, applyOp(lookup(scope, node.left.name)));
          if (node.left.k !== "mem") throw Error("Invalid member assignment.");
          return mutateMember(node.left, scope, ctx, depth, cur => {
            const next = applyOp(cur);
            return { next, ret: next };
          });
        }
        case "seq": {
          let last;
          for (let i = 0; i < (node.list || []).length; i++) {
            tick();
            last = evalExpr(node.list[i], scope, ctx, depth + 1);
          }
          return last;
        }
        case "mem": {
          const obj = evalExpr(node.obj, scope, ctx, depth + 1);
          if (node.optional && (obj === null || obj === undefined)) return undefined;
          const prop = node.computed ? evalExpr(node.prop, scope, ctx, depth + 1) : node.prop;
          return safeGet(obj, prop);
        }
        case "call": {
          const fn = evalExpr(node.callee, scope, ctx, depth + 1);
          if (typeof fn !== "function") throw Error("Target is not callable");
          const args = [];
          for (const a of node.args) {
            tick();
            const v = evalExpr(a.expr, scope, ctx, depth + 1);
            if (a.spread) {
              if (Array.isArray(v)) {
                if (args.length + v.length > MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
                for (let i = 0; i < v.length; i++) { tick(); args.push(v[i]); }
              } else if (typeof v === "string") {
                checkString(v);
                for (const ch of v) {
                  tick();
                  if (args.length >= MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
                  args.push(ch);
                }
              } else {
                throw Error("CCUI spread target is not iterable.");
              }
            } else {
              if (args.length >= MAX_CALL_ARGS) throw Error("CCUI call argument limit exceeded.");
              args.push(v);
            }
          }
          return fn(...args);
        }
        case "jsx": {
          if (++budget.nodes > MAX_NODES) throw Error("CCUI rendered node limit exceeded.");
          const props = Object.create(null);
          let propCount = 0;
          for (const pr of node.props) {
            tick();
            if (pr.spread) {
              const obj = evalExpr(pr.expr, scope, ctx, depth + 1);
              if (isObj(obj)) {
                const keys = Object.keys(obj);
                if (keys.length > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
                for (let i = 0; i < keys.length; i++) {
                  tick();
                  const k = keys[i];
                  if (FORBIDDEN.has(k)) continue;
                  if (!Object.hasOwn(props, k) && ++propCount > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
                  props[k] = obj[k];
                }
              }
            } else {
              if (FORBIDDEN.has(pr.name)) throw Error(`Disallowed property: ${pr.name}`);
              if (!Object.hasOwn(props, pr.name) && ++propCount > MAX_OBJECT_KEYS) throw Error("CCUI object budget exceeded.");
              props[pr.name] = evalExpr(pr.val, scope, ctx, depth + 1);
            }
          }
          const kids = node.children.map(ch => evalExpr(ch, scope, ctx, depth + 1));
          return lower(node.tag, props, kids, ctx.rt, node.sid, budget.lower, ctx.siteKeys?.get(node));
        }
        default: return undefined;
      }
    }

    function evalBlock(stmts, scope, ctx, depth) {
      if (depth > MAX_DEPTH) throw Error("CCUI block nesting too deep.");
      // Hoist function declarations inside block
      for (const s of stmts) if (s.k === "fndecl") {
        tick();
        const fnVal = (...callArgs) => {
          tick();
          if (++callDepth > MAX_DEPTH) { callDepth--; throw Error("CCUI recursion limit exceeded."); }
          try {
            const fnScope = createScope(scope);
            for (let i = 0; i < s.params.length; i++) {
              const param = s.params[i];
              const val = param.rest
                ? own(callArgs.slice(i, i + MAX_ARRAY))
                : (callArgs[i] !== undefined ? callArgs[i] : (param.def ? evalExpr(param.def, fnScope, ctx, 0) : undefined));
              bindPat(param.pat, val, fnScope, ctx, 0);
            }
            const r = evalBlock(s.body, fnScope, ctx, 0);
            return r?.sig === SIGNAL.RET ? r.val : undefined;
          } finally {
            callDepth--;
          }
        };
        fnVal[WRAPPER_STATE_KEY] = () => detectWrapperStateKey(s.params, s.body, scope);
        scope.vars[s.name] = fnVal;
      }
      for (const s of stmts) {
        tick();
        if (s.k === "fndecl") continue;
        if (s.k === "decl") { bindPat(s.pat, s.init ? evalExpr(s.init, scope, ctx, depth + 1) : undefined, scope, ctx, depth + 1); continue; }
        if (s.k === "decls") {
          for (const d of s.list || []) bindPat(d.pat, d.init ? evalExpr(d.init, scope, ctx, depth + 1) : undefined, scope, ctx, depth + 1);
          continue;
        }
        if (s.k === "expr") { evalExpr(s.expr, scope, ctx, depth + 1); continue; }
        if (s.k === "ret") return { sig: SIGNAL.RET, val: s.arg ? evalExpr(s.arg, scope, ctx, depth + 1) : undefined };
        if (s.k === "brk") return { sig: SIGNAL.BRK };
        if (s.k === "cnt") return { sig: SIGNAL.CNT };
        if (s.k === "blk") { const r = evalBlock(s.body, createScope(scope), ctx, depth + 1); if (r) return r; continue; }
        if (s.k === "if") {
          const branch = evalExpr(s.test, scope, ctx, depth + 1) ? s.cons : s.alt;
          if (branch) { const r = evalBlock(branch, createScope(scope), ctx, depth + 1); if (r) return r; }
          continue;
        }
        if (s.k === "while") {
          while (true) {
            tick();
            if (!evalExpr(s.test, scope, ctx, depth + 1)) break;
            const r = evalBlock(s.body, createScope(scope), ctx, depth + 1);
            if (r?.sig === SIGNAL.RET) return r;
            if (r?.sig === SIGNAL.BRK) break;
          }
          continue;
        }
        if (s.k === "for") {
          const loopScope = createScope(scope);
          if (s.init) evalBlock([s.init], loopScope, ctx, depth + 1);
          while (true) {
            tick();
            if (s.test && !evalExpr(s.test, loopScope, ctx, depth + 1)) break;
            const r = evalBlock(s.body, createScope(loopScope), ctx, depth + 1);
            if (r?.sig === SIGNAL.RET) return r;
            if (r?.sig === SIGNAL.BRK) break;
            if (s.upd) evalExpr(s.upd, loopScope, ctx, depth + 1);
          }
          continue;
        }
        if (s.k === "forof") {
          const iter = evalExpr(s.iter, scope, ctx, depth + 1);
          if (Array.isArray(iter)) {
            checkArray(iter);
            for (let i = 0; i < iter.length; i++) {
              tick();
              checkArray(iter);
              const iterScope = createScope(scope);
              bindPat(s.pat, iter[i], iterScope, ctx, depth + 1);
              const r = evalBlock(s.body, iterScope, ctx, depth + 1);
              if (r?.sig === SIGNAL.RET) return r;
              if (r?.sig === SIGNAL.BRK) break;
            }
          } else if (typeof iter === "string") {
            checkString(iter);
            for (const ch of iter) {
              tick();
              const iterScope = createScope(scope);
              bindPat(s.pat, ch, iterScope, ctx, depth + 1);
              const r = evalBlock(s.body, iterScope, ctx, depth + 1);
              if (r?.sig === SIGNAL.RET) return r;
              if (r?.sig === SIGNAL.BRK) break;
            }
          }
        }
      }
      return null;
    }

    return {
      evaluate(program) {
        if (!program || program.version !== 2 || !Array.isArray(program.body)) return { ok: false, error: "Invalid program" };
        if (currentProgram !== program) {
          const replacing = isProgramReplacement(currentProgram, program);
          currentProgram = program;
          memoSlots = [];
          if (replacing) {
            localSlots = [];
            widgetSlots.clear();
            clearTimers();
            clearRanges?.();
          }
        }
        if (renderDepth >= 4) return { ok: false, error: "CCUI re-render depth limit exceeded." };
        const prevInEvent = inEvent;
        const prevBudget = budget;
        inEvent = false;
        renderDepth++;
        let lastRenderBudget = null;
        const siteKeys = buildProgramSiteKeys(program);
        const runPass = () => {
          const passBudget = makeBudget();
          budget = passBudget;
          lastRenderBudget = passBudget;
          const ctx = {
            owned,
            stateCursor: 0,
            memoCursor: 0,
            newTimers: [],
            pendingNormalize: new Map(),
            ranges: new Map(),
            widgetCounts: new Map(),
            widgetSeen: new Set(),
            widgetNew: new Map(),
            siteKeys,
          };
          const base = createScope(null);
          const env = makeEnv(ctx);
          base.vars = env;
          ctx.rt = {
            useValue: env.useValue,
            useState: env.useState,
            useWidgetState(baseKey, initial) {
              tick();
              const count = ctx.widgetCounts.get(baseKey) || 0;
              ctx.widgetCounts.set(baseKey, count + 1);
              const slotKey = `${baseKey}#${count}`;
              ctx.widgetSeen.add(slotKey);
              if (ctx.widgetSeen.size > MAX_HOOKS) throw Error("CCUI hook limit exceeded.");
              let curVal;
              if (widgetSlots.has(slotKey)) {
                curVal = widgetSlots.get(slotKey);
              } else {
                curVal = typeof initial === "function" ? initial() : initial;
                ctx.widgetNew.set(slotKey, curVal);
              }
              return own([curVal, next => {
                tick();
                const cur = widgetSlots.get(slotKey);
                widgetSlots.set(slotKey, typeof next === "function" ? next(cur) : next);
                onRerender();
              }]);
            },
            snapRange: snapRange || snapToStepGrid,
            registerRange: (k, spec) => { if (k && spec) ctx.ranges.set(k, spec); },
            scheduleNormalize: (k, v) => ctx.pendingNormalize.set(k, v),
          };
          const result = evalBlock(program.body, base, ctx, 0);
          return { result, ctx };
        };
        try {
          let pass = runPass();
          if (pass.ctx.pendingNormalize.size > 0) {
            clearRanges?.();
            for (const [k, spec] of pass.ctx.ranges) registerRange?.(k, spec);
            for (const [k, v] of pass.ctx.pendingNormalize) writeValue(k, v, false, { force: true });
            pass = runPass();
          }
          const tree = flatKids(pass.result?.val);
          validateVNodeTree(tree);
          for (const k of [...widgetSlots.keys()]) {
            if (!pass.ctx.widgetSeen.has(k)) widgetSlots.delete(k);
          }
          for (const [k, v] of pass.ctx.widgetNew) {
            if (!widgetSlots.has(k)) widgetSlots.set(k, v);
          }
          clearRanges?.();
          for (const [k, spec] of pass.ctx.ranges) registerRange?.(k, spec);
          if (typeof setInterval === "function") {
            const wanted = pass.ctx.newTimers;
            while (timers.length > wanted.length) {
              const removed = timers.pop();
              if (typeof clearInterval === "function") clearInterval(removed.id);
            }
            for (let i = 0; i < wanted.length; i++) {
              const { fn, delay } = wanted[i];
              const existing = timers[i];
              if (existing && existing.delay === delay) {
                existing.fn = fn;
                continue;
              }
              if (existing && typeof clearInterval === "function") clearInterval(existing.id);
              const slot = { id: null, delay, fn };
              slot.id = setInterval(() => {
                const savedBudget = budget, savedInEvent = inEvent;
                budget = makeBudget();
                inEvent = false;
                timerDepth++;
                try { slot.fn(); }
                catch { clearTimers(); }
                finally {
                  timerDepth--;
                  inEvent = savedInEvent;
                  budget = savedBudget;
                }
              }, delay);
              timers[i] = slot;
            }
          }
          return { ok: true, tree };
        } catch (error) {
          clearTimers();
          return { ok: false, error: error?.message || "Render failed" };
        } finally {
          renderDepth--;
          inEvent = prevInEvent;
          if (renderDepth > 0 || eventDepth > 0 || timerDepth > 0) {
            if (eventDepth > 0 || timerDepth > 0) {
              prevBudget.fuel += Math.min(250, lastRenderBudget ? lastRenderBudget.fuel : 0);
            }
            budget = prevBudget;
          }
        }
      },
      runEvent(fn, ...args) {
        if (typeof fn !== "function") return undefined;
        const outermost = eventDepth === 0;
        const prevInEvent = inEvent;
        const prevBudget = budget;
        if (outermost) {
          budget = makeBudget();
          inEvent = true;
        }
        eventDepth++;
        try {
          return fn(...args);
        } finally {
          eventDepth--;
          if (outermost) {
            inEvent = prevInEvent;
            budget = prevBudget;
          }
        }
      },
      reset() { clearTimers(); clearRanges?.(); localSlots = []; memoSlots = []; widgetSlots.clear(); currentProgram = null; },
      dispose() { clearTimers(); },
    };
  }

  root.__ccuiSandbox = { createInstance, lower };
})(typeof globalThis !== "undefined" ? globalThis : self);
