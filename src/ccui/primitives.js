// 14-primitive DOM/SVG host renderer for CCUI v2 (zero dependencies, zero innerHTML).
// Drives all 67 catalog components lowered by sandbox-runtime.js with consistent theming,
// 11 chart kinds (auto Y-margin + cross-series hover + toggleable legend), auto-layout layered
// Diagram with arrows, sortable/searchable/paginated DataTable, safe Markdown, CodeBlock & DiffViewer.

(function initCcuiPrimitives(root) {
  const TONES = new Set(["muted", "good", "warn", "bad", "info"]);
  const DASHES = ["", "6 3", "2 3", "10 3 2 3", "12 4", "3 3 7 3", "8 3 2 3 2 3", "1 4"];
  const SAFE_DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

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

    function draw() {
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
          slice.addEventListener("click", () => props.onSelect?.({ seriesIndex: 0, pointIndex: i, label: labels[i], value: v }));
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
            rect.addEventListener("click", () => props.onSelect?.({ seriesIndex: s.idx, pointIndex: c, label: labels[c], value: v }));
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
            bar.addEventListener("click", () => props.onSelect?.({ seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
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
            rect.addEventListener("click", () => props.onSelect?.({ seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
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
            rect.addEventListener("click", () => props.onSelect?.({ seriesIndex: s.idx, pointIndex: i, label: labels[i], value: v }));
            svg.append(rect);
          });
        });
      } else {
        // line | area | scatter + cross-series hover guide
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
            dot.addEventListener("click", () => props.onSelect?.({ seriesIndex: s.idx, pointIndex: pt.i, label: labels[pt.i], value: pt.v }));
            svg.append(dot);
          });
        });
        // Cross-series hover guide
        const guide = svgEl("line", { x1: left, y1: top, x2: left, y2: bottom, stroke: "var(--muted)", "stroke-dasharray": "3 3", "stroke-width": 1, visibility: "hidden", "pointer-events": "none" });
        const overlay = svgEl("rect", { x: left, y: top, width: plotW, height: bottom - top, fill: "transparent", style: "cursor:crosshair" });
        svg.append(guide, overlay);
        overlay.addEventListener("pointermove", ev => {
          const rect = svg.getBoundingClientRect?.();
          const ratio = rect?.width ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0;
          const svgX = ratio * 640;
          const idx = slots === 1 ? 0 : Math.max(0, Math.min(slots - 1, Math.round(((svgX - left) / plotW) * (slots - 1))));
          const gx = xAt(idx);
          guide.setAttribute("x1", String(gx)); guide.setAttribute("x2", String(gx)); guide.setAttribute("visibility", "visible");
          const parts = visible.map(s => s.values[idx] === undefined ? null : `${s.label ? s.label + ": " : ""}${host.formatNumber(s.values[idx])}${unit}`).filter(Boolean);
          showTip(`${labels[idx] ?? `#${idx + 1}`} — ${parts.join(" · ")}`);
        });
        overlay.addEventListener("pointerleave", () => { guide.setAttribute("visibility", "hidden"); hideTip(); });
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
      const queue = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
      if (!queue.length) queue.push(nodes[0].id);
      const seen = new Set();
      while (queue.length) {
        const u = queue.shift();
        if (seen.has(u)) continue;
        seen.add(u);
        for (const v of out.get(u) || []) {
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
    const defs = svgEl("defs");
    const marker = svgEl("marker", { id: "ccui-arrow", viewBox: "0 0 10 10", refX: 8.5, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse" });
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
      svg.append(svgEl("path", { d, fill: "none", stroke: "var(--muted)", "stroke-width": 1.6, "stroke-dasharray": e.dashed ? "5 3" : undefined, "marker-end": "url(#ccui-arrow)" }));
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
      if (props.onSelect) g.addEventListener("click", () => props.onSelect(n.id, n));
      svg.append(g);
    }
    return svg;
  }

  // --- 3. Interactive DataTable (search + sort + pagination + formats) ---
  function renderTable(props, host) {
    const wrap = el("div", "ui-node ui-table-block");
    const columns = (Array.isArray(props.columns) ? props.columns : []).slice(0, 16)
      .map(c => typeof c === "string" ? { key: c, label: c } : c && typeof c === "object" ? { key: String(c.key ?? ""), label: String(c.label ?? c.key ?? ""), format: c.format } : null).filter(Boolean);
    const rawRows = (Array.isArray(props.rows) ? props.rows : []).slice(0, 256);
    const pageSize = Math.max(1, Math.min(64, num(props.pageSize) ?? 12));
    let query = "", sortKey = null, sortAsc = true, page = 0;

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

      thead.replaceChildren(); tbody.replaceChildren();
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
        if (props.selectedRow === origIdx) tr.dataset.selected = "true";
        if (props.onSelect) { tr.style.cursor = "pointer"; tr.addEventListener("click", () => props.onSelect(row, origIdx)); }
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

  // --- 6. Master 14-Primitive Renderer ---
  function renderPrimitive(vnode, host, path = "0") {
    if (vnode === null || vnode === undefined || typeof vnode === "boolean") return null;
    if (typeof vnode === "string" || typeof vnode === "number") return el("span", "", String(vnode));
    if (!vnode.$p) return null;
    const p = vnode.props || {}, kids = vnode.children || [];
    const nodePath = vnode.key !== undefined ? `${path}:${vnode.key}` : path;
    const appendKids = target => { kids.forEach((k, i) => { const d = renderPrimitive(k, host, `${nodePath}.${i}`); if (d) target.append(d); }); };

    switch (vnode.$p) {
      case "box": {
        const variant = p.variant || "stack";
        const box = el("div", `ui-node ui-${variant}${toneCls(p.tone)}`);
        if (p.gap !== undefined) box.style.gap = `${Math.max(0, Math.min(32, num(p.gap) ?? 8))}px`;
        if (variant === "grid") box.style.setProperty("--ui-columns", String(Math.max(1, Math.min(4, num(p.columns) ?? 2))));
        if (variant === "split") box.style.gridTemplateColumns = /^[0-9.]+fr\s+[0-9.]+fr$/.test(String(p.ratio || "")) ? p.ratio : "1fr 1fr";
        if (variant === "scroll") box.style.maxHeight = `${Math.max(80, Math.min(600, num(p.maxHeight) ?? 260))}px`;
        if (variant === "spacer") { box.style.height = `${Math.max(2, Math.min(64, num(p.size) ?? 8))}px`; return box; }
        if (p.align) box.style.alignItems = p.align;
        if (p.justify === "between") box.style.justifyContent = "space-between";
        else if (p.justify === "end") box.style.justifyContent = "flex-end";
        else if (p.justify === "center") box.style.justifyContent = "center";
        if (variant === "row" && p.wrap === false) box.style.flexWrap = "nowrap";
        if (p.title) box.append(el("div", "ui-card-title", p.title));
        if (p.subtitle) box.append(el("div", "ui-card-sub", p.subtitle));
        appendKids(box);
        return box;
      }
      case "text": {
        const v = p.variant || "body";
        if (v === "heading") {
          const h = el("h3", `ui-node ui-heading${toneCls(p.tone)}`, p.text);
          h.dataset.level = String(Math.max(1, Math.min(3, num(p.level) ?? 2)));
          return h;
        }
        if (v === "badge" || v === "tag") {
          const span = el("span", `ui-node ui-badge${toneCls(p.tone)}`, p.text);
          if (v === "tag" && typeof p.onRemove === "function") {
            const x = el("button", "ui-tag-x", "×"); x.type = "button"; x.addEventListener("click", () => p.onRemove()); span.append(x);
          }
          return span;
        }
        if (v === "kbd") return el("kbd", "ui-node ui-kbd", p.text);
        if (v === "code") return el("code", "ui-node ui-inline-code", p.text);
        const cls = `ui-node ui-text${v === "muted" ? " ui-tone-muted" : toneCls(p.tone)}${p.bold ? " ui-bold" : ""}${p.mono ? " ui-mono" : ""}`;
        return el("p", cls, p.text);
      }
      case "divider": {
        if (!p.label) return el("hr", "ui-node ui-divider");
        const row = el("div", "ui-node ui-divider-label");
        row.append(el("span", "", p.label));
        return row;
      }
      case "field": {
        const kind = p.kind || "text";
        if (kind === "checkbox" || kind === "switch") {
          const wrap = el("label", "ui-node ui-choice");
          const input = el("input"); input.type = "checkbox"; input.checked = Boolean(p.value); input.disabled = Boolean(p.disabled);
          if (kind === "switch") { input.setAttribute("role", "switch"); input.setAttribute("aria-checked", String(input.checked)); }
          input.addEventListener("change", () => p.onChange?.(input.checked));
          wrap.append(input, el("span", "", p.label ?? ""));
          return wrap;
        }
        if (kind === "radio") {
          const fs = el("fieldset", "ui-node ui-control");
          if (p.label) fs.append(el("legend", "", p.label));
          const list = el("div", "ui-options");
          const name = "ccui-r-" + Math.random().toString(36).slice(2, 8);
          for (const opt of p.options || []) {
            const lbl = el("label", "ui-choice");
            const inp = el("input"); inp.type = "radio"; inp.name = name; inp.checked = opt.value === p.value; inp.disabled = Boolean(p.disabled);
            inp.addEventListener("change", () => { if (inp.checked) p.onChange?.(opt.value); });
            lbl.append(inp, el("span", "", opt.label)); list.append(lbl);
          }
          fs.append(list); return fs;
        }
        const wrap = el("div", "ui-node ui-control");
        if (kind === "slider") {
          const head = el("div", "ui-control-head");
          head.append(el("label", "", p.label ?? ""), el("output", "", `${host.formatNumber(num(p.value) ?? num(p.min) ?? 0)}${p.unit ? " " + p.unit : ""}`));
          const input = el("input"); input.type = "range"; input.dataset.ccuiFocus = nodePath;
          input.min = String(p.min ?? 0); input.max = String(p.max ?? 100); input.step = String(p.step ?? 1);
          input.value = String(p.value ?? p.min ?? 0); input.disabled = Boolean(p.disabled);
          input.addEventListener("input", () => p.onChange?.(Number(input.value)));
          wrap.append(head, input); return wrap;
        }
        if (p.label) wrap.append(el("label", "", p.label));
        const input = el(kind === "textarea" ? "textarea" : kind === "select" ? "select" : "input");
        input.dataset.ccuiFocus = nodePath;
        if (kind === "select") {
          for (const opt of p.options || []) {
            const o = el("option", "", opt.label); o.value = String(opt.value ?? "");
            if (opt.value === p.value) o.selected = true;
            input.append(o);
          }
          input.addEventListener("change", () => {
            const matched = (p.options || []).find(o => String(o.value ?? "") === input.value);
            p.onChange?.(matched ? matched.value : input.value);
          });
        } else {
          if (kind !== "textarea") input.type = ["text", "number", "date", "time", "color"].includes(kind) ? kind : "text";
          if (p.placeholder) input.placeholder = String(p.placeholder);
          if (p.min !== undefined) input.min = String(p.min);
          if (p.max !== undefined) input.max = String(p.max);
          if (p.step !== undefined) input.step = String(p.step);
          input.value = p.value === undefined || p.value === null ? "" : String(p.value);
          input.addEventListener("input", () => p.onChange?.(kind === "number" ? Number(input.value) : input.value));
        }
        input.disabled = Boolean(p.disabled);
        wrap.append(input); return wrap;
      }
      case "button": {
        const btn = el("button", "ui-node ui-button", p.label ?? "");
        btn.type = "button";
        btn.dataset.variant = ["primary", "secondary", "ghost", "danger"].includes(p.variant) ? p.variant : "secondary";
        if (p.ariaLabel) btn.setAttribute("aria-label", String(p.ariaLabel));
        if (p.pressed !== undefined) btn.setAttribute("aria-pressed", String(Boolean(p.pressed)));
        btn.disabled = Boolean(p.disabled);
        if (p.copyText !== undefined) {
          btn.addEventListener("click", () => {
            navigator.clipboard?.writeText?.(String(p.copyText)).then(() => { btn.textContent = host.zh ? "已复制" : "Copied"; }).catch(() => {});
          });
        } else if (typeof p.onClick === "function") {
          btn.addEventListener("click", () => p.onClick());
        }
        return btn;
      }
      case "disclosure": {
        if (p.kind === "tooltip") {
          const span = el("span", "ui-node ui-tooltip-wrap");
          span.title = String(p.text || p.title || "");
          span.append(el("span", "ui-badge", p.triggerLabel || "?"));
          return span;
        }
        const details = el("details", `ui-node ui-accordion${p.kind === "modal" || p.kind === "drawer" ? " ui-sheet" : ""}`);
        details.open = Boolean(p.open);
        details.append(el("summary", "", p.title || p.triggerLabel || "Details"));
        const body = el("div", "ui-accordion-body");
        appendKids(body); details.append(body);
        if (typeof p.onToggle === "function") details.addEventListener("toggle", () => p.onToggle(details.open));
        return details;
      }
      case "switcher": {
        const wrap = el("div", "ui-node ui-control");
        if (p.label) wrap.append(el("span", "ui-tone-muted", p.label));
        const bar = el("div", p.kind === "segmented" ? "ui-segmented" : "ui-tabs");
        bar.setAttribute("role", p.kind === "tabs" ? "tablist" : "group");
        (p.items || []).forEach((it, idx) => {
          const val = p.kind === "stepper" ? idx : it.value;
          const active = val === p.value;
          const btn = el("button", "ui-button", p.kind === "stepper" ? `${idx + 1}. ${it.label}` : it.label);
          btn.type = "button";
          btn.setAttribute(p.kind === "tabs" ? "aria-selected" : "aria-pressed", String(active));
          btn.addEventListener("click", () => p.onChange?.(val));
          bar.append(btn);
        });
        wrap.append(bar); appendKids(wrap); return wrap;
      }
      case "metric": {
        if (p.kind === "progress") {
          const box = el("div", "ui-node ui-progress");
          const v = num(p.value) ?? 0, m = Math.max(1, num(p.max) ?? 100);
          const head = el("div", "ui-control-head");
          head.append(el("span", "ui-tone-muted", p.label ?? ""), el("span", "", `${host.formatNumber((v / m) * 100)}%`));
          const prog = el("progress"); prog.max = m; prog.value = Math.max(0, Math.min(m, v));
          box.append(head, prog); return box;
        }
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
        if (p.kind === "sparkline") {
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
        const box = el("div", `ui-node ui-metric${toneCls(p.tone)}`);
        if (p.label) box.append(el("span", "ui-metric-label", p.label));
        const valText = (typeof p.value === "number" ? host.formatNumber(p.value) : String(p.value ?? "")) + (p.unit ? ` ${p.unit}` : "");
        box.append(el("strong", "ui-metric-value", valText));
        if (p.delta !== undefined && p.delta !== null) box.append(el("span", `ui-metric-delta${toneCls(p.tone)}`, String(p.delta)));
        if (Array.isArray(p.values) && p.values.length >= 2) box.append(renderPrimitive({ $p: "metric", props: { kind: "sparkline", values: p.values }, children: [] }, host));
        return box;
      }
      case "chart": return renderChart(p, host);
      case "table": return renderTable(p, host);
      case "diagram": return renderDiagram(p, host);
      case "markdown": return renderMarkdown(p.text);
      case "code": return renderCode(p, host);
      case "media": {
        if (p.kind === "html") {
          const frame = el("iframe", "ui-node ui-html-sandbox");
          frame.setAttribute("sandbox", "allow-scripts");
          frame.setAttribute("title", String(p.title || "Interactive view"));
          frame.style.height = `${Math.max(120, Math.min(640, num(p.height) ?? 280))}px`;
          const themeCss = `<style>:root{color-scheme:light dark;font:14px/1.45 system-ui,sans-serif;--surface:color-mix(in srgb,CanvasText 4.5%,transparent);--border:color-mix(in srgb,CanvasText 13%,transparent);--muted:color-mix(in srgb,CanvasText 62%,transparent);--accent:AccentColor;}body{margin:0;color:CanvasText;background:transparent;}</style>`;
          const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;">`;
          frame.setAttribute("srcdoc", `<!doctype html><html><head><meta charset="utf-8">${csp}${themeCss}</head><body>${String(p.html || "")}</body></html>`);
          return frame;
        }
        const img = el("img", "ui-node ui-image");
        img.setAttribute("alt", String(p.alt || ""));
        if (typeof p.src === "string" && SAFE_DATA_IMG.test(p.src) && p.src.length <= 600000) {
          img.setAttribute("src", p.src);
        } else if (typeof p.asset === "string" && p.asset && host.resolveAsset) {
          const cached = host.resolveAsset(p.asset, dataUrl => { if (dataUrl && SAFE_DATA_IMG.test(dataUrl)) img.setAttribute("src", dataUrl); });
          if (cached && SAFE_DATA_IMG.test(cached)) img.setAttribute("src", cached);
        }
        return img;
      }
      default: return null;
    }
  }

  root.__ccuiPrimitives = { renderPrimitive, renderChart, renderDiagram, renderTable, renderMarkdown, renderCode };
})(typeof globalThis !== "undefined" ? globalThis : self);
