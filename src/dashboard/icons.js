(() => {
  const shapes = {
    ok: "m8 12 2.5 2.5L16 9",
    progress: "M8 12h.01M12 12h.01M16 12h.01",
    waiting: "M12 7.5v5l3 1.75",
    failed: "m9 9 6 6m0-6-6 6",
    warning: "M12 7.5v5m0 3.5h.01",
    unavailable: "M8 12h8",
    cancelled: "m5.65 18.35 12.7-12.7",
    unknown: "M9.5 9a2.5 2.5 0 0 1 5-.3c0 1.8-2.5 2.1-2.5 4m0 3h.01",
  };
  function icon(kind = "unknown") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false", class: "state-icon" })) svg.setAttribute(key, value);
    const circle = document.createElementNS(svg.namespaceURI, "circle");
    circle.setAttribute("cx", "12");circle.setAttribute("cy", "12");circle.setAttribute("r", "9");
    const shape = document.createElementNS(svg.namespaceURI, "path");
    shape.setAttribute("d", shapes[kind] || shapes.unknown);
    svg.append(circle, shape);
    return svg;
  }
  const providerShapes = {
    github: "M9 19c-4 1.5-4-2.5-5.5-3M15 22v-4a3.5 3.5 0 0 0-.9-2.7c3-.3 6-1.4 6-6A4.6 4.6 0 0 0 19 6a4 4 0 0 0-.1-3.2S17.8 2.5 15 4a13 13 0 0 0-6 0C6.2 2.5 5.1 2.8 5.1 2.8A4 4 0 0 0 5 6a4.6 4.6 0 0 0-1.1 3.3c0 4.6 3 5.7 6 6A3.5 3.5 0 0 0 9 18v4",
    m365: "M3 3h18v18H3zM12 3v18M3 12h18",
    api: "M8 3v4m8-4v4M6 7h12v3a6 6 0 0 1-12 0zM12 16v5",
  };
  function provider(id) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false", class: "source-icon" })) svg.setAttribute(key, value);
    const glyph = document.createElementNS(svg.namespaceURI, "path");
    glyph.setAttribute("d", id === "github" || id === "m365" ? providerShapes[id] : providerShapes.api);
    svg.append(glyph);
    return svg;
  }
  function set(target, key, kind = "unknown", values = {}) {
    const label = document.createElement("span"), wrapper = document.createElement("span");
    wrapper.className = `state-label state-${kind}`;
    globalThis.ccdxLanguage.set(label, key, values);wrapper.append(icon(kind), label);
    target.removeAttribute("data-i18n");target.replaceChildren(wrapper);
  }
  const kinds = new Map(Object.entries({
    ready: "ok", authorized: "ok", configured: "ok", saved: "ok", passed: "ok", ok: "ok", completed: "ok", connected: "ok",
    running: "progress", active: "progress", checking: "progress", saving: "progress", progress: "progress",
    queued: "waiting", waiting: "waiting",
    err: "failed", failed: "failed",
    warn: "warning", warning: "warning", invalid: "warning", configuration_unavailable: "warning", incomplete: "warning",
    unavailable: "unavailable", disabled: "unavailable", paused: "unavailable", unsupported: "unavailable",
    not_installed: "unavailable", unconfigured: "unavailable", not_configured: "unavailable",
    cancelled: "cancelled",
  }));
  const kind = value => kinds.get(value) || "unknown";
  const requestApps = new Map([
    ["codex", "codex"], ["codex_cli", "codex"], ["codex_app", "codex"], ["gemini_app", "antigravity"], ["claude_app", "claude"],
  ]);
  const requestApp = id => requestApps.get(id);
  globalThis.ccdxIcons = { icon, provider, set, kind, requestApp };
})();
