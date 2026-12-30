// Zero-eval, CSP-proof, fuel-bounded CCUI v2 sandbox runtime + 66-component composite lowering.
// Runs directly inside panel.html with zero eval / new Function / network / DOM / prototype access.
// All 66 high-level JSX components lower cleanly to 14 atomic host primitives.

(function initCcuiSandbox(root) {
  const MAX_FUEL = 35000;
  const MAX_DEPTH = 24;
  const MAX_ARRAY = 512;
  const MAX_NODES = 600;
  const MAX_TIMERS = 4;
  const FORBIDDEN = new Set(["__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
  const SAFE_ARR = new Set(["map", "filter", "reduce", "forEach", "find", "findIndex", "some", "every", "includes", "indexOf", "lastIndexOf", "slice", "concat", "join", "flat", "flatMap", "sort", "reverse", "at"]);
  const SAFE_STR = new Set(["trim", "trimStart", "trimEnd", "slice", "substring", "split", "toLowerCase", "toUpperCase", "includes", "startsWith", "endsWith", "indexOf", "lastIndexOf", "replace", "replaceAll", "padStart", "padEnd", "repeat", "at"]);
  const SAFE_NUM = new Set(["toFixed", "toPrecision", "toString"]);
  const SIGNAL = Object.freeze({ RET: Symbol("ret"), BRK: Symbol("brk"), CNT: Symbol("cnt") });
  const STATE_KEY = Symbol("ccuiStateKey");

  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const toNum = v => typeof v === "number" && Number.isFinite(v) ? v : (typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : 0);
  const parseDec = n => {
    const norm = Object.is(n, -0) ? "0" : String(n).toLowerCase();
    const [m, e] = norm.split("e"), baseExp = e ? Number(e) : 0;
    const dot = m.indexOf("."), digits = dot < 0 ? m : m.slice(0, dot) + m.slice(dot + 1);
    return { digits: BigInt(digits), exp: baseExp - (dot < 0 ? 0 : m.length - dot - 1) };
  };
  const fmtDec = (scaled, scale) => {
    if (scaled === 0n) return 0;
    const neg = scaled < 0n, raw = (neg ? -scaled : scaled).toString();
    let txt;
    if (scale >= 0) txt = raw + "0".repeat(scale);
    else { const sh = -scale; txt = raw.length > sh ? `${raw.slice(0, raw.length - sh)}.${raw.slice(raw.length - sh)}` : `0.${"0".repeat(sh - raw.length)}${raw}`; }
    return Number(neg ? `-${txt}` : txt);
  };
  function snapToStepGrid(min, max, step, value) {
    if (![min, max, step, value].every(v => typeof v === "number" && Number.isFinite(v)) || step <= 0 || min >= max) return value;
    const clamped = Math.min(max, Math.max(min, value));
    const parts = [min, max, step, clamped].map(parseDec), nonZero = parts.filter(p => p.digits !== 0n);
    if (!nonZero.length) return clamped;
    const minExp = Math.min(...nonZero.map(p => p.exp)), maxExp = Math.max(...nonZero.map(p => p.exp));
    if (!Number.isSafeInteger(minExp) || !Number.isSafeInteger(maxExp) || maxExp - minExp > 24) return clamped;
    const [minS, maxS, stepS, valS] = parts.map(p => p.digits === 0n ? 0n : p.digits * (10n ** BigInt(p.exp - minExp)));
    if (stepS <= 0n || minS >= maxS || stepS > maxS - minS) return clamped;
    const maxK = (maxS - minS) / stepS, diff = valS - minS, rem = diff % stepS;
    let k = diff / stepS + (rem * 2n >= stepS ? 1n : 0n);
    if (k > maxK) k = maxK;
    const snapped = fmtDec(minS + k * stepS, minExp);
    return Number.isFinite(snapped) ? (snapped === 0 ? 0 : snapped) : clamped;
  }
  const prim = (p, props, children, key) => {
    const out = { $p: p, props: props || {}, children: flatKids(children) };
    const k = key !== undefined ? key : out.props.key;
    if (k !== undefined) out.key = String(k);
    return out;
  };
  function flatKids(list, out = []) {
    if (list === null || list === undefined || typeof list === "boolean") return out;
    if (Array.isArray(list)) { for (const item of list) flatKids(item, out); return out; }
    out.push(list);
    return out;
  }
  const textOf = children => flatKids(children).map(c => typeof c === "string" || typeof c === "number" ? String(c) : "").join("");
  const normOpts = opts => (Array.isArray(opts) ? opts : []).slice(0, 64).map(o => typeof o === "string" || typeof o === "number"
    ? { label: String(o), value: o } : isObj(o) ? { label: String(o.label ?? o.value ?? ""), value: o.value } : null).filter(Boolean);

  // --- Declarative lowering of 66 public JSX components -> 14 atomic primitives ---
  function lower(tag, props, children, rt, sid) {
    const p = props || {};
    const kids = flatKids(children);
    const explicitKey = p.key !== undefined ? String(p.key) : undefined;
    const staticId = typeof sid === "string" && sid ? sid : "";
    const hint = p.valueKey !== undefined && p.valueKey !== null && String(p.valueKey) !== ""
      ? `${tag}:${String(p.valueKey)}${staticId ? `:${staticId}` : ""}`
      : (staticId ? `${tag}::${staticId}` : undefined);
    const w = (node) => {
      if (!node || typeof node !== "object") return node;
      if (explicitKey !== undefined) return { ...node, key: explicitKey };
      if (hint !== undefined) return { ...node, hint };
      return node;
    };
    const bindVal = (fallback) => p.valueKey ? rt.useValue(String(p.valueKey), p.defaultValue ?? p.value ?? fallback)
      : [p.value ?? fallback, p.onChange];

    switch (tag) {
      case "": return kids;
      // 1. Layout (10) -> box / divider
      case "Stack": return w(prim("box", { variant: "stack", gap: p.gap ?? 10, align: p.align, justify: p.justify }, kids));
      case "Row": return w(prim("box", { variant: "row", gap: p.gap ?? 8, align: p.align ?? "center", justify: p.justify, wrap: p.wrap !== false }, kids));
      case "Grid": return w(prim("box", { variant: "grid", columns: p.columns ?? 2, gap: p.gap ?? 10, align: p.align }, kids));
      case "Card": return w(prim("box", { variant: "card", title: p.title, subtitle: p.subtitle, tone: p.tone, gap: p.gap ?? 10 }, kids));
      case "Section": return w(prim("box", { variant: "section", title: p.title, subtitle: p.subtitle, gap: p.gap ?? 8 }, kids));
      case "SplitPane": return w(prim("box", { variant: "split", ratio: p.ratio ?? "1fr 1fr", gap: p.gap ?? 12 }, kids));
      case "ScrollArea": return w(prim("box", { variant: "scroll", maxHeight: p.maxHeight ?? 260, gap: p.gap ?? 8 }, kids));
      case "Center": return w(prim("box", { variant: "center", gap: p.gap ?? 8 }, kids));
      case "Spacer": return w(prim("box", { variant: "spacer", size: p.size ?? 8 }, []));
      case "Divider": return w(prim("divider", { label: p.label }, []));
      // 2. Typography & Feedback (10) -> text / box / markdown
      case "Heading": return w(prim("text", { variant: "heading", level: p.level ?? 2, tone: p.tone, text: p.text ?? textOf(kids) }, []));
      case "Text": return w(prim("text", { variant: "body", tone: p.tone, bold: p.bold, mono: p.mono, text: p.text ?? textOf(kids) }, []));
      case "Badge": return w(prim("text", { variant: "badge", tone: p.tone, text: p.text ?? p.label ?? textOf(kids) }, []));
      case "Tag": return w(prim("text", { variant: "tag", tone: p.tone, text: p.text ?? p.label ?? textOf(kids), onRemove: p.onRemove }, []));
      case "Kbd": return w(prim("text", { variant: "kbd", text: p.text ?? textOf(kids) }, []));
      case "Callout": return w(prim("box", { variant: "callout", title: p.title, tone: p.tone ?? "info", gap: 6 }, kids.length ? kids : (p.text ? [prim("text", { variant: "body", text: p.text }, [])] : [])));
      case "Alert": return w(prim("box", { variant: "alert", title: p.title, tone: p.tone ?? "warn", gap: 6 }, kids.length ? kids : (p.text ? [prim("text", { variant: "body", text: p.text }, [])] : [])));
      case "EmptyState": return w(prim("box", { variant: "empty", title: p.title || "No items", subtitle: p.description || p.subtitle }, kids));
      case "KeyValue": {
        const items = Array.isArray(p.items) ? p.items.slice(0, 40) : [];
        return w(prim("box", { variant: "kv", gap: 6 }, items.map((it, i) =>
          prim("box", { variant: "kvRow", key: String(i) }, [
            prim("text", { variant: "muted", text: String(it?.label ?? "") }, []),
            prim("text", { variant: "body", bold: true, tone: it?.tone, text: String(it?.value ?? "") }, []),
          ]))));
      }
      case "Markdown": return w(prim("markdown", { text: String(p.text ?? textOf(kids)) }, []));
      // 3. Form Controls (16) -> field (+ composites)
      case "Slider": {
        const min = toNum(p.min ?? 0), max = toNum(p.max ?? 100), step = toNum(p.step ?? 1);
        const [rawV, set] = bindVal(min);
        const snap = rt.snapRange || snapToStepGrid;
        const v = snap(min, max, step, toNum(rawV));
        const boundKey = p.valueKey ? String(p.valueKey) : (typeof set === "function" ? set[STATE_KEY] : undefined);
        if (boundKey) {
          rt.registerRange?.(boundKey, { min, max, step });
          if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, rawV)) rt.scheduleNormalize?.(boundKey, v);
        }
        const onChange = set ? (val => {
          const rawNum = toNum(val);
          const snapped = snap(min, max, step, rawNum);
          if (set[STATE_KEY]) set(snapped, rawNum);
          else set(snapped);
        }) : undefined;
        return w(prim("field", { kind: "slider", label: p.label, min, max, step, unit: p.unit, value: v, disabled: p.disabled, onChange }, []));
      }
      case "RangeSlider": {
        const min = toNum(p.min ?? 0), max = toNum(p.max ?? 100), step = toNum(p.step ?? 1) || 1;
        const snap = rt.snapRange || snapToStepGrid;
        const [pair, set] = bindVal([min, max]);
        const lo = snap(min, max, step, Array.isArray(pair) ? toNum(pair[0]) : min);
        const hi = snap(min, max, step, Array.isArray(pair) ? toNum(pair[1]) : max);
        return w(prim("box", { variant: "card", title: p.label, subtitle: `${lo}${p.unit ? " " + p.unit : ""} – ${hi}${p.unit ? " " + p.unit : ""}`, gap: 6 }, [
          prim("field", { key: "lo", kind: "slider", label: p.minLabel || "Min", min, max, step, unit: p.unit, value: lo, disabled: p.disabled, onChange: v => set?.([Math.min(snap(min, max, step, toNum(v)), hi), hi]) }, []),
          prim("field", { key: "hi", kind: "slider", label: p.maxLabel || "Max", min, max, step, unit: p.unit, value: hi, disabled: p.disabled, onChange: v => set?.([lo, Math.max(snap(min, max, step, toNum(v)), lo)]) }, []),
        ]));
      }
      case "Input": {
        const [v, set] = bindVal("");
        return w(prim("field", { kind: p.inputType || p.type || "text", label: p.label, value: v, placeholder: p.placeholder, min: p.min, max: p.max, step: p.step, disabled: p.disabled, onChange: set }, []));
      }
      case "NumberInput": {
        const [v, set] = bindVal(p.min ?? 0);
        const step = toNum(p.step ?? 1) || 1;
        const clampN = n => {
          let out = toNum(n);
          if (p.min !== undefined) out = Math.max(toNum(p.min), out);
          if (p.max !== undefined) out = Math.min(toNum(p.max), out);
          return Number(out.toFixed(8));
        };
        return w(prim("box", { variant: "row", gap: 6, align: "end", wrap: false }, [
          prim("field", { key: "num", kind: "number", label: p.label, value: v, min: p.min, max: p.max, step, unit: p.unit, disabled: p.disabled, onChange: val => set?.(clampN(val)) }, []),
          prim("button", { key: "dec", label: "−", variant: "secondary", disabled: p.disabled, onClick: () => set?.(clampN(toNum(v) - step)) }, []),
          prim("button", { key: "inc", label: "+", variant: "secondary", disabled: p.disabled, onClick: () => set?.(clampN(toNum(v) + step)) }, []),
        ]));
      }
      case "Textarea": {
        const [v, set] = bindVal("");
        return w(prim("field", { kind: "textarea", label: p.label, value: v, placeholder: p.placeholder, disabled: p.disabled, onChange: set }, []));
      }
      case "Checkbox": {
        const [v, set] = bindVal(Boolean(p.checked ?? p.value));
        return w(prim("field", { kind: "checkbox", label: p.label, value: Boolean(p.checked ?? v), disabled: p.disabled, onChange: set }, []));
      }
      case "Switch": {
        const [v, set] = bindVal(Boolean(p.checked ?? p.value));
        return w(prim("field", { kind: "switch", label: p.label, value: Boolean(p.checked ?? v), disabled: p.disabled, onChange: set }, []));
      }
      case "Select": {
        const opts = normOpts(p.options);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(prim("field", { kind: "select", label: p.label, options: opts, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "RadioGroup": {
        const opts = normOpts(p.options);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(prim("field", { kind: "radio", label: p.label, options: opts, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "SegmentedControl": {
        const opts = normOpts(p.options || p.items);
        const [v, set] = bindVal(opts[0]?.value ?? "");
        return w(prim("switcher", { kind: "segmented", label: p.label, items: opts, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "DatePicker": {
        const [v, set] = bindVal("");
        return w(prim("field", { kind: "date", label: p.label, value: v, min: p.min, max: p.max, disabled: p.disabled, onChange: set }, []));
      }
      case "TimePicker": {
        const [v, set] = bindVal("");
        return w(prim("field", { kind: "time", label: p.label, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "ColorPicker": {
        const [v, set] = bindVal("#257de0");
        return w(prim("field", { kind: "color", label: p.label, value: v, disabled: p.disabled, onChange: set }, []));
      }
      case "Combobox": {
        const opts = normOpts(p.options);
        const [q, setQ] = rt.useState("");
        const [v, set] = bindVal(opts[0]?.value ?? "");
        const filtered = q ? opts.filter(o => o.label.toLowerCase().includes(String(q).toLowerCase())) : opts;
        return w(prim("box", { variant: "stack", gap: 6 }, [
          prim("field", { key: "filter", kind: "text", label: p.label, placeholder: p.placeholder || "Filter…", value: q, onChange: setQ }, []),
          prim("field", { key: "select", kind: "select", label: "", options: filtered.length ? filtered : opts, value: v, disabled: p.disabled, onChange: set }, []),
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
        return w(prim("box", { variant: "stack", gap: 6 }, [
          ...(p.label ? [prim("text", { key: "lbl", variant: "muted", text: String(p.label) }, [])] : []),
          prim("box", { key: "opts", variant: "row", gap: 6, wrap: true }, opts.map(o =>
            prim("button", { key: `opt:${String(o.value)}`, label: o.label, variant: selected.includes(o.value) ? "primary" : "secondary", pressed: selected.includes(o.value), disabled: p.disabled, onClick: () => toggle(o.value) }, []))),
        ]));
      }
      case "TagInput": {
        const [draft, setDraft] = rt.useState("");
        const [cur, set] = bindVal([]);
        const tags = Array.isArray(cur) ? cur : [];
        const add = () => {
          const clean = String(draft || "").trim().slice(0, 200);
          if (!clean || tags.includes(clean) || tags.length >= 32) return;
          set?.([...tags, clean]); setDraft("");
        };
        return w(prim("box", { variant: "stack", gap: 6 }, [
          prim("box", { key: "bar", variant: "row", gap: 6, align: "end", wrap: false }, [
            prim("field", { key: "draft", kind: "text", label: p.label, placeholder: p.placeholder || "Add tag…", value: draft, onChange: setDraft }, []),
            prim("button", { key: "add", label: p.addLabel || "Add", variant: "secondary", onClick: add }, []),
          ]),
          prim("box", { key: "tags", variant: "row", gap: 6, wrap: true }, tags.map((t, i) =>
            prim("text", { variant: "tag", key: `tag:${String(t)}:${i}`, text: String(t), onRemove: () => set?.(tags.filter((_, idx) => idx !== i)) }, []))),
        ]));
      }
      // 4. Actions (5) -> button / box
      case "Button": return w(prim("button", { label: p.label ?? textOf(kids) ?? "Action", variant: p.variant ?? "secondary", disabled: p.disabled, onClick: p.onClick }, []));
      case "IconButton": return w(prim("button", { label: p.icon || p.label || "•", ariaLabel: p.label || p.ariaLabel, variant: p.variant ?? "ghost", disabled: p.disabled, onClick: p.onClick }, []));
      case "CopyButton": return w(prim("button", { label: p.label || "Copy", variant: p.variant ?? "secondary", copyText: String(p.text ?? p.value ?? ""), disabled: p.disabled }, []));
      case "ToggleButton": {
        const [on, set] = bindVal(Boolean(p.pressed ?? p.value));
        const active = Boolean(p.pressed ?? on);
        return w(prim("button", { label: p.label ?? textOf(kids), variant: active ? "primary" : "secondary", pressed: active, disabled: p.disabled, onClick: () => set?.(!active) }, []));
      }
      case "ConfirmBar": return w(prim("box", { variant: "callout", tone: p.tone || "warn", gap: 8 }, [
        prim("text", { variant: "body", text: String(p.message || "Confirm this action?") }, []),
        prim("box", { variant: "row", gap: 6 }, [
          prim("button", { label: p.confirmLabel || "Confirm", variant: "primary", onClick: p.onConfirm }, []),
          ...(p.onCancel ? [prim("button", { label: p.cancelLabel || "Cancel", variant: "ghost", onClick: p.onCancel }, [])] : []),
        ]),
      ]));
      // 5. Navigation & Overlays (10) -> switcher / disclosure
      case "Tabs": {
        const items = normOpts(p.items || p.options);
        const [cur, set] = p.valueKey
          ? rt.useValue(String(p.valueKey), p.defaultValue ?? items[0]?.value ?? "")
          : (p.value !== undefined ? [p.value, p.onChange] : rt.useState(p.defaultValue ?? items[0]?.value ?? ""));
        const filtered = kids.filter(k => !k || k.$p !== "tabPanel" || k.props.value === cur);
        return w(prim("box", { variant: "stack", gap: 8 }, [
          prim("switcher", { key: "tabs-bar", kind: "tabs", label: p.label, items, value: cur, onChange: set }, []),
          ...filtered.map((k, idx) => (k?.$p === "tabPanel" ? prim("box", { key: `tab:${String(k.props.value ?? idx)}`, variant: "stack", gap: 8 }, k.children) : k)),
        ]));
      }
      case "TabPanel": return w(prim("tabPanel", { value: p.value }, kids));
      case "Accordion":
      case "Collapsible": {
        const [open, set] = p.open !== undefined ? [Boolean(p.open), p.onToggle] : rt.useState(Boolean(p.defaultOpen));
        return w(prim("disclosure", { kind: "accordion", title: p.title || p.label || "Details", open: Boolean(open), onToggle: set }, kids));
      }
      case "Stepper": {
        const steps = normOpts(p.steps || p.items);
        const [idx, set] = p.active !== undefined ? [toNum(p.active), p.onChange] : rt.useState(0);
        return w(prim("switcher", { kind: "stepper", items: steps, value: idx, onChange: set }, kids));
      }
      case "Carousel": {
        const slides = Array.isArray(p.items) && p.items.length ? p.items : kids;
        const [idx, set] = rt.useState(0);
        const safeIdx = slides.length ? Math.max(0, Math.min(slides.length - 1, toNum(idx))) : 0;
        const current = slides[safeIdx];
        const body = current && typeof current === "object" && current.$p ? [current]
          : isObj(current) ? [prim("box", { variant: "card", title: current.title, subtitle: current.subtitle }, current.text ? [prim("text", { variant: "body", text: String(current.text) }, [])] : [])]
          : [prim("text", { variant: "body", text: String(current ?? "") }, [])];
        return w(prim("box", { variant: "stack", gap: 8 }, [
          ...body,
          prim("box", { variant: "row", gap: 8, justify: "between" }, [
            prim("button", { label: "←", variant: "secondary", disabled: safeIdx <= 0, onClick: () => set(safeIdx - 1) }, []),
            prim("text", { variant: "muted", text: `${slides.length ? safeIdx + 1 : 0} / ${slides.length}` }, []),
            prim("button", { label: "→", variant: "secondary", disabled: safeIdx >= slides.length - 1, onClick: () => set(safeIdx + 1) }, []),
          ]),
        ]));
      }
      case "Modal":
      case "Drawer":
      case "Popover":
      case "Tooltip": {
        const [open, set] = p.open !== undefined ? [Boolean(p.open), p.onOpenChange] : rt.useState(false);
        return w(prim("disclosure", { kind: tag.toLowerCase(), title: p.title || p.label, triggerLabel: p.triggerLabel || p.label || tag, text: p.text, open: Boolean(open), onToggle: set }, kids));
      }
      // 6. Data Viz, Developer & Media (16)
      case "Metric": return w(prim("metric", { kind: "metric", label: p.label, value: p.value, unit: p.unit, tone: p.tone }, []));
      case "StatCard": return w(prim("metric", { kind: "stat", label: p.label, value: p.value, delta: p.delta, unit: p.unit, tone: p.tone, values: p.sparkline }, []));
      case "Progress": return w(prim("metric", { kind: "progress", label: p.label, value: p.value, max: p.max ?? 100, tone: p.tone }, []));
      case "RingProgress": return w(prim("metric", { kind: "ring", label: p.label, value: p.value, max: p.max ?? 100, tone: p.tone, unit: p.unit }, []));
      case "Sparkline": return w(prim("metric", { kind: "sparkline", label: p.label, values: p.values || p.data || [], tone: p.tone }, []));
      case "Chart": return w(prim("chart", { kind: p.kind || "line", label: p.label, labels: p.labels, series: p.series, data: p.data, height: p.height, unit: p.unit, onSelect: p.onSelect }, []));
      case "DataTable": return w(prim("table", { label: p.label, columns: p.columns, rows: p.rows, searchable: p.searchable, sortable: p.sortable, pageSize: p.pageSize, selectedRow: p.selectedRow, onSelect: p.onSelect }, []));
      case "ComparisonMatrix": return w(prim("table", { label: p.label || p.title, columns: p.columns, rows: p.rows, searchable: false, sortable: Boolean(p.sortable), compact: true }, []));
      case "Diagram": return w(prim("diagram", { label: p.label, direction: p.direction || "LR", nodes: p.nodes, edges: p.edges, selectedId: p.selectedId, onSelect: p.onSelect }, []));
      case "CodeBlock": return w(prim("code", { kind: "code", code: String(p.code ?? textOf(kids)), language: p.language, title: p.title, copyable: p.copyable !== false }, []));
      case "DiffViewer": return w(prim("code", { kind: "diff", before: String(p.before ?? ""), after: String(p.after ?? ""), title: p.title }, []));
      case "TreeView": {
        const renderBranch = (item, depth, idx) => {
          if (depth > 5) return null;
          if (!isObj(item) && !Array.isArray(item)) return prim("text", { variant: "code", text: String(item) }, []);
          const entries = Array.isArray(item) ? item.map((v, i) => [`[${i}]`, v]) : Object.entries(item).slice(0, 32);
          return prim("box", { variant: "stack", gap: 4 }, entries.map(([k, v], i) => (isObj(v) || Array.isArray(v))
            ? prim("disclosure", { kind: "accordion", title: `${k} (${Array.isArray(v) ? v.length : Object.keys(v).length})`, open: depth < 1 }, [renderBranch(v, depth + 1, i)].filter(Boolean))
            : prim("box", { variant: "kvRow", key: `${depth}-${idx}-${i}` }, [
                prim("text", { variant: "muted", text: String(k) }, []),
                prim("text", { variant: "code", text: String(v) }, []),
              ])));
        };
        return w(prim("box", { variant: "card", title: p.title, gap: 6 }, [renderBranch(p.data ?? {}, 0, 0)].filter(Boolean)));
      }
      case "Timeline": {
        const items = Array.isArray(p.items) ? p.items.slice(0, 32) : [];
        return w(prim("box", { variant: "timeline", gap: 8 }, items.map((it, i) =>
          prim("box", { variant: "timelineItem", tone: it?.tone, key: String(i) }, [
            prim("box", { variant: "row", gap: 8, justify: "between" }, [
              prim("text", { variant: "body", bold: true, text: String(it?.title ?? "") }, []),
              ...(it?.time ? [prim("text", { variant: "muted", text: String(it.time) }, [])] : []),
            ]),
            ...(it?.detail ? [prim("text", { variant: "muted", text: String(it.detail) }, [])] : []),
          ]))));
      }
      case "EditableList": {
        const [draft, setDraft] = rt.useState("");
        const [list, set] = bindVal([]);
        const items = Array.isArray(list) ? list : [];
        const add = () => {
          const clean = String(draft || "").trim().slice(0, 200);
          if (!clean || items.length >= 48) return;
          set?.([...items, { id: String(Date.now()), text: clean, done: false }]); setDraft("");
        };
        return w(prim("box", { variant: "stack", gap: 8 }, [
          prim("box", { key: "bar", variant: "row", gap: 6, align: "end", wrap: false }, [
            prim("field", { key: "draft", kind: "text", label: p.label, placeholder: p.placeholder || "Add item…", value: draft, onChange: setDraft }, []),
            prim("button", { key: "add", label: p.addLabel || "Add", variant: "primary", onClick: add }, []),
          ]),
          ...items.map((it, i) => {
            const label = isObj(it) ? String(it.text ?? it.label ?? "") : String(it);
            const done = isObj(it) ? Boolean(it.done) : false;
            return prim("box", { variant: "row", gap: 6, justify: "between", key: String(isObj(it) && it.id ? it.id : i) }, [
              prim("field", { key: "chk", kind: "checkbox", label, value: done, onChange: v => set?.(items.map((x, j) => j === i ? (isObj(x) ? { ...x, done: Boolean(v) } : { text: String(x), done: Boolean(v) }) : x)) }, []),
              prim("button", { key: "rm", label: "×", variant: "ghost", ariaLabel: "Remove", onClick: () => set?.(items.filter((_, j) => j !== i)) }, []),
            ]);
          }),
        ]));
      }
      case "Image": return w(prim("media", { kind: "image", src: p.src, asset: p.asset, alt: p.alt || p.label || "", loading: Boolean(p.loading) }, []));
      default: return null;
    }
  }

  // --- Fuel-bounded AST evaluator ---
  function createInstance({ readValue, writeValue, onAction, onRerender, snapRange, registerRange }) {
    let localSlots = [], memoSlots = [], timers = [];
    let currentProgram = null, inEvent = false;

    function clearTimers() {
      if (typeof clearInterval === "function") for (const id of timers) clearInterval(id);
      timers = [];
    }

    function makeEnv(ctx) {
      const env = Object.create(null);
      env.useValue = (key, initial) => {
        if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(key) || FORBIDDEN.has(key.toLowerCase())) {
          throw Error("Invalid useValue key");
        }
        let val = readValue(key);
        if (val === undefined && initial !== undefined) {
          writeValue(key, initial, false);
          val = readValue(key);
          if (val === undefined) val = initial;
        }
        const setter = (next, raw) => {
          const cur = readValue(key);
          const resolved = typeof next === "function" ? next(cur) : next;
          writeValue(key, resolved, true, raw !== undefined ? { raw } : undefined);
        };
        setter[STATE_KEY] = key;
        return [val, setter];
      };
      env.useState = initial => {
        const idx = ctx.stateCursor++;
        if (!(idx in localSlots)) localSlots[idx] = typeof initial === "function" ? initial() : initial;
        return [localSlots[idx], next => {
          localSlots[idx] = typeof next === "function" ? next(localSlots[idx]) : next;
          onRerender();
        }];
      };
      env.useMemo = (fn, deps) => {
        const idx = ctx.memoCursor++;
        const prev = memoSlots[idx];
        const same = prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length
          && deps.every((d, i) => Object.is(d, prev.deps[i]));
        if (same) return prev.val;
        const val = typeof fn === "function" ? fn() : undefined;
        memoSlots[idx] = { deps: Array.isArray(deps) ? deps.slice() : null, val };
        return val;
      };
      env.useInterval = (fn, ms) => {
        const delay = Math.max(100, toNum(ms) || 1000);
        if (ctx.newTimers.length < MAX_TIMERS && typeof fn === "function") ctx.newTimers.push({ fn, delay });
      };
      env.actions = Object.freeze({
        share: () => { if (!inEvent) throw Error("actions.share requires a user click"); return onAction({ share: true }); },
        message: text => { if (!inEvent) throw Error("actions.message requires a user click"); return onAction({ message: String(text || "").slice(0, 500) }); },
      });
      env.Math = Math;
      env.Number = Number;
      env.String = String;
      env.Boolean = Boolean;
      env.Array = Object.freeze({ isArray: Array.isArray, from: (v, fn) => Array.from(v || [], fn).slice(0, MAX_ARRAY) });
      env.Object = Object.freeze({
        keys: o => isObj(o) ? Object.keys(o) : [],
        values: o => isObj(o) ? Object.values(o) : [],
        entries: o => isObj(o) ? Object.entries(o) : [],
        fromEntries: e => {
          const out = Object.create(null);
          for (const pair of e || []) if (Array.isArray(pair) && !FORBIDDEN.has(String(pair[0]))) out[String(pair[0])] = pair[1];
          return out;
        },
      });
      env.JSON = Object.freeze({ parse: JSON.parse, stringify: JSON.stringify });
      env.parseInt = parseInt;
      env.parseFloat = parseFloat;
      env.isNaN = Number.isNaN;
      env.isFinite = Number.isFinite;
      env.clamp = (v, lo, hi) => Math.min(Math.max(toNum(v), toNum(lo)), toNum(hi));
      env.round = (v, digits = 0) => Number(toNum(v).toFixed(Math.min(12, Math.max(0, Math.trunc(toNum(digits))))));
      env.range = (n, start = 0) => Array.from({ length: Math.max(0, Math.min(MAX_ARRAY, Math.trunc(toNum(n)))) }, (_, i) => start + i);
      env.formatNumber = (v, digits = 2) => Number.isFinite(Number(v)) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.min(12, Math.max(0, digits)) }).format(Number(v)) : "";
      env.formatCurrency = (v, currency = "USD") => {
        try { return new Intl.NumberFormat(undefined, { style: "currency", currency: String(currency) }).format(Number(v)); }
        catch { return String(v ?? ""); }
      };
      env.formatPercent = (v, digits = 1) => Number.isFinite(Number(v)) ? `${(Number(v) * 100).toFixed(Math.min(6, Math.max(0, digits)))}%` : "";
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
      if (pat.p === "id") { scope.vars[pat.name] = val; return; }
      if (pat.p === "arr") {
        const arr = Array.isArray(val) ? val : [];
        pat.items.forEach((it, i) => { if (it) bindPat(it, arr[i], scope, ctx, depth + 1); });
        return;
      }
      if (pat.p === "obj") {
        const obj = isObj(val) ? val : {};
        for (const prop of pat.props) {
          if (FORBIDDEN.has(prop.key)) continue;
          const v = Object.hasOwn(obj, prop.key) ? obj[prop.key] : (prop.def ? evalExpr(prop.def, scope, ctx, depth + 1) : undefined);
          bindPat(prop.bind, v, scope, ctx, depth + 1);
        }
      }
    }

    function safeGet(obj, prop) {
      if (obj === null || obj === undefined) return undefined;
      const key = String(prop);
      if (FORBIDDEN.has(key)) throw Error(`Disallowed property: ${key}`);
      if (Array.isArray(obj)) {
        if (key === "length") return obj.length;
        if (/^\d+$/.test(key)) return obj[Number(key)];
        if (SAFE_ARR.has(key)) {
          if (key === "sort") return fn => obj.slice().sort(fn);
          if (key === "reverse") return () => obj.slice().reverse();
          return (...args) => {
            const res = obj[key](...args);
            return Array.isArray(res) && res.length > MAX_ARRAY ? res.slice(0, MAX_ARRAY) : res;
          };
        }
        return undefined;
      }
      if (typeof obj === "string") {
        if (key === "length") return obj.length;
        if (/^\d+$/.test(key)) return obj[Number(key)];
        if (SAFE_STR.has(key)) return (...args) => obj[key](...args);
        return undefined;
      }
      if (typeof obj === "number") {
        if (SAFE_NUM.has(key)) return (...args) => obj[key](...args);
        return undefined;
      }
      if (typeof obj === "object" && Object.hasOwn(obj, key)) return obj[key];
      return undefined;
    }

    function evalExpr(node, scope, ctx, depth) {
      if (!node) return undefined;
      if (++ctx.fuel > MAX_FUEL) throw Error("CCUI execution budget exceeded");
      if (depth > MAX_DEPTH) throw Error("CCUI recursion limit exceeded");
      switch (node.k) {
        case "lit": return node.v;
        case "id": return lookup(scope, node.name);
        case "tpl": return node.parts.map(p => { const v = evalExpr(p, scope, ctx, depth + 1); return v === undefined || v === null ? "" : String(v); }).join("");
        case "arr": {
          const out = [];
          for (const it of node.items) {
            const v = evalExpr(it.expr, scope, ctx, depth + 1);
            if (it.spread && Array.isArray(v)) out.push(...v);
            else out.push(v);
            if (out.length > MAX_ARRAY) throw Error("CCUI array size limit exceeded");
          }
          return out;
        }
        case "obj": {
          const out = Object.create(null);
          for (const pr of node.props) {
            if (pr.spread) {
              const v = evalExpr(pr.expr, scope, ctx, depth + 1);
              if (isObj(v)) for (const [k, val] of Object.entries(v)) if (!FORBIDDEN.has(k)) out[k] = val;
            } else {
              const k = String(pr.computed ? evalExpr(pr.key, scope, ctx, depth + 1) : pr.key);
              if (FORBIDDEN.has(k)) throw Error(`Disallowed property: ${k}`);
              out[k] = evalExpr(pr.val, scope, ctx, depth + 1);
            }
          }
          return out;
        }
        case "fn": {
          const captured = scope;
          return (...callArgs) => {
            const fnScope = createScope(captured);
            node.params.forEach((param, i) => {
              const val = param.rest ? callArgs.slice(i)
                : (callArgs[i] !== undefined ? callArgs[i] : (param.def ? evalExpr(param.def, fnScope, ctx, depth + 1) : undefined));
              bindPat(param.pat, val, fnScope, ctx, depth + 1);
            });
            const r = evalBlock(node.body, fnScope, ctx, depth + 1);
            return r?.sig === SIGNAL.RET ? r.val : undefined;
          };
        }
        case "un": {
          if (node.op === "++" || node.op === "--") {
            const delta = node.op === "++" ? 1 : -1;
            const prev = toNum(evalExpr(node.arg, scope, ctx, depth + 1));
            const next = prev + delta;
            if (node.arg.k === "id") assignVar(scope, node.arg.name, next);
            return node.prefix ? next : prev;
          }
          const v = evalExpr(node.arg, scope, ctx, depth + 1);
          if (node.op === "!") return !v;
          if (node.op === "-") return -v;
          if (node.op === "+") return +v;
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
            case "+": return l + r;
            case "-": return l - r;
            case "*": return l * r;
            case "/": return l / r;
            case "%": return l % r;
            case "**": return l ** r;
            case "===": return l === r;
            case "!==": return l !== r;
            case "==": return l == r;
            case "!=": return l != r;
            case "<": return l < r;
            case "<=": return l <= r;
            case ">": return l > r;
            case ">=": return l >= r;
            default: return undefined;
          }
        }
        case "cond": return evalExpr(node.test, scope, ctx, depth + 1)
          ? evalExpr(node.cons, scope, ctx, depth + 1) : evalExpr(node.alt, scope, ctx, depth + 1);
        case "asg": {
          const rhs = evalExpr(node.right, scope, ctx, depth + 1);
          const applyOp = cur => node.op === "=" ? rhs : node.op === "+=" ? cur + rhs : node.op === "-=" ? cur - rhs : node.op === "*=" ? cur * rhs : cur / rhs;
          if (node.left.k === "id") return assignVar(scope, node.left.name, applyOp(lookup(scope, node.left.name)));
          const obj = evalExpr(node.left.obj, scope, ctx, depth + 1);
          const prop = String(node.left.computed ? evalExpr(node.left.prop, scope, ctx, depth + 1) : node.left.prop);
          if (!obj || typeof obj !== "object" || FORBIDDEN.has(prop)) throw Error("Invalid member assignment");
          return (obj[prop] = applyOp(obj[prop]));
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
            const v = evalExpr(a.expr, scope, ctx, depth + 1);
            if (a.spread && Array.isArray(v)) args.push(...v);
            else args.push(v);
          }
          return fn(...args);
        }
        case "jsx": {
          if (++ctx.nodes > MAX_NODES) throw Error("CCUI rendered node limit exceeded");
          const props = Object.create(null);
          for (const pr of node.props) {
            if (pr.spread) {
              const obj = evalExpr(pr.expr, scope, ctx, depth + 1);
              if (isObj(obj)) for (const [k, v] of Object.entries(obj)) if (!FORBIDDEN.has(k)) props[k] = v;
            } else {
              const val = evalExpr(pr.val, scope, ctx, depth + 1);
              // Wrap callback handlers so host actions are only permitted during user-triggered events
              if (typeof val === "function" && pr.name.startsWith("on")) {
                const wrapped = (...cbArgs) => {
                  const prev = inEvent; inEvent = true;
                  const savedFuel = ctx.fuel, savedNodes = ctx.nodes;
                  ctx.fuel = 0; ctx.nodes = 0;
                  try { return val(...cbArgs); } finally { ctx.fuel = savedFuel; ctx.nodes = savedNodes; inEvent = prev; }
                };
                if (val[STATE_KEY]) wrapped[STATE_KEY] = val[STATE_KEY];
                props[pr.name] = wrapped;
              } else {
                props[pr.name] = val;
              }
            }
          }
          const kids = node.children.map(ch => evalExpr(ch, scope, ctx, depth + 1));
          return lower(node.tag, props, kids, ctx.rt, node.sid);
        }
        default: return undefined;
      }
    }

    function evalBlock(stmts, scope, ctx, depth) {
      if (depth > MAX_DEPTH) throw Error("CCUI block nesting too deep");
      // Hoist function declarations inside block
      for (const s of stmts) if (s.k === "fndecl") {
        scope.vars[s.name] = (...callArgs) => {
          const fnScope = createScope(scope);
          s.params.forEach((param, i) => {
            const val = param.rest ? callArgs.slice(i) : callArgs[i];
            bindPat(param.pat, val, fnScope, ctx, depth + 1);
          });
          const r = evalBlock(s.body, fnScope, ctx, depth + 1);
          return r?.sig === SIGNAL.RET ? r.val : undefined;
        };
      }
      for (const s of stmts) {
        if (++ctx.fuel > MAX_FUEL) throw Error("CCUI execution budget exceeded");
        if (s.k === "fndecl") continue;
        if (s.k === "decl") { bindPat(s.pat, s.init ? evalExpr(s.init, scope, ctx, depth + 1) : undefined, scope, ctx, depth + 1); continue; }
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
          while (evalExpr(s.test, scope, ctx, depth + 1)) {
            const r = evalBlock(s.body, createScope(scope), ctx, depth + 1);
            if (r?.sig === SIGNAL.RET) return r;
            if (r?.sig === SIGNAL.BRK) break;
          }
          continue;
        }
        if (s.k === "for") {
          const loopScope = createScope(scope);
          if (s.init) evalBlock([s.init], loopScope, ctx, depth + 1);
          while (!s.test || evalExpr(s.test, loopScope, ctx, depth + 1)) {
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
            for (const item of iter) {
              const iterScope = createScope(scope);
              bindPat(s.pat, item, iterScope, ctx, depth + 1);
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
        if (currentProgram !== program) { currentProgram = program; }
        const runPass = () => {
          const ctx = { fuel: 0, nodes: 0, stateCursor: 0, memoCursor: 0, newTimers: [], pendingNormalize: new Map() };
          const base = createScope(null);
          const env = makeEnv(ctx);
          base.vars = env;
          ctx.rt = {
            useValue: env.useValue,
            useState: env.useState,
            snapRange: snapRange || snapToStepGrid,
            registerRange,
            scheduleNormalize: (k, v) => ctx.pendingNormalize.set(k, v),
          };
          const result = evalBlock(program.body, base, ctx, 0);
          return { result, ctx };
        };
        try {
          let pass = runPass();
          if (pass.ctx.pendingNormalize.size > 0) {
            for (const [k, v] of pass.ctx.pendingNormalize) writeValue(k, v, false, { force: true });
            pass = runPass();
          }
          clearTimers();
          if (typeof setInterval === "function") {
            for (const t of pass.ctx.newTimers) timers.push(setInterval(() => {
              pass.ctx.fuel = 0; pass.ctx.nodes = 0;
              try { t.fn(); } catch { clearTimers(); }
            }, t.delay));
          }
          return { ok: true, tree: flatKids(pass.result?.val) };
        } catch (error) {
          return { ok: false, error: error?.message || "Render failed" };
        }
      },
      reset() { clearTimers(); localSlots = []; memoSlots = []; currentProgram = null; },
      dispose() { clearTimers(); },
    };
  }

  root.__ccuiSandbox = { createInstance, lower };
})(typeof globalThis !== "undefined" ? globalThis : self);
