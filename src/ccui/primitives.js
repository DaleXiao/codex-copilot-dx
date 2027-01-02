"use strict";
// 14-primitive DOM/SVG host renderer for CCUI v2 (zero dependencies, zero innerHTML).
// Drives all 66 catalog components lowered by sandbox-runtime.js with consistent theming,
// in-place keyed DOM reconciliation (preserving slider drag & input focus),
// 11 chart kinds (auto Y-margin + cross-series hover + toggleable legend), auto-layout layered
// Diagram with arrows, sortable/searchable/paginated DataTable, safe Markdown, CodeBlock & DiffViewer.

(function initCcuiPrimitives(root) {
  "use strict";
  const TONES = new Set(["muted", "good", "warn", "bad", "info"]);
  const ALIGNS = new Set(["start", "center", "end", "stretch", "baseline", "flex-start", "flex-end"]);
  const DASHES = ["", "6 3", "2 3", "10 3 2 3", "12 4", "3 3 7 3", "8 3 2 3 2 3", "1 4"];
  const SAFE_DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
  const MAX_MOUNT_NODES = 2000;
  const MAX_MOUNT_DEPTH = 32;
  let sigOverflowSeq = 0;
  let markerSeq = 0;
  const sliderFormatters = new Map();
  const optKey = v => `${typeof v}:${String(v)}`;

  function computeSliderGrid(min, max, step) {
    if (root.__ccuiCore?.createRangeGrid) {
      const grid = root.__ccuiCore.createRangeGrid({ min, max, step });
      return grid && Number.isFinite(grid.effectiveMax)
        ? { effectiveMax: grid.effectiveMax === 0 ? 0 : grid.effectiveMax, decimals: grid.decimals }
        : null;
    }
    if (![min, max, step].every(v => typeof v === "number" && Number.isFinite(v)) || step <= 0 || min >= max) return null;
    const maxK = Math.floor((max - min) / step + 1e-12);
    if (maxK < 1 || !Number.isFinite(maxK)) return null;
    const effectiveMax = Number((min + maxK * step).toPrecision(15));
    if (!Number.isFinite(effectiveMax)) return null;
    const dec = v => {
      const [m, e] = String(v).toLowerCase().split("e");
      const dot = m.indexOf(".");
      return Math.max(0, (dot < 0 ? 0 : m.length - dot - 1) - (e ? Number(e) : 0));
    };
    return { effectiveMax: effectiveMax === 0 ? 0 : effectiveMax, decimals: Math.max(dec(min), dec(max), dec(step)) };
  }

  function formatSliderValue(val, decimals, host) {
    if (!Number.isFinite(val)) return "";
    if (val === 0) return host.formatNumber(0);
    if (Math.abs(val) < 1e-6) return host.formatNumber(val);
    if (Number.isInteger(decimals) && decimals >= 0 && decimals <= 20 && typeof Intl?.NumberFormat === "function") {
      let fmt = sliderFormatters.get(decimals);
      if (!fmt) {
        fmt = new Intl.NumberFormat(undefined, { minimumFractionDigits: 0, maximumFractionDigits: decimals });
        sliderFormatters.set(decimals, fmt);
      }
      return fmt.format(val);
    }
    return host.formatNumber(val);
  }

  function dispatchEvent(host, ev, fn, ...args) {
    if (ev && ev.isTrusted === false) return undefined;
    if (typeof fn !== "function") return undefined;
    return host && typeof host.runEvent === "function" ? host.runEvent(fn, ...args) : fn(...args);
  }

  function safeSig(val) {
    let budget = 8192, len = 0, truncated = false;
    const ancestors = new Set();
    const take = s => {
      len += s.length;
      if (len > 131072) { truncated = true; budget = -1; return ""; }
      return s;
    };
    const takeLen = n => {
      len += n;
      if (len > 131072) { truncated = true; budget = -1; return false; }
      return true;
    };
    function ser(v, depth) {
      if (truncated || --budget < 0) { truncated = true; return ""; }
      if (v === null) return take("null");
      const t = typeof v;
      if (t === "undefined") return take("undefined");
      if (t === "boolean") return take(v ? "true" : "false");
      if (t === "number") return take(Object.is(v, -0) ? "-0" : String(v));
      if (t === "string") {
        if (v.length > 65536) { truncated = true; return ""; }
        return take(JSON.stringify(v));
      }
      if (t === "bigint") return take(`${v}n`);
      if (t !== "object") { truncated = true; return ""; }
      if (depth > 16) { truncated = true; return ""; }
      if (ancestors.has(v)) return take("\"[circular]\"");
      ancestors.add(v);
      try {
        if (Array.isArray(v)) {
          if (v.length > 256) { truncated = true; return ""; }
          const parts = [];
          for (let i = 0; i < v.length && !truncated && budget >= 0; i++) parts.push(ser(v[i], depth + 1));
          if (truncated || !takeLen(parts.length + 2)) return "";
          return `[${parts.join(",")}]`;
        }
        if (Object.prototype.toString.call(v) !== "[object Object]") { truncated = true; return ""; }
        const keys = Object.keys(v);
        if (keys.length > 64) { truncated = true; return ""; }
        const parts = [];
        for (let i = 0; i < keys.length && !truncated && budget >= 0; i++) {
          const k = keys[i];
          if (k.length > 65536) { truncated = true; return ""; }
          parts.push(`${take(JSON.stringify(k))}:${ser(v[k], depth + 1)}`);
        }
        if (truncated || !takeLen(parts.length * 2 + 2)) return "";
        return `{${parts.join(",")}}`;
      } finally {
        ancestors.delete(v);
      }
    }
    const out = ser(val, 0);
    return (budget < 0 || truncated) ? `#[truncated:${++sigOverflowSeq}]` : out;
  }

  function normalizeTableColumns(rawCols) {
    return (Array.isArray(rawCols) ? rawCols : []).slice(0, 16)
      .map(c => typeof c === "string"
        ? { key: c, label: c, format: undefined }
        : c && typeof c === "object"
          ? { key: String(c.key ?? ""), label: String(c.label ?? c.key ?? ""), format: c.format }
          : null)
      .filter(Boolean);
  }

  function projectChartSig(p, hasSelect) {
    const rawData = Array.isArray(p.data) ? p.data.slice(0, 64) : [];
    const labels = Array.isArray(p.labels)
      ? p.labels.slice(0, 64)
      : rawData.map(d => d?.label);
    const series = Array.isArray(p.series) && p.series.length
      ? p.series.slice(0, 8).map(s => [s?.label, Array.isArray(s?.values) ? s.values.slice(0, 64).map(num) : []])
      : rawData.length
        ? [[p.label, rawData.map(d => num(d?.value))]]
        : [];
    const height = Math.min(420, Math.max(140, num(p.height) ?? 220));
    const max = Math.max(1, num(p.max) ?? 100);
    return [p.kind || "line", p.label, labels, series, height, p.unit, max, hasSelect];
  }

  function projectTableSig(p, hasSelect) {
    const columns = normalizeTableColumns(p.columns);
    const rawRows = (Array.isArray(p.rows) ? p.rows : []).slice(0, 256);
    const pageSize = Math.max(1, Math.min(64, num(p.pageSize) ?? 12));
    return [
      p.label,
      columns.map(c => [c.key, c.label, c.format]),
      rawRows.map(row => columns.map((col, ci) => (Array.isArray(row) ? row[ci] : row?.[col.key]))),
      Boolean(p.searchable),
      Boolean(p.sortable),
      pageSize,
      Boolean(p.compact),
      hasSelect,
    ];
  }

  function projectDiagramSig(p, hasSelect) {
    const nodes = (Array.isArray(p.nodes) ? p.nodes : []).slice(0, 32).filter(n => n && typeof n.id === "string");
    const nodeIds = new Set(nodes.map(n => n.id));
    const edges = (Array.isArray(p.edges) ? p.edges : []).slice(0, 64).filter(e => e && nodeIds.has(e.from) && nodeIds.has(e.to));
    return [
      p.label,
      p.direction === "TB" ? "TB" : "LR",
      nodes.map(n => [n.id, n.label, n.subtitle, num(n.x), num(n.y), TONES.has(n.tone) ? n.tone : ""]),
      edges.map(e => [e.from, e.to, e.label, Boolean(e.dashed)]),
      p.selectedId,
      hasSelect,
    ];
  }

  function projectCodeSig(p) {
    if (p.kind === "diff") return ["diff", p.title, p.language, p.before, p.after];
    return ["code", p.title, p.language, p.code, p.copyable !== false];
  }

  function makeWidgetSelect(kind, handlers) {
    return (...args) => {
      if (kind === "table" && Array.isArray(handlers.rows) && typeof args[1] === "number" && args[1] >= 0 && args[1] < handlers.rows.length) {
        return handlers.onSelect?.(handlers.rows[args[1]], args[1]);
      }
      if (kind === "diagram" && Array.isArray(handlers.nodes) && typeof args[0] === "string") {
        const latest = handlers.nodes.slice(0, 32).find(n => n && n.id === args[0]);
        return handlers.onSelect?.(args[0], latest || args[1]);
      }
      return handlers.onSelect?.(...args);
    };
  }

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const svgEl = (tag, attrs = {}, text) => {
    const node = document.createElementNS ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const num = v => typeof v === "number" && Number.isFinite(v) ? v : (typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const toneCls = t => TONES.has(t) ? ` ui-tone-${t}` : "";

  function fmtVal(v, fmt, fmtNum) {
    if (v === undefined || v === null) return "";
    if (typeof v === "number" && Number.isFinite(v)) {
      if (fmt === "percent") return `${fmtNum(v * 100)}%`;
      if (fmt === "currency") { try { return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(v); } catch {} }
      return fmtNum(v);
    }
    return String(v);
  }

  // --- 1. Unified SVG Chart Engine (11 kinds) ---
  function renderChart(props, host) {
    const kind = props.kind || "line";
    const wrap = el("div", "ui-node ui-chart-wrap");
    const rawData = Array.isArray(props.data) ? props.data.slice(0, 64) : [];
    const labels = Array.isArray(props.labels) ? props.labels.slice(0, 64).map(String) : rawData.map(d => String(d?.label ?? ""));
    const series = Array.isArray(props.series) && props.series.length
      ? props.series.slice(0, 8).map((s, idx) => ({
        label: String(s?.label ?? `S${idx + 1}`),
        values: Array.isArray(s?.values) ? s.values.slice(0, 64).map(num) : [],
      }))
      : rawData.length ? [{ label: String(props.label || ""), values: rawData.map(d => num(d?.value)) }] : [];
    const height = Math.min(420, Math.max(140, num(props.height) ?? 220));
    const unit = props.unit ? ` ${props.unit}` : "";
    const hiddenSeries = new Set();
    const svg = svgEl("svg", { class: "ui-chart", height, role: "img", "aria-label": props.label || (host.zh ? "图表" : "Chart") });
    const legend = el("div", "ui-chart-legend");
    const tooltip = el("div", "ui-chart-tooltip");
    tooltip.hidden = true;
    const dataBox = el("details", "ui-chart-data");
    const dataBody = el("div", "ui-table-wrap");
    dataBox.append(el("summary", "", host.zh ? "数据" : "Data"), dataBody);
    wrap.append(svg, legend, tooltip, dataBox);

    function showTip(text) { tooltip.textContent = text; tooltip.hidden = false; }
    function hideTip() { tooltip.hidden = true; }
    let hoverMove = null, hoverLeave = null;
    svg.addEventListener("pointermove", ev => hoverMove?.(ev));
    svg.addEventListener("pointerleave", () => hoverLeave?.());

    function draw() {
      hoverMove = null;
      hoverLeave = null;
      hideTip();
      svg.replaceChildren();
      const visible = series.map((s, idx) => ({ ...s, idx })).filter(s => !hiddenSeries.has(s.idx));
      if (!visible.length) return;

      // Pie / Donut
      if (kind === "pie" || kind === "donut") {
        svg.setAttribute("viewBox", "0 0 360 220");
        const vals = visible[0].values.map(v => Math.max(0, v ?? 0));
        const total = vals.reduce((a, b) => a + b, 0) || 1;
        const cx = 110, cy = 112, r = 82, inner = kind === "donut" ? 46 : 0;
        let angle = -Math.PI / 2;
        if (props.label) svg.append(svgEl("text", { x: 12, y: 16, class: "ui-caption" }, props.label));
        vals.forEach((v, i) => {
          const sweep = (v / total) * Math.PI * 2;
          const a1 = angle, a2 = angle + sweep; angle = a2;
          const large = sweep > Math.PI ? 1 : 0;
          const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
          const x2 = cx + r * Math.cos(a2), y2 = cy + r * Math.sin(a2);
          let d;
          if (sweep >= Math.PI * 1.999) {
            d = `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`;
          } else if (inner > 0) {
            const ix1 = cx + inner * Math.cos(a2), iy1 = cy + inner * Math.sin(a2);
            const ix2 = cx + inner * Math.cos(a1), iy2 = cy + inner * Math.sin(a1);
            d = `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${inner} ${inner} 0 ${large} 0 ${ix2} ${iy2} Z`;
          } else {
            d = `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
          }
          const color = `var(--ui-series-${(i % 8) + 1})`;
          const pct = `${((v / total) * 100).toFixed(1)}%`;
          const text = `${labels[i] || `#${i + 1}`}: ${host.formatNumber(v)}${unit} (${pct})`;
          const slice = svgEl("path", { d, fill: color, stroke: "Canvas", "stroke-width": 1.5, tabindex: 0, role: "button", "aria-label": text });
          slice.addEventListener("pointerenter", () => showTip(text));
          slice.addEventListener("pointerleave", hideTip);
          slice.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: 0, pointIndex: i, label: labels[i], value: v }));
          svg.append(slice);
          if (i < 8) {
            const ly = 36 + i * 21;
            svg.append(svgEl("rect", { x: 212, y: ly - 9, width: 10, height: 10, rx: 2, fill: color }));
            svg.append(svgEl("text", { x: 228, y: ly }, `${String(labels[i] || i + 1).slice(0, 14)} · ${pct}`));
          }
        });
        if (kind === "donut") svg.append(svgEl("text", { x: cx, y: cy + 5, "text-anchor": "middle", class: "ui-caption" }, `${host.formatNumber(total)}${unit}`));
        return;
      }

      // Gauge
      if (kind === "gauge") {
        svg.setAttribute("viewBox", "0 0 320 180");
        const val = visible[0].values[0] ?? 0;
        const max = Math.max(1, num(props.max) ?? 100);
        const pct = Math.max(0, Math.min(1, val / max));
        const cx = 160, cy = 140, r = 92;
        const arc = (p) => {
          const a = Math.PI + p * Math.PI;
          return `${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}`;
        };
        if (props.label) svg.append(svgEl("text", { x: cx, y: 20, "text-anchor": "middle", class: "ui-caption" }, props.label));
        svg.append(svgEl("path", { d: `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`, fill: "none", stroke: "var(--border)", "stroke-width": 16, "stroke-linecap": "round" }));
        if (pct > 0) svg.append(svgEl("path", { d: `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${arc(pct)}`, fill: "none", stroke: "var(--ui-series-1)", "stroke-width": 16, "stroke-linecap": "round" }));
        svg.append(svgEl("text", { x: cx, y: cy - 8, "text-anchor": "middle", class: "ui-caption" }, `${host.formatNumber(val)}${unit}`));
        svg.append(svgEl("text", { x: cx, y: cy + 14, "text-anchor": "middle" }, `${(pct * 100).toFixed(0)}% / ${host.formatNumber(max)}`));
        return;
      }

      // Radar
      if (kind === "radar") {
        svg.setAttribute("viewBox", "0 0 360 240");
        const axes = Math.max(3, labels.length || visible[0].values.length);
        const maxVal = Math.max(1, ...visible.flatMap(s => s.values.filter(v => v !== undefined)));
        const cx = 180, cy = 128, r = 82;
        if (props.label) svg.append(svgEl("text", { x: 12, y: 16, class: "ui-caption" }, props.label));
        for (let ring = 1; ring <= 4; ring++) {
          const rr = (r * ring) / 4;
          const pts = Array.from({ length: axes }, (_, i) => {
            const a = -Math.PI / 2 + (i * Math.PI * 2) / axes;
            return `${cx + rr * Math.cos(a)},${cy + rr * Math.sin(a)}`;
          }).join(" ");
          svg.append(svgEl("polygon", { points: pts, fill: "none", stroke: "var(--border)", "stroke-width": 1 }));
        }
        for (let i = 0; i < axes; i++) {
          const a = -Math.PI / 2 + (i * Math.PI * 2) / axes;
          svg.append(svgEl("line", { x1: cx, y1: cy, x2: cx + r * Math.cos(a), y2: cy + r * Math.sin(a), stroke: "var(--border)" }));
          svg.append(svgEl("text", { x: cx + (r + 14) * Math.cos(a), y: cy + (r + 14) * Math.sin(a) + 3, "text-anchor": "middle" }, String(labels[i] || i + 1).slice(0, 12)));
        }
        visible.forEach(s => {
          const color = `var(--ui-series-${(s.idx % 8) + 1})`;
          const pts = Array.from({ length: axes }, (_, i) => {
            const a = -Math.PI / 2 + (i * Math.PI * 2) / axes;
            const ratio = Math.max(0, (s.values[i] ?? 0) / maxVal);
            return `${cx + r * ratio * Math.cos(a)},${cy + r * ratio * Math.sin(a)}`;
          }).join(" ");
          svg.append(svgEl("polygon", { points: pts, fill: color, "fill-opacity": 0.18, stroke: color, "stroke-width": 2 }));
        });
        return;
      }

      // Heatmap
      if (kind === "heatmap") {
        const cols = Math.max(1, labels.length, ...visible.map(s => s.values.length));
        const rows = visible.length;
        const left = 84, top = props.label ? 30 : 14, cellW = Math.max(24, Math.min(56, (620 - left) / cols)), cellH = Math.max(20, Math.min(34, 180 / Math.max(1, rows)));
        svg.setAttribute("viewBox", `0 0 ${Math.max(360, left + cols * cellW + 16)} ${top + rows * cellH + 28}`);
        if (props.label) svg.append(svgEl("text", { x: left, y: 16, class: "ui-caption" }, props.label));
        const all = visible.flatMap(s => s.values.filter(v => v !== undefined));
        const min = Math.min(0, ...all), max = Math.max(1, ...all), span = max - min || 1;
        visible.forEach((s, r) => {
          svg.append(svgEl("text", { x: left - 6, y: top + r * cellH + cellH * 0.65, "text-anchor": "end" }, s.label.slice(0, 12)));
          for (let c = 0; c < cols; c++) {
            const v = s.values[c];
            const ratio = v === undefined ? 0 : Math.max(0.08, (v - min) / span);
            const rect = svgEl("rect", { x: left + c * cellW + 1, y: top + r * cellH + 1, width: cellW - 2, height: cellH - 2, rx: 3, fill: "var(--ui-series-1)", "fill-opacity": ratio.toFixed(2) });
            const tip = `${s.label} · ${labels[c] || c + 1}: ${v === undefined ? "-" : host.formatNumber(v)}${unit}`;
            rect.addEventListener("pointerenter", () => showTip(tip));
            rect.addEventListener("pointerleave", hideTip);
            rect.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: s.idx, pointIndex: c, label: labels[c], value: v }));
            svg.append(rect);
          }
        });
        for (let c = 0; c < cols; c++) {
          svg.append(svgEl("text", { x: left + c * cellW + cellW / 2, y: top + rows * cellH + 16, "text-anchor": "middle" }, String(labels[c] || c + 1).slice(0, 8)));
        }
        return;
      }

      // Horizontal bar
      if (kind === "horizontalBar") {
        const slots = Math.max(1, labels.length, ...visible.map(s => s.values.length));
        const all = visible.flatMap(s => s.values.filter(v => v !== undefined));
        const max = Math.max(1, ...all);
        const maxLabelChars = Math.min(18, Math.max(4, ...labels.map(l => l.length)));
        const left = 18 + maxLabelChars * 7, right = 600, top = props.label ? 30 : 14, rowH = Math.max(22, Math.min(34, 190 / slots));
        svg.setAttribute("viewBox", `0 0 640 ${top + slots * rowH + 16}`);
        if (props.label) svg.append(svgEl("text", { x: left, y: 16, class: "ui-caption" }, props.label));
        for (let i = 0; i < slots; i++) {
          const y0 = top + i * rowH;
          svg.append(svgEl("text", { x: left - 8, y: y0 + rowH * 0.65, "text-anchor": "end" }, String(labels[i] || i + 1).slice(0, 18)));
          const barH = Math.max(6, (rowH - 6) / visible.length);
          visible.forEach((s, si) => {
            const v = Math.max(0, s.values[i] ?? 0);
            const w = Math.max(2, (v / max) * (right - left));
            const color = `var(--ui-series-${(s.idx % 8) + 1})`;
            const tip = `${s.label ? s.label + " · " : ""}${labels[i] || i + 1}: ${host.formatNumber(v)}${unit}`;
            const bar = svgEl("rect", { x: left, y: y0 + 3 + si * barH, width: w, height: barH - 2, rx: 3, fill: color });
            bar.addEventListener("pointerenter", () => showTip(tip));
            bar.addEventListener("pointerleave", hideTip);
            bar.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
            svg.append(bar);
          });
        }
        return;
      }

      // Cartesian charts: line | area | bar | stackedBar | scatter
      svg.setAttribute("viewBox", "0 0 640 248");
      const slots = Math.max(1, labels.length, ...visible.map(s => s.values.length));
      const allVals = kind === "stackedBar"
        ? Array.from({ length: slots }, (_, i) => visible.reduce((sum, s) => sum + Math.max(0, s.values[i] ?? 0), 0))
        : visible.flatMap(s => s.values.filter(v => v !== undefined));
      const min = Math.min(0, ...allVals), max = Math.max(1, ...allVals), span = max - min || 1;
      const tickLabels = Array.from({ length: 5 }, (_, i) => host.formatNumber(min + (span * i) / 4));
      // Auto-measure Y-axis left margin so large numbers never clip
      const left = Math.min(110, Math.max(46, Math.max(...tickLabels.map(t => t.length)) * 7.5 + 14));
      const right = 622, top = props.label ? 32 : 16, bottom = 208, plotW = right - left;
      const yAt = v => bottom - ((v - min) / span) * (bottom - top);
      const isBar = kind === "bar" || kind === "stackedBar";
      const groupW = isBar ? Math.min(120, (plotW / slots) * 0.68) : 0;
      const xAt = i => isBar
        ? left + ((i + 0.5) * plotW) / slots
        : left + (slots === 1 ? plotW / 2 : (i * plotW) / (slots - 1));

      if (props.label) svg.append(svgEl("text", { x: left, y: 15, class: "ui-caption" }, props.label));
      tickLabels.forEach((txt, i) => {
        const y = yAt(min + (span * i) / 4);
        svg.append(svgEl("line", { x1: left, y1: y, x2: right, y2: y, class: "ui-grid-line" }));
        svg.append(svgEl("text", { x: left - 7, y: y + 4, "text-anchor": "end" }, txt));
      });
      // Smart X-axis label thinning
      const maxXLabels = Math.max(2, Math.floor(plotW / 58));
      const labelStep = Math.max(1, Math.ceil(slots / maxXLabels));
      for (let i = 0; i < slots; i++) {
        if (i % labelStep !== 0 && i !== slots - 1) continue;
        svg.append(svgEl("text", { x: xAt(i), y: 230, "text-anchor": "middle" }, String(labels[i] ?? i + 1).slice(0, 12)));
      }

      if (kind === "stackedBar") {
        const w = Math.max(4, Math.min(44, groupW));
        for (let i = 0; i < slots; i++) {
          let acc = 0;
          for (const s of visible) {
            const v = Math.max(0, s.values[i] ?? 0);
            const yTop = yAt(acc + v), yBot = yAt(acc); acc += v;
            const color = `var(--ui-series-${(s.idx % 8) + 1})`;
            const tip = `${s.label} · ${labels[i] ?? i + 1}: ${host.formatNumber(v)}${unit}`;
            const rect = svgEl("rect", { x: xAt(i) - w / 2, y: yTop, width: w, height: Math.max(1, yBot - yTop), rx: 2, fill: color });
            rect.addEventListener("pointerenter", () => showTip(tip));
            rect.addEventListener("pointerleave", hideTip);
            rect.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
            svg.append(rect);
          }
        }
      } else if (kind === "bar") {
        const stepW = groupW / Math.max(1, visible.length);
        const barW = Math.max(2, Math.min(28, stepW - 2));
        visible.forEach((s, si) => {
          const color = `var(--ui-series-${(s.idx % 8) + 1})`;
          s.values.forEach((v, i) => {
            if (v === undefined) return;
            const x = xAt(i) - groupW / 2 + si * stepW + (stepW - barW) / 2;
            const y0 = yAt(0), yv = yAt(v);
            const tip = `${s.label ? s.label + " · " : ""}${labels[i] ?? i + 1}: ${host.formatNumber(v)}${unit}`;
            const rect = svgEl("rect", { x, y: Math.min(yv, y0), width: barW, height: Math.max(1, Math.abs(y0 - yv)), rx: Math.min(4, barW / 2), fill: color });
            rect.addEventListener("pointerenter", () => showTip(tip));
            rect.addEventListener("pointerleave", hideTip);
            rect.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
            svg.append(rect);
          });
        });
      } else {
        // line | area | scatter + cross-series hover guide
        // Append overlay BEFORE lines and data-point circles so circle clicks are never blocked.
        const overlay = svgEl("rect", { x: left, y: top, width: plotW, height: bottom - top, fill: "transparent", style: "cursor:crosshair" });
        svg.append(overlay);
        visible.forEach(s => {
          const color = `var(--ui-series-${(s.idx % 8) + 1})`;
          const pts = s.values.map((v, i) => v === undefined ? null : { x: xAt(i), y: yAt(v), v, i }).filter(Boolean);
          if (kind !== "scatter" && pts.length) {
            const lineD = pts.map((pt, idx) => `${idx ? "L" : "M"}${pt.x},${pt.y}`).join(" ");
            if (kind === "area") {
              const areaD = `${lineD} L${pts.at(-1).x},${yAt(min)} L${pts[0].x},${yAt(min)} Z`;
              svg.append(svgEl("path", { d: areaD, fill: color, "fill-opacity": 0.14 }));
            }
            svg.append(svgEl("path", { d: lineD, class: "ui-series", stroke: color, "stroke-dasharray": DASHES[s.idx % 8] || undefined }));
          }
          pts.forEach(pt => {
            const dot = svgEl("circle", { cx: pt.x, cy: pt.y, r: kind === "scatter" ? 5 : 3.5, fill: color, class: "ui-series-point" });
            dot.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, { seriesIndex: s.idx, pointIndex: pt.i, label: labels[pt.i], value: pt.v }));
            svg.append(dot);
          });
        });
        // Cross-series hover guide (pointer-events: none so it never blocks dot clicks)
        const guide = svgEl("line", { x1: left, y1: top, x2: left, y2: bottom, stroke: "var(--muted)", "stroke-dasharray": "3 3", "stroke-width": 1, visibility: "hidden", "pointer-events": "none" });
        svg.append(guide);
        hoverMove = ev => {
          const rect = svg.getBoundingClientRect?.();
          const ratio = rect?.width ? Math.max(0, Math.min(1, (ev.clientX - (rect.left || 0)) / rect.width)) : 0;
          const svgX = ratio * 640;
          const idx = slots === 1 ? 0 : Math.max(0, Math.min(slots - 1, Math.round(((svgX - left) / plotW) * (slots - 1))));
          const gx = xAt(idx);
          guide.setAttribute("x1", String(gx)); guide.setAttribute("x2", String(gx)); guide.setAttribute("visibility", "visible");
          const parts = visible.map(s => s.values[idx] === undefined ? null : `${s.label ? s.label + ": " : ""}${host.formatNumber(s.values[idx])}${unit}`).filter(Boolean);
          showTip(`${labels[idx] ?? `#${idx + 1}`} — ${parts.join(" · ")}`);
        };
        hoverLeave = () => { guide.setAttribute("visibility", "hidden"); hideTip(); };
      }
    }

    // Interactive toggleable legend
    legend.hidden = series.length < 2;
    if (series.length >= 2) {
      series.forEach((s, idx) => {
        const btn = el("button", "ui-chart-legend-btn");
        btn.type = "button";
        const swatch = el("span", "ui-chart-swatch");
        swatch.style.background = `var(--ui-series-${(idx % 8) + 1})`;
        btn.append(swatch, el("span", "", s.label));
        btn.addEventListener("click", () => {
          if (hiddenSeries.has(idx)) hiddenSeries.delete(idx);
          else if (hiddenSeries.size < series.length - 1) hiddenSeries.add(idx);
          btn.dataset.muted = hiddenSeries.has(idx) ? "true" : "false";
          draw();
        });
        legend.append(btn);
      });
    }
    dataBox.addEventListener("toggle", () => {
      if (!dataBox.open) return;
      const tbl = el("table", "ui-table"), thead = el("thead"), tbody = el("tbody"), hr = el("tr");
      hr.append(el("th", "", host.zh ? "类别" : "Category"));
      series.forEach(s => hr.append(el("th", "", s.label || (host.zh ? "数值" : "Value"))));
      thead.append(hr); tbl.append(thead, tbody);
      const slots = Math.max(labels.length, ...series.map(s => s.values.length));
      for (let i = 0; i < slots; i++) {
        const tr = el("tr"); tr.append(el("th", "", labels[i] ?? i + 1));
        series.forEach(s => tr.append(el("td", "", s.values[i] === undefined ? "" : host.formatNumber(s.values[i]))));
        tbody.append(tr);
      }
      dataBody.replaceChildren(tbl);
    });
    draw();
    return wrap;
  }

  // --- 2. Auto-Layout Layered SVG Diagram Engine ---
  function renderDiagram(props, host) {
    const nodes = (Array.isArray(props.nodes) ? props.nodes : []).slice(0, 32).filter(n => n && typeof n.id === "string");
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const edges = (Array.isArray(props.edges) ? props.edges : []).slice(0, 64).filter(e => e && nodeMap.has(e.from) && nodeMap.has(e.to));
    const dir = props.direction === "TB" ? "TB" : "LR";
    const svg = svgEl("svg", { class: "ui-node ui-diagram", role: "img", "aria-label": props.label || (host.zh ? "关系图" : "Diagram") });
    if (!nodes.length) return svg;

    // Auto-layer if x/y not supplied by caller
    const hasCoords = nodes.every(n => num(n.x) !== undefined && num(n.y) !== undefined);
    const sizes = new Map(nodes.map(n => {
      const label = String(n.label ?? n.id);
      const sub = n.subtitle ? String(n.subtitle) : "";
      const w = Math.min(200, Math.max(96, Math.max(label.length, sub.length) * 7.6 + 26));
      const h = sub ? 44 : 32;
      return [n.id, { w, h, label, sub }];
    }));
    const pos = new Map();
    let maxX = 480, maxY = 200;

    if (hasCoords) {
      const rawMaxX = Math.max(1, ...nodes.map(n => num(n.x) ?? 0));
      const rawMaxY = Math.max(1, ...nodes.map(n => num(n.y) ?? 0));
      const norm = rawMaxX <= 1 && rawMaxY <= 1;
      for (const n of nodes) {
        const x = (num(n.x) ?? 0) * (norm ? 480 : 1) + 70;
        const y = (num(n.y) ?? 0) * (norm ? 220 : 1) + 46;
        pos.set(n.id, { x, y });
        const sz = sizes.get(n.id);
        maxX = Math.max(maxX, x + sz.w / 2 + 30);
        maxY = Math.max(maxY, y + sz.h / 2 + 30);
      }
    } else {
      // Longest-path topological layering (handles DAGs and gracefully breaks cycles)
      const indeg = new Map(nodes.map(n => [n.id, 0]));
      const out = new Map(nodes.map(n => [n.id, []]));
      for (const e of edges) {
        if (e.from === e.to) continue;
        out.get(e.from).push(e.to);
        indeg.set(e.to, indeg.get(e.to) + 1);
      }
      const rank = new Map(nodes.map(n => [n.id, 0]));
      const seen = new Set();
      const queue = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
      while (seen.size < nodes.length) {
        if (!queue.length) {
          // Break cycle: prefer an unvisited node already reached by a visited predecessor
          // (lowest positive rank first, then smallest remaining in-degree), else first unvisited node.
          let pick = null;
          for (const n of nodes) {
            if (seen.has(n.id)) continue;
            if (!pick) { pick = n.id; continue; }
            const rCur = rank.get(n.id), rPick = rank.get(pick);
            const reachedCur = rCur > 0 ? 1 : 0, reachedPick = rPick > 0 ? 1 : 0;
            if (reachedCur !== reachedPick) { if (reachedCur > reachedPick) pick = n.id; continue; }
            if (reachedCur && rCur !== rPick) { if (rCur < rPick) pick = n.id; continue; }
            if (indeg.get(n.id) < indeg.get(pick)) pick = n.id;
          }
          if (pick === null) break;
          queue.push(pick);
        }
        const u = queue.shift();
        if (seen.has(u)) continue;
        seen.add(u);
        for (const v of out.get(u) || []) {
          if (seen.has(v)) continue;
          rank.set(v, Math.max(rank.get(v), rank.get(u) + 1));
          indeg.set(v, indeg.get(v) - 1);
          if (indeg.get(v) <= 0) queue.push(v);
        }
      }
      const layers = new Map();
      for (const n of nodes) {
        const r = rank.get(n.id) || 0;
        if (!layers.has(r)) layers.set(r, []);
        layers.get(r).push(n.id);
      }
      const layerKeys = [...layers.keys()].sort((a, b) => a - b);
      const topPad = props.label ? 44 : 26;
      const gapMain = dir === "LR" ? 64 : 52, gapCross = 26;
      let cursor = dir === "LR" ? 28 : topPad;
      for (const lk of layerKeys) {
        const ids = layers.get(lk);
        const layerThick = Math.max(...ids.map(id => dir === "LR" ? sizes.get(id).w : sizes.get(id).h));
        let cross = dir === "LR" ? topPad : 28;
        for (const id of ids) {
          const sz = sizes.get(id);
          const x = dir === "LR" ? cursor + layerThick / 2 : cross + sz.w / 2;
          const y = dir === "LR" ? cross + sz.h / 2 : cursor + layerThick / 2;
          pos.set(id, { x, y });
          cross += (dir === "LR" ? sz.h : sz.w) + gapCross;
          maxX = Math.max(maxX, x + sz.w / 2 + 28);
          maxY = Math.max(maxY, y + sz.h / 2 + 28);
        }
        cursor += layerThick + gapMain;
      }
    }

    svg.setAttribute("viewBox", `0 0 ${Math.ceil(maxX)} ${Math.ceil(maxY)}`);
    const markerId = `ccui-arrow-${++markerSeq}`;
    const defs = svgEl("defs");
    const marker = svgEl("marker", { id: markerId, viewBox: "0 0 10 10", refX: 8.5, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse" });
    marker.append(svgEl("path", { d: "M 0 1.5 L 9 5 L 0 8.5 z", fill: "var(--muted)" }));
    defs.append(marker); svg.append(defs);
    if (props.label) svg.append(svgEl("text", { x: 14, y: 18, class: "ui-caption" }, props.label));

    for (const e of edges) {
      const p1 = pos.get(e.from), p2 = pos.get(e.to), s1 = sizes.get(e.from), s2 = sizes.get(e.to);
      let x1 = p1.x, y1 = p1.y, x2 = p2.x, y2 = p2.y;
      if (dir === "LR" && Math.abs(p2.x - p1.x) >= Math.abs(p2.y - p1.y)) {
        const sign = p2.x >= p1.x ? 1 : -1;
        x1 = p1.x + sign * (s1.w / 2); x2 = p2.x - sign * (s2.w / 2 + 3);
      } else {
        const sign = p2.y >= p1.y ? 1 : -1;
        y1 = p1.y + sign * (s1.h / 2); y2 = p2.y - sign * (s2.h / 2 + 3);
      }
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const d = dir === "LR" ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}` : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
      svg.append(svgEl("path", { d, fill: "none", stroke: "var(--muted)", "stroke-width": 1.6, "stroke-dasharray": e.dashed ? "5 3" : undefined, "marker-end": `url(#${markerId})` }));
      if (e.label) svg.append(svgEl("text", { x: mx, y: my - 5, "text-anchor": "middle" }, String(e.label).slice(0, 24)));
    }
    for (const n of nodes) {
      const pt = pos.get(n.id), sz = sizes.get(n.id);
      const selected = props.selectedId === n.id;
      const g = svgEl("g", { class: `ui-diagram-node${toneCls(n.tone)}`, tabindex: props.onSelect ? 0 : undefined, role: props.onSelect ? "button" : undefined });
      g.append(svgEl("rect", {
        x: pt.x - sz.w / 2, y: pt.y - sz.h / 2, width: sz.w, height: sz.h, rx: 8,
        fill: selected ? "var(--surface-strong)" : "var(--surface)",
        stroke: selected ? "var(--accent)" : "var(--border)", "stroke-width": selected ? 2 : 1.2,
      }));
      g.append(svgEl("text", { x: pt.x, y: sz.sub ? pt.y - 3 : pt.y + 4, "text-anchor": "middle", class: "ui-diagram-label" }, sz.label));
      if (sz.sub) g.append(svgEl("text", { x: pt.x, y: pt.y + 13, "text-anchor": "middle" }, sz.sub));
      if (props.onSelect) {
        g.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, n.id, n));
        g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault?.(); dispatchEvent(host, ev, props.onSelect, n.id, n); } });
      }
      svg.append(g);
    }
    return svg;
  }

  // --- 3. Interactive DataTable (search + sort + pagination + formats) ---
  function renderTable(props, host) {
    const wrap = el("div", "ui-node ui-table-block");
    const columns = normalizeTableColumns(props.columns);
    const rawRows = (Array.isArray(props.rows) ? props.rows : []).slice(0, 256);
    const pageSize = Math.max(1, Math.min(64, num(props.pageSize) ?? 12));
    let query = "", sortKey = null, sortAsc = true, page = 0;
    let selectedRow = props.selectedRow;
    const rowEls = new Map();

    const bar = el("div", "ui-table-bar");
    if (props.label) bar.append(el("strong", "ui-table-title", props.label));
    if (props.searchable) {
      const search = el("input", "ui-table-search");
      search.type = "search";
      search.placeholder = host.zh ? "筛选行…" : "Filter rows…";
      search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); page = 0; draw(); });
      bar.append(search);
    }
    if (bar.children.length) wrap.append(bar);

    const scroller = el("div", "ui-table-wrap");
    const table = el("table", `ui-table${props.compact ? " ui-table-compact" : ""}`);
    const thead = el("thead"), tbody = el("tbody");
    table.append(thead, tbody); scroller.append(table); wrap.append(scroller);
    const pager = el("div", "ui-table-pager");
    wrap.append(pager);

    function draw() {
      let rows = rawRows.map((row, origIdx) => ({ row, origIdx }));
      if (query) {
        rows = rows.filter(({ row }) => columns.some((col, ci) => {
          const val = Array.isArray(row) ? row[ci] : row?.[col.key];
          return String(val ?? "").toLowerCase().includes(query);
        }));
      }
      if (sortKey !== null) {
        const ci = columns.findIndex(c => c.key === sortKey);
        rows.sort((a, b) => {
          const av = Array.isArray(a.row) ? a.row[ci] : a.row?.[sortKey];
          const bv = Array.isArray(b.row) ? b.row[ci] : b.row?.[sortKey];
          const an = num(av), bn = num(bv);
          const cmp = an !== undefined && bn !== undefined ? an - bn : String(av ?? "").localeCompare(String(bv ?? ""));
          return sortAsc ? cmp : -cmp;
        });
      }
      const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
      if (page >= totalPages) page = totalPages - 1;
      const slice = rows.slice(page * pageSize, (page + 1) * pageSize);

      thead.replaceChildren(); tbody.replaceChildren(); rowEls.clear();
      const hr = el("tr");
      columns.forEach(col => {
        const th = el("th");
        if (props.sortable) {
          const btn = el("button", "ui-sort-btn", `${col.label}${sortKey === col.key ? (sortAsc ? " ▲" : " ▼") : ""}`);
          btn.type = "button";
          btn.addEventListener("click", () => {
            if (sortKey === col.key) sortAsc = !sortAsc; else { sortKey = col.key; sortAsc = true; }
            draw();
          });
          th.append(btn);
        } else th.textContent = col.label;
        hr.append(th);
      });
      thead.append(hr);

      slice.forEach(({ row, origIdx }) => {
        const tr = el("tr");
        if (selectedRow === origIdx) tr.dataset.selected = "true";
        if (props.onSelect) { tr.style.cursor = "pointer"; tr.addEventListener("click", ev => dispatchEvent(host, ev, props.onSelect, row, origIdx)); }
        columns.forEach((col, ci) => {
          const raw = Array.isArray(row) ? row[ci] : row?.[col.key];
          const td = el("td");
          if (typeof raw === "number") td.className = "ui-num";
          if (col.format === "badge") td.append(el("span", "ui-badge", String(raw ?? "")));
          else if (col.format === "bar" && num(raw) !== undefined) {
            const p = el("progress"); p.max = 100; p.value = Math.max(0, Math.min(100, num(raw)));
            td.append(p);
          } else td.textContent = fmtVal(raw, col.format, host.formatNumber);
          tr.append(td);
        });
        rowEls.set(origIdx, tr);
        tbody.append(tr);
      });

      pager.replaceChildren();
      pager.hidden = totalPages <= 1;
      if (totalPages > 1) {
        const prev = el("button", "ui-button", "←"); prev.type = "button"; prev.disabled = page <= 0;
        prev.addEventListener("click", () => { page--; draw(); });
        const next = el("button", "ui-button", "→"); next.type = "button"; next.disabled = page >= totalPages - 1;
        next.addEventListener("click", () => { page++; draw(); });
        pager.append(prev, el("span", "ui-tone-muted", `${page + 1} / ${totalPages}`), next);
      }
    }
    wrap.updateSelection = nextSelected => {
      selectedRow = nextSelected;
      for (const [origIdx, tr] of rowEls) {
        if (selectedRow === origIdx) tr.dataset.selected = "true";
        else delete tr.dataset.selected;
      }
    };
    draw();
    return wrap;
  }

  // --- 4. Safe Zero-innerHTML Markdown Subset Renderer ---
  function renderInlineMd(target, text) {
    const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
    const textNode = s => typeof document.createTextNode === "function" ? document.createTextNode(s) : el("span", "", s);
    let last = 0, match;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > last) target.append(textNode(text.slice(last, match.index)));
      const tok = match[0];
      if (tok.startsWith("**")) target.append(el("strong", "", tok.slice(2, -2)));
      else if (tok.startsWith("`")) target.append(el("code", "ui-inline-code", tok.slice(1, -1)));
      else target.append(el("em", "", tok.slice(1, -1)));
      last = match.index + tok.length;
    }
    if (last < text.length) target.append(textNode(text.slice(last)));
  }

  function renderMarkdown(text) {
    const box = el("div", "ui-node ui-md");
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const fence = /^```(\w*)/.exec(line);
      if (fence) {
        const buf = []; i++;
        while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        const pre = el("pre", "ui-code-pre"); pre.append(el("code", "", buf.join("\n"))); box.append(pre);
        continue;
      }
      const h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) {
        const hd = el("h3", "ui-heading"); hd.dataset.level = String(h[1].length); renderInlineMd(hd, h[2]); box.append(hd); i++; continue;
      }
      if (/^>\s?/.test(line)) {
        const bq = el("blockquote", "ui-md-quote"); renderInlineMd(bq, line.replace(/^>\s?/, "")); box.append(bq); i++; continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = el("ul", "ui-md-list");
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = el("li"); renderInlineMd(li, lines[i].replace(/^\s*[-*]\s+/, "")); ul.append(li); i++;
        }
        box.append(ul); continue;
      }
      const p = el("p", "ui-text"); renderInlineMd(p, line); box.append(p); i++;
    }
    return box;
  }

  // --- 5. CodeBlock & LCS Line DiffViewer ---
  function computeLineDiff(before, after) {
    const a = before.split("\n").slice(0, 200), b = after.split("\n").slice(0, 200);
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const out = []; let i = 0, j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) { out.push({ t: " ", text: a[i++] }); j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: "-", text: a[i++] });
      else out.push({ t: "+", text: b[j++] });
    }
    while (i < m) out.push({ t: "-", text: a[i++] });
    while (j < n) out.push({ t: "+", text: b[j++] });
    return out;
  }

  function renderCode(props, host) {
    const wrap = el("div", "ui-node ui-code-card");
    const head = el("div", "ui-code-head");
    head.append(el("span", "ui-tone-muted", props.title || props.language || (props.kind === "diff" ? "Diff" : "Code")));
    if (props.kind !== "diff" && props.copyable !== false) {
      const btn = el("button", "ui-button ui-button-sm", host.zh ? "复制" : "Copy");
      btn.type = "button";
      btn.addEventListener("click", () => {
        navigator.clipboard?.writeText?.(String(props.code || "")).then(() => { btn.textContent = host.zh ? "已复制" : "Copied"; }).catch(() => {});
      });
      head.append(btn);
    }
    wrap.append(head);
    const pre = el("pre", "ui-code-pre");
    if (props.kind === "diff") {
      for (const row of computeLineDiff(String(props.before || ""), String(props.after || ""))) {
        pre.append(el("div", `ui-diff-line ui-diff-${row.t === "+" ? "add" : row.t === "-" ? "del" : "ctx"}`, `${row.t} ${row.text}`));
      }
    } else {
      pre.append(el("code", "", String(props.code || "")));
    }
    wrap.append(pre);
    return wrap;
  }

  // --- 6. In-Place Keyed Reconciler across the 14 Atomic Primitives ---
  const setText = (node, val) => { const s = val === undefined || val === null ? "" : String(val); if (node.textContent !== s) node.textContent = s; };
  const setAttr = (node, key, val) => {
    if (val === undefined || val === null || (val === false && !key.startsWith("aria-"))) {
      if (node.hasAttribute?.(key)) node.removeAttribute(key);
    } else if (node.getAttribute?.(key) !== String(val)) {
      node.setAttribute(key, String(val));
    }
  };
  const setProp = (node, key, val) => { if (node[key] !== val) node[key] = val; };

  function reconcileChildren(container, wanted) {
    const keep = new Set(wanted);
    for (const child of Array.from(container.children || [])) {
      if (!keep.has(child)) child.remove?.();
    }
    for (let i = 0; i < wanted.length; i++) {
      const next = wanted[i];
      const cur = container.children?.[i] || null;
      if (cur !== next) container.insertBefore(next, cur);
    }
  }

  function vnodeKind(vnode) {
    if (typeof vnode === "string" || typeof vnode === "number") return "raw";
    const p = vnode.props || {};
    switch (vnode.$p) {
      case "box": return `box:${p.variant || "stack"}`;
      case "text": return `text:${p.variant || "body"}`;
      case "divider": return p.label ? "divider:labeled" : "divider:hr";
      case "field": return `field:${p.kind || "text"}`;
      case "disclosure": return p.kind === "tooltip" ? "disclosure:tooltip" : "disclosure:details";
      case "switcher": return `switcher:${p.kind || "tabs"}`;
      case "metric": return `metric:${p.kind || "metric"}`;
      default: return vnode.$p;
    }
  }

  const encId = s => String(s).replace(/[%#/:]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

  function allocateNodeId(vnode, parentPath, idx, kindKey, siblingCounts) {
    const isRaw = typeof vnode === "string" || typeof vnode === "number";
    let base;
    if (!isRaw && vnode.key !== undefined) base = `${parentPath}/k:${encId(vnode.key)}`;
    else if (!isRaw && vnode.hint !== undefined) base = `${parentPath}/h:${encId(kindKey)}:${encId(vnode.hint)}`;
    else base = `${parentPath}/i:${idx}:${encId(kindKey)}`;
    const count = siblingCounts.get(base) || 0;
    siblingCounts.set(base, count + 1);
    return `${base}#${count}`;
  }

  function mountVNode(vnode, parentPath, idx, host, entries, seen, siblingCounts, mountBudget, depth = 0) {
    if (vnode === null || vnode === undefined || typeof vnode === "boolean") return null;
    if (depth > MAX_MOUNT_DEPTH) throw Error("CCUI mount depth limit exceeded.");
    if (mountBudget && ++mountBudget.count > MAX_MOUNT_NODES) throw Error("CCUI mount node limit exceeded.");
    const isRaw = typeof vnode === "string" || typeof vnode === "number";
    if (!isRaw && !vnode.$p) return null;
    const kindKey = vnodeKind(vnode);
    const nodeId = allocateNodeId(vnode, parentPath, idx, kindKey, siblingCounts);
    seen.add(nodeId);

    if (isRaw) {
      let entry = entries.get(nodeId);
      if (!entry || entry.kindKey !== kindKey) {
        entry = { kindKey, el: el("span", "", String(vnode)), parts: {}, handlers: {}, sig: null };
        entries.set(nodeId, entry);
      }
      setText(entry.el, String(vnode));
      return entry.el;
    }

    const p = vnode.props || {}, kids = vnode.children || [];
    const mountKids = (target, prefixEls = []) => {
      const wanted = [...prefixEls];
      const childCounts = new Map();
      for (let i = 0; i < kids.length; i++) {
        const childEl = mountVNode(kids[i], nodeId, i, host, entries, seen, childCounts, mountBudget, depth + 1);
        if (childEl) wanted.push(childEl);
      }
      reconcileChildren(target, wanted);
    };

    let entry = entries.get(nodeId);
    const fresh = !entry || entry.kindKey !== kindKey;

    switch (vnode.$p) {
      case "box": {
        const variant = p.variant || "stack";
        if (fresh) {
          entry = { kindKey, el: el("div", `ui-node ui-${variant}`), parts: {}, handlers: {}, sig: null };
          entries.set(nodeId, entry);
        }
        const box = entry.el;
        setProp(box, "className", `ui-node ui-${variant}${toneCls(p.tone)}`);
        box.style.gap = p.gap !== undefined ? `${Math.max(0, Math.min(32, num(p.gap) ?? 8))}px` : "";
        if (variant === "grid") box.style.setProperty("--ui-columns", String(Math.max(1, Math.min(4, num(p.columns) ?? 2))));
        if (variant === "split") box.style.gridTemplateColumns = /^[0-9.]+fr\s+[0-9.]+fr$/.test(String(p.ratio || "")) ? p.ratio : "1fr 1fr";
        if (variant === "scroll") box.style.maxHeight = `${Math.max(80, Math.min(600, num(p.maxHeight) ?? 260))}px`;
        if (variant === "spacer") { box.style.height = `${Math.max(2, Math.min(64, num(p.size) ?? 8))}px`; return box; }
        box.style.alignItems = ALIGNS.has(p.align) ? p.align : "";
        box.style.justifyContent = p.justify === "between" ? "space-between"
          : p.justify === "end" ? "flex-end"
          : p.justify === "center" ? "center"
          : p.justify === "around" ? "space-around"
          : p.justify === "start" ? "flex-start"
          : "";
        box.style.flexWrap = variant === "row" && p.wrap === false ? "nowrap" : "";
        const prefix = [];
        if (p.title) {
          entry.parts.title ||= el("div", "ui-card-title");
          setText(entry.parts.title, p.title);
          prefix.push(entry.parts.title);
        }
        if (p.subtitle) {
          entry.parts.subtitle ||= el("div", "ui-card-sub");
          setText(entry.parts.subtitle, p.subtitle);
          prefix.push(entry.parts.subtitle);
        }
        mountKids(box, prefix);
        return box;
      }
      case "text": {
        const v = p.variant || "body";
        if (v === "heading") {
          if (fresh) { entry = { kindKey, el: el("h3", "ui-node ui-heading"), parts: {}, handlers: {}, sig: null }; entries.set(nodeId, entry); }
          setProp(entry.el, "className", `ui-node ui-heading${toneCls(p.tone)}`);
          entry.el.dataset.level = String(Math.max(1, Math.min(3, num(p.level) ?? 2)));
          setText(entry.el, p.text);
          return entry.el;
        }
        if (v === "badge" || v === "tag") {
          if (fresh) {
            const span = el("span", "ui-node ui-badge");
            entry = { kindKey, el: span, parts: {}, handlers: {}, sig: null };
            entries.set(nodeId, entry);
          }
          setProp(entry.el, "className", `ui-node ui-badge${toneCls(p.tone)}`);
          entry.handlers.onRemove = p.onRemove;
          if (v === "tag" && typeof p.onRemove === "function") {
            if (!entry.parts.label) {
              entry.el.textContent = "";
              entry.parts.label = el("span", "");
              entry.parts.rm = el("button", "ui-tag-x", "×");
              entry.parts.rm.type = "button";
              entry.parts.rm.addEventListener("click", ev => dispatchEvent(host, ev, entry.handlers.onRemove));
              entry.el.append(entry.parts.label, entry.parts.rm);
            }
            setText(entry.parts.label, p.text);
          } else {
            if (entry.parts.label) { entry.el.replaceChildren(); entry.parts.label = null; entry.parts.rm = null; }
            setText(entry.el, p.text);
          }
          return entry.el;
        }
        if (v === "kbd" || v === "code") {
          if (fresh) {
            entry = { kindKey, el: el(v === "kbd" ? "kbd" : "code", v === "kbd" ? "ui-node ui-kbd" : "ui-node ui-inline-code"), parts: {}, handlers: {}, sig: null };
            entries.set(nodeId, entry);
          }
          setText(entry.el, p.text);
          return entry.el;
        }
        if (fresh) { entry = { kindKey, el: el("p", "ui-node ui-text"), parts: {}, handlers: {}, sig: null }; entries.set(nodeId, entry); }
        setProp(entry.el, "className", `ui-node ui-text${v === "muted" ? " ui-tone-muted" : toneCls(p.tone)}${p.bold ? " ui-bold" : ""}${p.mono ? " ui-mono" : ""}`);
        setText(entry.el, p.text);
        return entry.el;
      }
      case "divider": {
        if (!p.label) {
          if (fresh) { entry = { kindKey, el: el("hr", "ui-node ui-divider"), parts: {}, handlers: {}, sig: null }; entries.set(nodeId, entry); }
          return entry.el;
        }
        if (fresh) {
          const row = el("div", "ui-node ui-divider-label"), lbl = el("span", "");
          row.append(lbl);
          entry = { kindKey, el: row, parts: { lbl }, handlers: {}, sig: null };
          entries.set(nodeId, entry);
        }
        setText(entry.parts.lbl, p.label);
        return entry.el;
      }
      case "field": {
        const kind = p.kind || "text";
        if (kind === "checkbox" || kind === "switch") {
          if (fresh) {
            const wrap = el("label", "ui-node ui-choice");
            const input = el("input"); input.type = "checkbox";
            if (kind === "switch") input.setAttribute("role", "switch");
            const lbl = el("span", "");
            wrap.append(input, lbl);
            entry = { kindKey, el: wrap, parts: { input, lbl }, handlers: {}, sig: null };
            input.addEventListener("change", ev => { if (input.disabled) return; dispatchEvent(host, ev, entry.handlers.onChange, input.checked); });
            entries.set(nodeId, entry);
          }
          entry.handlers.onChange = p.onChange;
          setProp(entry.parts.input, "checked", Boolean(p.value));
          setProp(entry.parts.input, "disabled", Boolean(p.disabled));
          if (kind === "switch") setAttr(entry.parts.input, "aria-checked", String(Boolean(p.value)));
          setText(entry.parts.lbl, p.label ?? "");
          return entry.el;
        }
        if (kind === "radio") {
          if (fresh) {
            const fs = el("fieldset", "ui-node ui-control");
            const legend = el("legend", "");
            const list = el("div", "ui-options");
            const name = "ccui-r-" + Math.random().toString(36).slice(2, 8);
            fs.append(list);
            entry = { kindKey, el: fs, parts: { legend, list, name, items: new Map() }, handlers: {}, sig: null };
            entries.set(nodeId, entry);
          }
          entry.handlers.onChange = p.onChange;
          setProp(entry.el, "disabled", Boolean(p.disabled));
          const prefix = [];
          if (p.label) { setText(entry.parts.legend, p.label); prefix.push(entry.parts.legend); }
          reconcileChildren(entry.el, [...prefix, entry.parts.list]);
          const wanted = [], activeKeys = new Set(), seenOptCounts = new Map();
          for (const opt of p.options || []) {
            const baseOk = optKey(opt.value);
            const dupIdx = seenOptCounts.get(baseOk) || 0;
            seenOptCounts.set(baseOk, dupIdx + 1);
            const ok = dupIdx === 0 ? baseOk : `${baseOk}#${dupIdx}`;
            activeKeys.add(ok);
            let item = entry.parts.items.get(ok);
            if (!item) {
              const lbl = el("label", "ui-choice"), inp = el("input"), txt = el("span", "");
              inp.type = "radio"; inp.name = entry.parts.name;
              lbl.append(inp, txt);
              item = { lbl, inp, txt, value: opt.value };
              inp.addEventListener("change", ev => { if (inp.disabled || !inp.checked) return; dispatchEvent(host, ev, entry.handlers.onChange, item.value); });
              entry.parts.items.set(ok, item);
            }
            item.value = opt.value;
            setProp(item.inp, "checked", opt.value === p.value);
            setProp(item.inp, "disabled", Boolean(p.disabled || opt.disabled));
            setText(item.txt, opt.label);
            wanted.push(item.lbl);
          }
          for (const k of [...entry.parts.items.keys()]) if (!activeKeys.has(k)) entry.parts.items.delete(k);
          reconcileChildren(entry.parts.list, wanted);
          return entry.el;
        }
        if (kind === "slider") {
          if (fresh) {
            const wrap = el("div", "ui-node ui-control");
            const head = el("div", "ui-control-head");
            const lbl = el("label", ""), out = el("output", "");
            head.append(lbl, out);
            const input = el("input"); input.type = "range";
            wrap.append(head, input);
            entry = { kindKey, el: wrap, parts: { lbl, out, input }, handlers: {}, sig: null };
            input.addEventListener("input", ev => { if (input.disabled) return; dispatchEvent(host, ev, entry.handlers.onChange, Number(input.value)); });
            entries.set(nodeId, entry);
          }
          entry.handlers.onChange = p.onChange;
          setText(entry.parts.lbl, p.label ?? "");
          const minVal = num(p.min) ?? 0;
          const maxVal = num(p.max) ?? 100;
          const stepVal = num(p.step) ?? 1;
          const grid = computeSliderGrid(minVal, maxVal, stepVal);
          const effectiveMax = grid ? grid.effectiveMax : maxVal;
          const curNum = num(p.value) ?? minVal;
          setText(entry.parts.out, `${formatSliderValue(curNum, grid ? grid.decimals : null, host)}${p.unit ? " " + p.unit : ""}`);
          setProp(entry.parts.input, "min", String(minVal));
          setProp(entry.parts.input, "max", String(effectiveMax));
          setProp(entry.parts.input, "step", String(stepVal));
          const nextStr = String(p.value ?? minVal);
          if (entry.parts.input.value === "" || Number(entry.parts.input.value) !== Number(nextStr)) {
            entry.parts.input.value = nextStr;
          }
          setProp(entry.parts.input, "disabled", Boolean(p.disabled));
          return entry.el;
        }
        if (kind === "select") {
          if (fresh) {
            const wrap = el("div", "ui-node ui-control");
            const lbl = el("label", ""), input = el("select");
            wrap.append(input);
            entry = { kindKey, el: wrap, parts: { lbl, input }, handlers: {}, sig: null };
            input.addEventListener("change", ev => {
              if (input.disabled) return;
              const optsList = entry.handlers.options || [];
              const idx = typeof input.selectedIndex === "number" && input.selectedIndex >= 0 && input.selectedIndex < optsList.length
                ? input.selectedIndex : -1;
              const matched = idx >= 0 && String(optsList[idx]?.value ?? "") === input.value
                ? optsList[idx]
                : optsList.find(o => String(o.value ?? "") === input.value);
              dispatchEvent(host, ev, entry.handlers.onChange, matched ? matched.value : input.value);
            });
            entries.set(nodeId, entry);
          }
          const opts = Array.isArray(p.options) ? p.options : [];
          entry.handlers.onChange = p.onChange;
          entry.handlers.options = opts;
          const children = [];
          if (p.label) { setText(entry.parts.lbl, p.label); children.push(entry.parts.lbl); }
          children.push(entry.parts.input);
          reconcileChildren(entry.el, children);
          const optSig = safeSig(opts.map(opt => [opt?.label, opt?.value, typeof opt?.value, Boolean(opt?.disabled)]));
          if (entry.sig !== optSig) {
            entry.sig = optSig;
            entry.parts.input.replaceChildren();
            for (const opt of opts) {
              const o = el("option", "", opt?.label);
              o.value = String(opt?.value ?? "");
              if (opt?.disabled) o.disabled = true;
              entry.parts.input.append(o);
            }
          }
          const nextSel = String(p.value ?? "");
          const exactIdx = opts.findIndex(opt => opt?.value === p.value);
          const optEls = entry.parts.input.children || [];
          for (let i = 0; i < optEls.length; i++) {
            optEls[i].selected = exactIdx >= 0 ? i === exactIdx : optEls[i].value === nextSel;
          }
          setProp(entry.parts.input, "value", nextSel);
          if (exactIdx >= 0 && "selectedIndex" in entry.parts.input) setProp(entry.parts.input, "selectedIndex", exactIdx);
          setProp(entry.parts.input, "disabled", Boolean(p.disabled));
          return entry.el;
        }
        // text | number | date | time | color | textarea
        if (fresh) {
          const wrap = el("div", "ui-node ui-control");
          const lbl = el("label", "");
          const input = el(kind === "textarea" ? "textarea" : "input");
          if (kind !== "textarea") input.type = ["text", "number", "date", "time", "color"].includes(kind) ? kind : "text";
          wrap.append(input);
          entry = {
            kindKey, el: wrap, parts: { lbl, input }, handlers: {}, sig: null,
            inInput: false, inBlurFlush: false, pendingInput: false, pendingInputEvent: null,
            lastAcceptedNum: null,
            composing: false, deferredSync: false, preCompValue: "",
            lastCompCommitValue: null, hasLastProp: false, lastPropVal: "", latestPropVal: "",
          };
          const commitValue = ev => {
            if (input.disabled) return;
            entry.lastAcceptedNum = null;
            let next = input.value;
            if (kind === "number") {
              const badInput = Boolean(input.validity?.badInput);
              if (badInput || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(next)) return;
              next = Number(next);
              if (!Number.isFinite(next)) return;
            }
            entry.inInput = true;
            entry.pendingInput = false;
            entry.pendingInputEvent = null;
            try {
              const res = dispatchEvent(host, ev, entry.handlers.onChange, next);
              if (kind === "number" && res === true) entry.lastAcceptedNum = Object.is(next, -0) ? 0 : next;
              if (host?.hasPendingRender?.()) {
                entry.pendingInput = true;
                entry.pendingInputEvent = host.getEventSeq?.() ?? null;
              }
            } finally {
              entry.inInput = false;
            }
          };
          input.addEventListener("compositionstart", () => {
            entry.composing = true;
            entry.pendingInput = false;
            entry.pendingInputEvent = null;
            entry.lastAcceptedNum = null;
            entry.preCompValue = input.value;
            entry.lastCompCommitValue = null;
          });
          input.addEventListener("compositionend", ev => {
            if (!entry.composing) return;
            entry.composing = false;
            entry.deferredSync = false;
            entry.pendingInput = false;
            entry.pendingInputEvent = null;
            if (input.disabled) {
              entry.lastCompCommitValue = null;
              entry.lastAcceptedNum = null;
              if (input.value !== entry.latestPropVal) input.value = entry.latestPropVal;
              entry.lastPropVal = entry.latestPropVal;
              entry.hasLastProp = true;
              return;
            }
            const cancelled = input.value === entry.preCompValue
              && !(typeof ev?.data === "string" && ev.data.length > 0);
            if (cancelled) {
              entry.lastCompCommitValue = null;
              entry.lastAcceptedNum = null;
              if (input.value !== entry.latestPropVal) input.value = entry.latestPropVal;
              entry.lastPropVal = entry.latestPropVal;
              entry.hasLastProp = true;
              return;
            }
            entry.lastPropVal = entry.latestPropVal;
            entry.hasLastProp = true;
            entry.lastCompCommitValue = input.value;
            commitValue(ev);
          });
          input.addEventListener("blur", ev => {
            const wasComposing = entry.composing;
            const wasDisabled = input.disabled;
            const raw = input.value;
            const badInput = Boolean(input.validity?.badInput);
            const preFlushPropVal = entry.latestPropVal;
            const preFlushHasLastProp = entry.hasLastProp;
            const prevAcceptedNum = entry.lastAcceptedNum;
            const hadOwnPendingInput = entry.pendingInput
              && (entry.pendingInputEvent === null || entry.pendingInputEvent === (host?.getEventSeq?.() ?? null));
            entry.composing = false;
            entry.deferredSync = false;
            entry.pendingInput = false;
            entry.pendingInputEvent = null;
            entry.lastAcceptedNum = null;
            entry.lastCompCommitValue = null;
            const hadPendingRender = Boolean(host?.hasPendingRender?.());
            if (hadPendingRender) {
              entry.inBlurFlush = true;
              try { host?.flushRender?.(); }
              finally { entry.inBlurFlush = false; }
            }
            if (entries.get(nodeId) !== entry) return;
            const propChangedExternally = hadPendingRender
              && !hadOwnPendingInput
              && (!preFlushHasLastProp || entry.latestPropVal !== preFlushPropVal);
            if (kind === "number" && !wasComposing && !wasDisabled && !input.disabled && !propChangedExternally
                && typeof entry.handlers.onBlur === "function") {
              let parsedRes = { ok: false };
              if (!badInput) {
                if (root.__ccuiCore?.parseCcuiNumericValue) {
                  parsedRes = root.__ccuiCore.parseCcuiNumericValue(raw);
                } else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
                  const n = Number(raw);
                  if (Number.isFinite(n)) parsedRes = { ok: true, empty: false, value: Object.is(n, -0) ? 0 : n };
                }
              }
              if (parsedRes.ok && !parsedRes.empty
                  && !Object.is(parsedRes.value, prevAcceptedNum)
                  && (entry.latestPropVal === "" || parsedRes.value !== Number(entry.latestPropVal))) {
                dispatchEvent(host, ev, entry.handlers.onBlur, parsedRes.value);
                host?.flushRender?.();
                if (entries.get(nodeId) !== entry) return;
              }
            }
            if (input.value !== entry.latestPropVal) input.value = entry.latestPropVal;
            entry.lastPropVal = entry.latestPropVal;
            entry.hasLastProp = true;
          });
          input.addEventListener("input", ev => {
            if (input.disabled) return;
            if (entry.composing || ev?.isComposing) return;
            if (entry.lastCompCommitValue !== null) {
              const skip = input.value === entry.lastCompCommitValue;
              entry.lastCompCommitValue = null;
              if (skip) return;
            }
            commitValue(ev);
          });
          entries.set(nodeId, entry);
        }
        entry.handlers.onChange = p.onChange;
        entry.handlers.onBlur = p.onBlur;
        const fieldChildren = [];
        if (p.label) { setText(entry.parts.lbl, p.label); fieldChildren.push(entry.parts.lbl); }
        fieldChildren.push(entry.parts.input);
        reconcileChildren(entry.el, fieldChildren);
        if (p.placeholder !== undefined && p.placeholder !== null) {
          setProp(entry.parts.input, "placeholder", String(p.placeholder));
          setAttr(entry.parts.input, "placeholder", String(p.placeholder));
        } else {
          setProp(entry.parts.input, "placeholder", "");
          setAttr(entry.parts.input, "placeholder", undefined);
        }
        for (const attr of ["min", "max", "step"]) {
          const val = p[attr];
          if (val !== undefined && val !== null && val !== "") {
            setProp(entry.parts.input, attr, String(val));
            setAttr(entry.parts.input, attr, String(val));
          } else {
            setProp(entry.parts.input, attr, "");
            setAttr(entry.parts.input, attr, undefined);
          }
        }
        const nextVal = p.value === undefined || p.value === null ? "" : String(p.value);
        entry.latestPropVal = nextVal;
        const propChanged = entry.hasLastProp && entry.lastPropVal !== nextVal;
        const fromOwnInput = entry.inInput || (entry.pendingInput
          && document.activeElement === entry.parts.input
          && (entry.pendingInputEvent === null || entry.pendingInputEvent === (host?.getEventSeq?.() ?? null)));
        entry.pendingInput = false;
        entry.pendingInputEvent = null;
        if (fromOwnInput || entry.inBlurFlush) {
          entry.deferredSync = false;
          entry.lastPropVal = nextVal;
          entry.hasLastProp = true;
        } else if (entry.composing) {
          if (propChanged) entry.deferredSync = true;
        } else {
          entry.deferredSync = false;
          if (propChanged) {
            entry.lastAcceptedNum = null;
            if (nextVal !== entry.lastCompCommitValue) entry.lastCompCommitValue = null;
          }
          if (entry.parts.input.value !== nextVal && (document.activeElement !== entry.parts.input || propChanged)) {
            entry.parts.input.value = nextVal;
          }
          entry.lastPropVal = nextVal;
          entry.hasLastProp = true;
        }
        setProp(entry.parts.input, "disabled", Boolean(p.disabled));
        return entry.el;
      }
      case "button": {
        if (fresh) {
          const btn = el("button", "ui-node ui-button"); btn.type = "button";
          entry = { kindKey, el: btn, parts: {}, handlers: {}, sig: null };
          btn.addEventListener("click", ev => {
            if (btn.disabled) return;
            if (ev && ev.isTrusted === false) return;
            if (entry.handlers.copyText !== undefined) {
              navigator.clipboard?.writeText?.(String(entry.handlers.copyText)).then(() => { btn.textContent = host.zh ? "已复制" : "Copied"; }).catch(() => {});
            } else {
              dispatchEvent(host, ev, entry.handlers.onClick);
            }
          });
          entries.set(nodeId, entry);
        }
        entry.handlers.onClick = p.onClick;
        entry.handlers.copyText = p.copyText;
        setText(entry.el, p.label ?? "");
        entry.el.dataset.variant = ["primary", "secondary", "ghost", "danger"].includes(p.variant) ? p.variant : "secondary";
        setAttr(entry.el, "aria-label", p.ariaLabel ? String(p.ariaLabel) : undefined);
        setAttr(entry.el, "aria-pressed", p.pressed !== undefined ? String(Boolean(p.pressed)) : undefined);
        setProp(entry.el, "disabled", Boolean(p.disabled));
        return entry.el;
      }
      case "disclosure": {
        if (p.kind === "tooltip") {
          if (fresh) {
            const span = el("span", "ui-node ui-tooltip-wrap"), badge = el("span", "ui-badge");
            span.append(badge);
            entry = { kindKey, el: span, parts: { badge }, handlers: {}, sig: null };
            entries.set(nodeId, entry);
          }
          entry.el.title = String(p.text || p.title || "");
          setText(entry.parts.badge, p.triggerLabel || "?");
          return entry.el;
        }
        if (fresh) {
          const details = el("details", "ui-node ui-accordion");
          const summary = el("summary", ""), body = el("div", "ui-accordion-body");
          details.append(summary, body);
          entry = { kindKey, el: details, parts: { summary, body }, handlers: {}, sig: null, syncedOpen: Boolean(details.open) };
          details.addEventListener("toggle", ev => {
            if (ev && ev.isTrusted === false) return;
            if (details.open === entry.syncedOpen) return;
            entry.syncedOpen = details.open;
            dispatchEvent(host, ev, entry.handlers.onToggle, details.open);
          });
          entries.set(nodeId, entry);
        }
        entry.handlers.onToggle = p.onToggle;
        setProp(entry.el, "className", `ui-node ui-accordion${p.kind === "modal" || p.kind === "drawer" ? " ui-sheet" : ""}`);
        const nextOpen = Boolean(p.open);
        entry.syncedOpen = nextOpen;
        if (nextOpen !== Boolean(entry.el.open)) entry.el.open = nextOpen;
        setText(entry.parts.summary, p.title || p.triggerLabel || "Details");
        mountKids(entry.parts.body);
        return entry.el;
      }
      case "switcher": {
        if (fresh) {
          const wrap = el("div", "ui-node ui-control"), lbl = el("span", "ui-tone-muted");
          const bar = el("div", p.kind === "segmented" ? "ui-segmented" : "ui-tabs");
          bar.setAttribute("role", p.kind === "tabs" ? "tablist" : "group");
          const body = el("div", "ui-stack");
          wrap.append(bar);
          entry = { kindKey, el: wrap, parts: { lbl, bar, body, buttons: new Map() }, handlers: {}, sig: null };
          entries.set(nodeId, entry);
        }
        entry.handlers.onChange = p.onChange;
        entry.handlers.disabled = Boolean(p.disabled);
        const wantedWrap = [];
        if (p.label) { setText(entry.parts.lbl, p.label); wantedWrap.push(entry.parts.lbl); }
        wantedWrap.push(entry.parts.bar);
        if (kids.length) wantedWrap.push(entry.parts.body);
        reconcileChildren(entry.el, wantedWrap);
        const wantedBtns = [], activeKeys = new Set(), seenBtnCounts = new Map();
        (p.items || []).forEach((it, i) => {
          const val = p.kind === "stepper" ? i : it.value;
          const baseBk = optKey(val);
          const dupIdx = seenBtnCounts.get(baseBk) || 0;
          seenBtnCounts.set(baseBk, dupIdx + 1);
          const bk = dupIdx === 0 ? baseBk : `${baseBk}#${dupIdx}`;
          activeKeys.add(bk);
          let b = entry.parts.buttons.get(bk);
          if (!b) {
            const btn = el("button", "ui-button"); btn.type = "button";
            if (p.kind === "tabs") btn.setAttribute("role", "tab");
            b = { btn, val, disabled: false };
            btn.addEventListener("click", ev => {
              if (entry.handlers.disabled || b.disabled || btn.disabled) return;
              dispatchEvent(host, ev, entry.handlers.onChange, b.val);
            });
            entry.parts.buttons.set(bk, b);
          }
          b.val = val;
          b.disabled = Boolean(it.disabled);
          const isDisabled = Boolean(p.disabled || it.disabled);
          setText(b.btn, p.kind === "stepper" ? `${i + 1}. ${it.label}` : it.label);
          if (p.kind === "tabs") {
            setAttr(b.btn, "role", "tab");
            setAttr(b.btn, "aria-selected", String(val === p.value));
            setAttr(b.btn, "aria-disabled", isDisabled ? "true" : undefined);
          } else {
            setAttr(b.btn, "aria-pressed", String(val === p.value));
          }
          setProp(b.btn, "disabled", isDisabled);
          wantedBtns.push(b.btn);
        });
        for (const k of [...entry.parts.buttons.keys()]) if (!activeKeys.has(k)) entry.parts.buttons.delete(k);
        reconcileChildren(entry.parts.bar, wantedBtns);
        if (kids.length) mountKids(entry.parts.body);
        return entry.el;
      }
      case "metric": {
        if (p.kind === "progress") {
          if (fresh) {
            const box = el("div", "ui-node ui-progress"), head = el("div", "ui-control-head");
            const lbl = el("span", "ui-tone-muted"), pct = el("span", ""), prog = el("progress");
            head.append(lbl, pct); box.append(head, prog);
            entry = { kindKey, el: box, parts: { lbl, pct, prog }, handlers: {}, sig: null };
            entries.set(nodeId, entry);
          }
          const v = num(p.value) ?? 0, m = Math.max(1, num(p.max) ?? 100);
          setText(entry.parts.lbl, p.label ?? "");
          setText(entry.parts.pct, `${host.formatNumber((v / m) * 100)}%`);
          setProp(entry.parts.prog, "max", m);
          setProp(entry.parts.prog, "value", Math.max(0, Math.min(m, v)));
          return entry.el;
        }
        if (p.kind === "ring" || p.kind === "sparkline") {
          const sig = p.kind === "ring"
            ? safeSig(["ring", p.label, num(p.value) ?? 0, Math.max(1, num(p.max) ?? 100)])
            : safeSig(["sparkline", p.label, (Array.isArray(p.values) ? p.values : []).map(num).filter(v => v !== undefined)]);
          if (fresh || entry.sig !== sig) {
            const rendered = renderSvgMetric(p);
            if (fresh) {
              entry = { kindKey, el: rendered, parts: {}, handlers: {}, sig };
              entries.set(nodeId, entry);
            } else {
              entry.sig = sig;
              entry.el.replaceChildren(...Array.from(rendered.children || []));
            }
          }
          return entry.el;
        }
        if (fresh) {
          const box = el("div", "ui-node ui-metric");
          const lbl = el("span", "ui-metric-label"), val = el("strong", "ui-metric-value");
          const delta = el("span", "ui-metric-delta");
          box.append(val);
          entry = { kindKey, el: box, parts: { lbl, val, delta, spark: null }, handlers: {}, sig: null };
          entries.set(nodeId, entry);
        }
        setProp(entry.el, "className", `ui-node ui-metric${toneCls(p.tone)}`);
        const wanted = [];
        if (p.label) { setText(entry.parts.lbl, p.label); wanted.push(entry.parts.lbl); }
        const valText = (typeof p.value === "number" ? host.formatNumber(p.value) : String(p.value ?? "")) + (p.unit ? ` ${p.unit}` : "");
        setText(entry.parts.val, valText);
        wanted.push(entry.parts.val);
        if (p.delta !== undefined && p.delta !== null) {
          setProp(entry.parts.delta, "className", `ui-metric-delta${toneCls(p.tone)}`);
          setText(entry.parts.delta, String(p.delta));
          wanted.push(entry.parts.delta);
        }
        if (Array.isArray(p.values) && p.values.length >= 2) {
          const sparkVals = p.values.map(num).filter(v => v !== undefined);
          const sparkSig = safeSig(sparkVals);
          if (!entry.parts.spark || entry.sig !== sparkSig) {
            entry.sig = sparkSig;
            entry.parts.spark = renderSvgMetric({ kind: "sparkline", values: sparkVals });
          }
          wanted.push(entry.parts.spark);
        }
        reconcileChildren(entry.el, wanted);
        return entry.el;
      }
      case "chart":
      case "table":
      case "diagram":
      case "markdown":
      case "code": {
        const hasSelect = typeof p.onSelect === "function";
        const sig = vnode.$p === "chart" ? safeSig(projectChartSig(p, hasSelect))
          : vnode.$p === "table" ? safeSig(projectTableSig(p, hasSelect))
          : vnode.$p === "diagram" ? safeSig(projectDiagramSig(p, hasSelect))
          : vnode.$p === "markdown" ? String(p.text ?? "")
          : safeSig(projectCodeSig(p));
        if (fresh) {
          const handlers = { onSelect: p.onSelect, rows: p.rows, nodes: p.nodes };
          const wrappedProps = { ...p, ...(hasSelect ? { onSelect: makeWidgetSelect(vnode.$p, handlers) } : { onSelect: undefined }) };
          const rendered = renderWidget(vnode.$p, wrappedProps, host);
          entry = { kindKey, el: rendered, parts: {}, handlers, sig };
          entries.set(nodeId, entry);
          return entry.el;
        }
        entry.handlers.onSelect = p.onSelect;
        entry.handlers.rows = p.rows;
        entry.handlers.nodes = p.nodes;
        if (entry.sig !== sig) {
          entry.sig = sig;
          const wrappedProps = { ...p, ...(hasSelect ? { onSelect: makeWidgetSelect(vnode.$p, entry.handlers) } : { onSelect: undefined }) };
          const rendered = renderWidget(vnode.$p, wrappedProps, host);
          if (vnode.$p === "diagram") {
            setAttr(entry.el, "viewBox", rendered.getAttribute?.("viewBox"));
            setAttr(entry.el, "aria-label", rendered.getAttribute?.("aria-label"));
          }
          if (vnode.$p === "table") entry.el.updateSelection = rendered.updateSelection;
          entry.el.replaceChildren(...Array.from(rendered.children || []));
        } else if (vnode.$p === "table") {
          entry.el.updateSelection?.(p.selectedRow);
        }
        return entry.el;
      }
      case "media": {
        if (fresh) {
          entry = { kindKey, el: el("img", "ui-node ui-image"), parts: {}, handlers: {}, sig: null, reqSeq: 0, activeAsset: null };
          entries.set(nodeId, entry);
        }
        const img = entry.el;
        setAttr(img, "alt", String(p.alt || ""));
        const mediaSig = `${p.src || ""}|${p.asset || ""}`;
        if (entry.sig !== mediaSig) {
          entry.sig = mediaSig;
          entry.reqSeq = (entry.reqSeq || 0) + 1;
          const seq = entry.reqSeq;
          entry.activeAsset = null;
          if (typeof p.src === "string" && SAFE_DATA_IMG.test(p.src) && p.src.length <= 600000) {
            setAttr(img, "src", p.src);
          } else if (typeof p.asset === "string" && p.asset && host.resolveAsset) {
            const requested = p.asset;
            entry.activeAsset = requested;
            const cached = host.resolveAsset(requested, dataUrl => {
              if (entry.reqSeq !== seq || entry.activeAsset !== requested) return;
              if (dataUrl && SAFE_DATA_IMG.test(dataUrl)) setAttr(img, "src", dataUrl);
            });
            if (cached && SAFE_DATA_IMG.test(cached)) setAttr(img, "src", cached);
            else setAttr(img, "src", undefined);
          } else {
            setAttr(img, "src", undefined);
          }
        }
        return img;
      }
      default: return null;
    }
  }

  function renderSvgMetric(p) {
    if (p.kind === "ring") {
      const v = num(p.value) ?? 0, m = Math.max(1, num(p.max) ?? 100), pct = Math.max(0, Math.min(1, v / m));
      const c = 2 * Math.PI * 26;
      const box = el("div", "ui-node ui-ring-card");
      const s = svgEl("svg", { width: 68, height: 68, viewBox: "0 0 68 68" });
      s.append(svgEl("circle", { cx: 34, cy: 34, r: 26, fill: "none", stroke: "var(--border)", "stroke-width": 6 }));
      s.append(svgEl("circle", { cx: 34, cy: 34, r: 26, fill: "none", stroke: "var(--accent)", "stroke-width": 6, "stroke-dasharray": `${(c * pct).toFixed(1)} ${c.toFixed(1)}`, transform: "rotate(-90 34 34)", "stroke-linecap": "round" }));
      s.append(svgEl("text", { x: 34, y: 38, "text-anchor": "middle", class: "ui-caption" }, `${Math.round(pct * 100)}%`));
      box.append(s);
      if (p.label) box.append(el("span", "ui-metric-label", p.label));
      return box;
    }
    const vals = (Array.isArray(p.values) ? p.values : []).map(num).filter(v => v !== undefined);
    const box = el("div", "ui-node ui-metric");
    if (p.label) box.append(el("span", "ui-metric-label", p.label));
    if (vals.length >= 2) {
      const min = Math.min(...vals), max = Math.max(...vals), sp = max - min || 1;
      const d = vals.map((v, i) => `${i ? "L" : "M"}${(i * 140) / (vals.length - 1)},${30 - ((v - min) / sp) * 26}`).join(" ");
      const s = svgEl("svg", { viewBox: "0 0 140 34", height: 34, class: "ui-sparkline" });
      s.append(svgEl("path", { d, fill: "none", stroke: "var(--ui-series-1)", "stroke-width": 2 }));
      box.append(s);
    }
    return box;
  }

  function renderWidget(kind, props, host) {
    if (kind === "chart") return renderChart(props, host);
    if (kind === "table") return renderTable(props, host);
    if (kind === "diagram") return renderDiagram(props, host);
    if (kind === "markdown") return renderMarkdown(props.text);
    return renderCode(props, host);
  }

  function mountTree(container, vnodes, host, entries) {
    const seen = new Set();
    const wanted = [];
    const rootCounts = new Map();
    const mountBudget = { count: 0 };
    for (let i = 0; i < (vnodes || []).length; i++) {
      const nodeEl = mountVNode(vnodes[i], "root", i, host, entries, seen, rootCounts, mountBudget, 0);
      if (nodeEl) wanted.push(nodeEl);
    }
    reconcileChildren(container, wanted);
    for (const [id, entry] of entries) {
      if (!seen.has(id)) {
        entry.reqSeq = (entry.reqSeq || 0) + 1;
        entry.activeAsset = null;
        entry.el.remove?.();
        entries.delete(id);
      }
    }
  }

  const renderPrimitive = (vnode, host, path = "0") => mountVNode(vnode, path, 0, host, new Map(), new Set(), new Map(), { count: 0 }, 0);

  root.__ccuiPrimitives = { mountTree, renderPrimitive, renderChart, renderDiagram, renderTable, renderMarkdown, renderCode };
})(typeof globalThis !== "undefined" ? globalThis : self);
