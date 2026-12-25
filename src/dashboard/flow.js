(() => {
  const root = document.getElementById("request-flow");
  if (!root) return;
  const el = id => document.getElementById(id), ns = "http://www.w3.org/2000/svg";
  const clients = new Set(["codex_app", "codex_cli", "codex", "claude_app", "claude_code", "claude", "gemini_app", "api"]);
  const label = (node, key, values = {}) => globalThis.ccdxLanguage.set(node, key, values);
  const format = (key, values = {}) => globalThis.ccdxLanguage.format(key, values);
  const nodes = { apps: new Map(), models: new Map() };
  const detailRows = new Map();
  const movingWires = new Map();
  let rows = [], total = null, omitted = 0, fresh = false, deadline = 0, expiry = null;
  let selected = null, expanded = false, lastSignature = "", geometry = "", wireState = "", positions = null, known = false;
  let lastApps = [], lastModels = [];
  let sampledAt = Date.now();
  const resize = new ResizeObserver(() => { positions = null;draw(); });
  const visible = () => document.visibilityState === "visible" && !root.closest("[hidden]");
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const appName = id => format(`flow_app_${id}`);
  const awaitingMetadata = row => !row.terminal_outcome && row.upstream_attempts === 0 && ["received", "admission", "body", "history", "images", "serialization"].includes(row.phase);
  const unresolvedProvider = id => !id || id === "unknown" || id === "connections";
  const unresolvedModel = id => !id || id === "other";
  const unresolvedPlaceholder = group =>
    (unresolvedModel(group.model) && (group.pending || unresolvedProvider(group.provider)))
    || (unresolvedProvider(group.provider) && group.preResolve);
  const sourceName = (id, pending = false) => id === "github" ? "GitHub Copilot" : id === "m365" ? "Microsoft 365" : id === "google" ? "Google" : globalThis.ccdxConnectionNames?.[id] || format(pending ? "flow_source_pending" : "flow_source_unknown");
  const modelName = (id, pending = false) => !id || id === "other" ? format(pending ? "flow_model_pending" : "flow_model_unknown") : id;
  const modelKey = row => JSON.stringify([row.provider, row.model]);
  const related = row => !selected || (selected.type === "apps" ? row.application === selected.id : modelKey(row) === selected.id);
  const responding = row => row.first_output_ms !== null && !row.terminal_outcome;
  function status(row) {
    if (row.terminal_outcome) return "flow_finishing";
    if (responding(row)) return "flow_responding";
    if (row.phase === "admission") return "flow_queued";
    if (row.upstream_attempts > 1) return "flow_retrying";
    return row.upstream_attempts ? "flow_waiting" : row.phase === "received" ? "flow_preparing" : "flow_input";
  }
  function entry(tag, className) { const node = document.createElement(tag);if (className) node.className = className;return node; }
  function svg(tag, values) { const node = document.createElementNS(ns, tag);for (const [key, value] of Object.entries(values)) node.setAttribute(key, value);return node; }
  const logo = el("status-icon")?.cloneNode(true);
  if (logo) { logo.removeAttribute("id");logo.setAttribute("class", "flow-logo");el("flow-hub").prepend(logo); }
  const halo = svg("svg", { class: "flow-halo", viewBox: "0 0 60 60", "aria-hidden": "true" });
  halo.append(svg("circle", { class: "flow-halo-track", cx: 30, cy: 30, r: 28 }));
  const orbit = svg("svg", { class: "flow-halo flow-halo-turn", viewBox: "0 0 60 60", "aria-hidden": "true" });
  orbit.append(svg("circle", { cx: 30, cy: 30, r: 28 }));
  el("flow-hub").append(halo, orbit);

  function group(type) {
    const map = new Map();
    for (const row of rows) {
      const id = type === "apps" ? row.application : modelKey(row);
      if (!map.has(id)) map.set(id, { id, provider: row.provider, model: row.model, rows: [], pending: true, preResolve: true });
      map.get(id).rows.push(row);map.get(id).pending &&= awaitingMetadata(row);map.get(id).preResolve &&= row.upstream_attempts === 0;
    }
    const order = ["codex_app", "codex_cli", "codex", "claude_code", "claude_app", "claude", "gemini_app", "api"];
    return [...map.values()].sort((a, b) => type === "apps" ? order.indexOf(a.id) - order.indexOf(b.id) : a.id.localeCompare(b.id));
  }
  function project(type, groups) {
    const target = el(type === "apps" ? "flow-apps" : "flow-models"), cache = nodes[type], fragments = [];
    const ids = new Set(groups.map(group => group.id));
    for (const [id, node] of cache) if (!ids.has(id)) { resize.unobserve?.(node);node.remove();cache.delete(id);positions = null; }
    for (const group of groups) {
      let node = cache.get(group.id);
      if (!node) {
        node = entry("div", "flow-node");
        node.dataset.flowId = group.id;
        const content = entry("div", "flow-node-content"), text = entry("div", "flow-node-text");
        const button = entry("button", "flow-choice"), count = entry("span", "flow-count"), note = entry("span", "flow-note");button.type = "button";
        const appIcon = type === "apps" && globalThis.ccdxIcons?.requestApp?.(group.id);
        button.addEventListener("click", () => {
          selected = selected?.type === type && selected.id === group.id ? null : { type, id: group.id };
          el("flow-active").open = Boolean(selected);lastSignature = "";render();
        });
        if (type === "models") text.append(entry("span", "flow-source"));
        text.append(button, note);
        content.append(text, count);
        if (appIcon) {
          const icon = entry("span", "flow-app-icon");
          icon.dataset.requestApp = appIcon;
          icon.setAttribute("aria-hidden", "true");
          content.append(icon);
        }
        node.append(content);
        cache.set(group.id, node);resize.observe(node);positions = null;
      }
      const [text, count] = node.firstElementChild.children;
      const button = text.children[type === "apps" ? 0 : 1], note = text.lastElementChild;
      const title = type === "apps" ? appName(group.id) : modelName(group.model, group.pending);
      if (button.textContent !== title) { button.textContent = title;positions = null; }
      button.setAttribute("aria-pressed", String(selected?.type === type && selected.id === group.id));
      const previousCount = count.hidden ? "" : count.textContent;
      count.hidden = fresh && omitted === 0 && group.rows.length < 2;
      if (fresh && (group.rows.length || total === 0)) label(count, omitted ? "flow_count_lower" : "flow_count", { count: group.rows.length.toLocaleString() });
      else count.textContent = "—";
      if (previousCount !== (count.hidden ? "" : count.textContent)) positions = null;
      if (type === "models" && text.firstElementChild.textContent !== sourceName(group.provider, group.pending)) { text.firstElementChild.textContent = sourceName(group.provider, group.pending);positions = null; }
      const output = group.rows.filter(responding).length;
      const phases = new Set(group.rows.map(status)), phase = phases.size === 1 ? [...phases][0] : "flow_processing";
      const previousNote = note.textContent;
      label(note, !fresh || total && !group.rows.length ? "flow_last_observed" : !group.rows.length ? "flow_idle" : output ? group.rows.length === 1 ? "flow_responding" : "flow_group_response" : phase, { count: output });
      if (previousNote !== note.textContent) positions = null;
      node.dataset.related = String(!selected || group.rows.some(related));fragments.push(node);
    }
    // Keep existing buttons and their focus when counts or phases change.
    const wanted = new Set(fragments);
    for (const node of [...target.children]) if (!wanted.has(node)) node.remove();
    fragments.forEach((node, index) => { if (target.children[index] !== node) { target.insertBefore(node, target.children[index] || null);positions = null; } });
  }
  function details() {
    label(el("flow-active-title"), fresh ? "flow_active_count" : "flow_last_count", { count: rows.filter(related).length });
    if (!el("flow-active").open) return;
    const body = el("flow-active-body"), records = rows.filter(related), wanted = new Set();
    for (const [index, row] of records.entries()) {
      const id = row.request_id || JSON.stringify([row.application, row.provider, row.model, index]);wanted.add(id);
      let tr = detailRows.get(id);
      if (!tr) {
        tr = entry("tr");for (let i = 0; i < 6; i++) tr.append(entry("td"));
        tr.children[3].className = "flow-request-state";
        const previous = entry("small");previous.className = "flow-previous-result";previous.hidden = true;
        tr.children[3].append(entry("span"), previous);
        tr.children[4].className = "flow-request-number";tr.children[5].className = "flow-request-number";
        detailRows.set(id, tr);
      }
      const values = [appName(row.application), sourceName(row.provider, awaitingMetadata(row)), modelName(row.model, awaitingMetadata(row)), format(fresh ? status(row) : "flow_last_observed"), `${((row.elapsed_ms + Math.max(0, Date.now() - sampledAt)) / 1000).toFixed(1)} s`, row.upstream_attempts.toLocaleString()];
      const fieldNames = ["client", "source", "model", "state", "flow_elapsed", "attempts"];
      tr.title = row.session_id ? format("flow_session_previous", { session: row.session_id, reason: row.previous_request?.stop_reason || row.previous_request?.outcome || "—", seconds: row.previous_request ? (row.previous_request.elapsed_ms / 1000).toFixed(1) : "—" }) : format("flow_session_unknown");
      values.forEach((value, i) => {
        const node = i === 3 ? tr.children[i].firstElementChild : tr.children[i];
        if (i === 3 && globalThis.ccdxIcons) {
          const stage = fresh ? status(row) : "flow_last_observed";
          const kind = !fresh ? "unknown" : ["flow_queued", "flow_waiting"].includes(stage) ? "waiting" : "progress";
          if (node.textContent !== value || !node.firstElementChild?.classList.contains("state-" + kind)) {
            globalThis.ccdxIcons.set(node, stage, kind);
          }
        } else if (node.textContent !== value) node.textContent = value;
        const name = format(fieldNames[i]);if (tr.children[i].dataset.field !== name) tr.children[i].dataset.field = name;
      });
      const previous = tr.children[3].lastElementChild;
      const text = row.previous_request ? format("flow_previous_result", { reason: row.previous_request.stop_reason || row.previous_request.outcome || "—", seconds: (row.previous_request.elapsed_ms / 1000).toFixed(1) }) : "";
      if (previous.textContent !== text) previous.textContent = text;
      previous.hidden = !text;
      if (body.children[index] !== tr) body.insertBefore(tr, body.children[index] || null);
    }
    for (const [id, tr] of detailRows) if (!wanted.has(id)) { tr.remove();detailRows.delete(id); }
    const kept = new Set(detailRows.values());
    for (const tr of [...body.children]) if (!kept.has(tr)) tr.remove();
    if (!records.length) { const tr = entry("tr"), td = entry("td");td.colSpan = 6;label(td, known ? "flow_no_active" : "flow_status_unknown");tr.append(td);body.append(tr); }
  }
  function render() {
    if (!visible()) { root.dataset.paused = "true";return; }
    root.dataset.paused = "false";
    const apps = group("apps"), allModels = group("models");
    if (fresh && rows.length) { lastApps = apps;lastModels = allModels; }
    if (fresh && !rows.length) { lastModels = lastModels.filter(group => !unresolvedPlaceholder(group));for (const groups of [lastApps, lastModels]) for (const group of groups) group.rows = []; }
    const shownApps = apps.length ? apps : lastApps, models = allModels.length ? allModels : lastModels;
    if (selected && !rows.some(related)) selected = null;
    const signature = JSON.stringify([fresh, total, omitted, selected, expanded, rows.map(row => [row.request_id, row.application, row.provider, row.model, row.phase, row.upstream_attempts, row.first_output_ms !== null, row.terminal_outcome])]);
    details();
    if (signature === lastSignature) return;
    lastSignature = signature;
    root.dataset.state = !fresh ? "unknown" : total ? "active" : "idle";
    const state = el("flow-state");
    if (fresh && total === 0) label(state, "flow_idle");
    else globalThis.ccdxIcons?.set(state, !fresh ? "flow_status_unknown" : "flow_total", !fresh ? "unknown" : "progress", { count: total });
    label(el("flow-caption"), !fresh ? "flow_status_unknown" : omitted ? "flow_omitted" : selected ? "flow_related_count" : total ? "flow_group_scope" : "flow_no_active",
      { count: rows.filter(related).length, omitted, apps: apps.length, models: allModels.length });
    el("flow-clear").hidden = !selected;
    el("flow-more").hidden = models.length <= 12;
    label(el("flow-more"), expanded ? "flow_fewer_models" : "flow_more_models", { count: Math.max(0, models.length - 12) });
    project("apps", shownApps);
    project("models", expanded ? models : models.slice(0, 12));
    draw();
  }
  function curve(outerX, outerY, innerX, innerY, left) {
    const dx = innerX - outerX;
    const outsideControl = outerX + dx * .46, insideControl = innerX - dx * .36;
    // Both halves travel left to right so the streaming dashes follow the request.
    return left
      ? `M${outerX} ${outerY}C${outsideControl} ${outerY} ${insideControl} ${innerY} ${innerX} ${innerY}`
      : `M${innerX} ${innerY}C${insideControl} ${innerY} ${outsideControl} ${outerY} ${outerX} ${outerY}`;
  }
  function draw() {
    if (!visible()) return;
    if (!positions) {
      const network = el("flow-network"), apps = [...el("flow-apps").children], models = [...el("flow-models").children];
      // Size every row from the tallest wrapped label on either side.
      network.style.removeProperty("--flow-row-height");
      const height = Math.max(0, ...[...apps, ...models].map(node => node.getBoundingClientRect().height));
      if (height) network.style.setProperty("--flow-row-height", `${height}px`);
      const rect = network.getBoundingClientRect(), hub = el("flow-hub").getBoundingClientRect(), edges = [];
      if (!rect.width || !hub.width) return;
      const centerX = hub.left + hub.width / 2 - rect.left, centerY = hub.top + hub.height / 2 - rect.top;
      const hubReach = hub.width * .35;
      for (const [type, group] of [["apps", apps], ["models", models]]) {
        const left = type === "apps", innerX = centerX + (left ? -hubReach : hubReach);
        const portStep = Math.min(7, hub.width * .61 / Math.max(1, group.length - 1));
        for (const [index, node] of group.entries()) {
          const box = node.getBoundingClientRect();
          const outerX = (left ? box.right : box.left) - rect.left, outerY = box.top + box.height / 2 - rect.top;
          const innerY = centerY + (index - (group.length - 1) / 2) * portStep;
          edges.push({ id: node.dataset.flowId, type, node, d: curve(outerX, outerY, innerX, innerY, left), left });
        }
      }
      positions = { width: rect.width, height: rect.height, edges };
    }
    const { width, height, edges } = positions;
    const next = JSON.stringify([width, height, edges.map(edge => [edge.type, edge.id, edge.d])]);
    const states = edges.map(edge => {
      const matches = rows.filter(row => (edge.left ? row.application : modelKey(row)) === edge.id && related(row));
      return { active: fresh && matches.length > 0, moving: fresh && matches.some(responding), dim: edge.node.dataset.related === "false" };
    });
    const state = JSON.stringify(states), wires = el("flow-wires"), activity = el("flow-active-wires");
    if (next === geometry && state === wireState) return;
    if (next !== geometry) {
      geometry = next;wires.setAttribute("viewBox", `0 0 ${width} ${height}`);wires.replaceChildren();
      activity.setAttribute("viewBox", `0 0 ${width} ${height}`);activity.replaceChildren();movingWires.clear();
      for (const edge of edges) wires.append(svg("path", { d: edge.d }));
    }
    wireState = state;
    edges.forEach((edge, index) => {
      const value = states[index], path = wires.children[index];
      const classes = `flow-wire${value.dim ? " flow-dim" : value.active ? " flow-live" : ""}${value.moving ? " flow-streaming" : value.active ? " flow-waiting" : ""}`;
      path.setAttribute("class", classes + (value.moving ? " flow-split" : ""));
      let copy = movingWires.get(path);
      if (value.moving) {
        if (!copy) { copy = svg("path", { d: edge.d });activity.append(copy);movingWires.set(path, copy); }
        copy.setAttribute("class", classes);
      } else if (copy) { copy.remove();movingWires.delete(path); }
    });
    if (movingWires.size) activity.removeAttribute("hidden");else activity.setAttribute("hidden", "");
  }
  function unavailable() { clearTimeout(expiry);expiry = null;fresh = false;deadline = 0;render(); }
  function visibilityChanged() { if (deadline && Date.now() >= deadline) { unavailable();return; }render();draw(); }
  el("flow-clear").addEventListener("click", () => { selected = null;render(); });
  el("flow-hub").addEventListener("click", () => { selected = null;render(); });
  el("flow-more").addEventListener("click", () => { expanded = !expanded;render(); });
  el("flow-active").addEventListener("toggle", details);
  document.addEventListener("visibilitychange", visibilityChanged);
  globalThis.addEventListener("pagehide", () => { root.dataset.paused = "true"; });
  globalThis.addEventListener("pageshow", visibilityChanged);
  resize.observe(el("flow-network"));
  new MutationObserver(() => { lastSignature = "";positions = null;render(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  globalThis.ccdxDashboardFlow = {
    update(data, { live = false } = {}) {
      const parts = [data?.stream_performance, (data?.providers?.claude || data?.providers?.m365?.claude)?.requests?.performance].filter(Boolean);
      if (!parts.length || parts.some(part => !integer(part.active_total) || !Array.isArray(part.active_requests))) { unavailable();return; }
      const values = parts.flatMap(part => part.active_requests).slice(0, 128);
      rows = values.filter(row => row && typeof row.model === "string" && integer(row.upstream_attempts) && Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0).map(row => ({
        session_id: typeof row.session_id === "string" && /^[a-f0-9]{16}$/.test(row.session_id) ? row.session_id : null,
        previous_request: row.previous_request && Number.isFinite(row.previous_request.elapsed_ms) ? { elapsed_ms: row.previous_request.elapsed_ms, stop_reason: row.previous_request.stop_reason, outcome: row.previous_request.outcome } : null,
        request_id: typeof row.request_id === "string" ? row.request_id.slice(0, 80) : null,
        application: clients.has(row.application) ? row.application : "api", provider: typeof row.provider === "string" && row.provider !== "connections" && /^[a-z][a-z0-9_-]{0,63}$/.test(row.provider) ? row.provider : "unknown",
        model: row.model.slice(0, 160), phase: String(row.phase || "").slice(0, 40), elapsed_ms: row.elapsed_ms,
        upstream_attempts: row.upstream_attempts, first_output_ms: Number.isFinite(row.first_output_ms) && row.first_output_ms >= 0 ? row.first_output_ms : null,
        terminal_outcome: ["completed", "incomplete", "failed", "cancelled", "unknown"].includes(row.terminal_outcome) ? row.terminal_outcome : null,
      }));
      total = parts.reduce((sum, part) => sum + part.active_total, 0);
      if (!integer(total) || total < rows.length) { unavailable();return; }
      omitted = total - rows.length;fresh = true;known = true;sampledAt = Date.now();
      clearTimeout(expiry);deadline = live ? 0 : Date.now() + 6000;expiry = live ? null : setTimeout(unavailable, 6000);render();
    }, unavailable, visibilityChanged,
    tick() { if (fresh && total && visible()) details(); },
  };
})();
