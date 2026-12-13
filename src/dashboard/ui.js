const element = (id) => document.getElementById(id);
document.querySelector?.(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();element("main-content").focus();
});
globalThis.ccdxConfirmAction = (title, detail) => {
  const dialog = element("action-confirm");
  if (!dialog?.showModal) return Promise.resolve(window.confirm(globalThis.ccdxLanguage?.format(detail) || english(detail)));
  if (dialog.open) return Promise.resolve(false);
  localize(element("action-confirm-title"), title);
  localize(element("action-confirm-detail"), detail);
  localize(element("action-confirm-apply"), title);
  dialog.returnValue = "";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
};

const phrase = (key, values = {}) => ({ key, values });
const english = (key, values = {}) => String(key).replace(/\{(\w+)\}/g, (match, name) => {
  if (!Object.hasOwn(values, name)) return match;
  const value = values[name];
  return value && typeof value === "object" && typeof value.key === "string" ? english(value.key, value.values) : String(value ?? "");
});
const localize = (target, key, values = {}, attribute = "textContent") => {
  if (key && typeof key === "object" && typeof key.key === "string") {
    values = key.values || {};
    key = key.key;
  }
  if (globalThis.ccdxLanguage) return globalThis.ccdxLanguage.set(target, key, values, attribute);
  const value = english(key, values);
  if (attribute === "textContent") {
    if (target.textContent !== value) target.textContent = value;
  } else if (target.getAttribute?.(attribute) !== value) {
    target.setAttribute(attribute, value);
  }
};
const text = (id, key, values) => { localize(element(id), key, values); };
const finite = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
const number = (value) => finite(value) ? Math.max(0, Math.round(Number(value))).toLocaleString() : "—";
const mib = (value) => finite(value) ? `${(Number(value) / 1048576).toFixed(1)} MiB` : "—";
const time = (value, options) => globalThis.ccdxTime?.format(value, options) ?? (value ? new Date(value).toLocaleTimeString() : "—");
const viewHelpers = { time, element, phrase, localize, text, finite, number, mib, tableRow, emptyTable, document, navigator: globalThis.navigator, modelLabel: usageModelLabel,
  usageChanged: () => { dashboardRefresh.invalidate("usage");return dashboardRefresh.refresh("usage", { force: true }); },
  motionAllowed: () => !reducedMotion.matches && document.visibilityState === "visible" && element("usage-analytics").open && !element("usage-analytics").closest("[hidden]") };
const { render, renderActivity, renderProviders, renderFailures, renderContext } = globalThis.ccdxViewBoundary.create("client-features", () => globalThis.ccdxDashboardStatus.create(viewHelpers), ["render", "renderActivity", "renderProviders", "renderFailures", "renderContext"]);
const usageView = globalThis.ccdxViewBoundary.create("usage-analytics", () => globalThis.ccdxDashboardUsage.create(viewHelpers), ["applyUsage", "renderUsageState", "renderAnalytics", "renderUsageTable", "selectUsageDay", "usageValues", "setChartVisible", "revealChart", "stopMotion", "refreshModelLabels"], "usage");
const { applyUsage, renderUsageState, renderAnalytics, renderUsageTable, selectUsageDay } = usageView;
const loadAuth = () => dashboardRefresh.refresh("auth", { force: true });

const statusResourceKey = () => ["codex", "claude", "models", "usage", "requests", "checks"].includes((globalThis.location?.hash || "").slice(1)) ? "status" : "status-summary";
const refreshStatus = () => dashboardRefresh.refresh(statusResourceKey(), { force: true });
const refresh = refreshStatus;
globalThis.addEventListener?.("ccdx-gemini-state", () => {
  const auth=dashboardRefresh.state("auth").value;if(auth){renderProviders({...auth,gemini:globalThis.ccdxGeminiStatus});syncProviderDetails();}
});

function animateLogo() {
  const icon = element("status-icon");
  if (!icon || reducedMotion.matches || !icon.animate) return;
  for (const animation of icon.getAnimations?.() || []) animation.cancel();
  icon.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    { duration: 450, easing: "cubic-bezier(0.25, 1, 0.5, 1)" });
}
element("refresh").addEventListener("click", () => {
  animateLogo();
  dashboardRefresh.refreshVisible({ force: true });
});
document.querySelector(".sidebar-brand").addEventListener("click", animateLogo);

const sidebarPreference = "ccdx.dashboard.sidebar";
const sidebarToggle = element("sidebar-toggle");
const sidebarLinks = element("sidebar-navigation").querySelectorAll("a");
const sidebarTooltip = element("sidebar-tooltip");
let hoveredSidebarLink, focusedSidebarLink, lastSidebarLink;
function updateSidebarTooltip() {
  const link = lastSidebarLink === hoveredSidebarLink || lastSidebarLink === focusedSidebarLink
    ? lastSidebarLink : hoveredSidebarLink || focusedSidebarLink;
  if (!link || document.documentElement.dataset.sidebarCollapsed !== "true") {
    sidebarTooltip.hidden = true;
    return;
  }
  const name = link.querySelector("span");
  localize(sidebarTooltip, name.dataset.i18n || name.textContent);
  sidebarTooltip.hidden = false;
  const anchor = link.getBoundingClientRect(), tip = sidebarTooltip.getBoundingClientRect();
  const viewport = document.documentElement.clientWidth;
  const rail = viewport > 640;
  const x = rail ? anchor.right + 8 : anchor.left + (anchor.width - tip.width) / 2;
  const y = rail ? anchor.top + (anchor.height - tip.height) / 2 : anchor.bottom + 6;
  sidebarTooltip.style.left = `${Math.max(6, Math.min(x, viewport - tip.width - 6))}px`;
  sidebarTooltip.style.top = `${Math.max(6, Math.min(y, window.innerHeight - tip.height - 6))}px`;
}
const sidebarRouteAssets = {
  codex: ["features", "connections"],
  claude: ["connections"],
  gemini: ["gemini"],
  models: ["connections", "gemini", "tools"],
  usage: ["usage", "context"],
  requests: ["flow", "tool-activity"],
  checks: ["tools"],
  system: ["animation", "updates", "privacy", "bark", "features"],
};
function prefetchSidebarRoute(link) {
  const assets = sidebarRouteAssets[link?.dataset?.route];
  if (assets) globalThis.ccdxViewBoundary?.prefetch?.(assets);
}
for (const link of sidebarLinks) {
  link.addEventListener("pointerenter", event => {
    if (event.pointerType === "touch") return;
    lastSidebarLink = hoveredSidebarLink = link;
    updateSidebarTooltip();
    prefetchSidebarRoute(link);
  });
  link.addEventListener("pointerleave", () => {
    if (hoveredSidebarLink === link) hoveredSidebarLink = null;
    updateSidebarTooltip();
  });
  link.addEventListener("focus", () => { lastSidebarLink = focusedSidebarLink = link;updateSidebarTooltip();prefetchSidebarRoute(link); });
  link.addEventListener("blur", () => {
    if (focusedSidebarLink === link) focusedSidebarLink = null;
    updateSidebarTooltip();
  });
}
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || sidebarTooltip.hidden) return;
  hoveredSidebarLink = focusedSidebarLink = null;
  updateSidebarTooltip();
});
for (const event of ["resize", "scroll"]) window.addEventListener(event, () => {
  if (!sidebarTooltip.hidden) updateSidebarTooltip();
}, { passive: true });
function setSidebarCollapsed(collapsed) {
  if (collapsed) document.documentElement.dataset.sidebarCollapsed = "true";
  else delete document.documentElement.dataset.sidebarCollapsed;
  sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? "sidebar_expand" : "sidebar_collapse";
  localize(sidebarToggle, label, {}, "aria-label");
  localize(sidebarToggle, label, {}, "title");
  updateSidebarTooltip();
}
try { setSidebarCollapsed(localStorage.getItem(sidebarPreference) === "collapsed"); }
catch { setSidebarCollapsed(false); }
sidebarToggle.addEventListener("click", () => {
  const collapsed = sidebarToggle.getAttribute("aria-expanded") === "true";
  setSidebarCollapsed(collapsed);
  try { localStorage.setItem(sidebarPreference, collapsed ? "collapsed" : "expanded"); }
  catch { /* The tab still keeps its own choice. */ }
});
globalThis.addEventListener?.("storage", event => {
  if (event.key === sidebarPreference) setSidebarCollapsed(event.newValue === "collapsed");
});

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const animationView = globalThis.ccdxViewBoundary.create("animation-settings", () => globalThis.ccdxDashboardAnimation.create({ element, phrase, localize, text, reducedMotion,
  getRefresh: () => dashboardRefresh, document }), ["apply", "load", "save", "sync", "stop", "select"], "animation");
const { apply: applyAnimation, load: loadAnimation, save: saveAnimation, sync: syncAnimationPreview, stop: stopAnimationPreview } = animationView;
reducedMotion.addEventListener("change", () => { if (reducedMotion.matches) usageView.stopMotion(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") usageView.stopMotion(); });
let usageChartVisible = false;
new IntersectionObserver(([entry]) => { usageChartVisible = entry.isIntersecting;usageView.setChartVisible(usageChartVisible); }).observe(element("daily-bars"));

function emptyTable(bodyId, columns, message) {
  const body = element(bodyId);
  body.replaceChildren();
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = columns;
  localize(cell, message);
  row.append(cell);
  body.append(row);
}

function tableRow(values, { total = false, labels = [] } = {}) {
  const row = document.createElement("tr");
  if (total) row.className = "total-row";
  for (const [index, value] of values.entries()) {
    const cell = document.createElement("td");
    if ((total && index === 0) || labels.includes(index) || value && typeof value === "object" && typeof value.key === "string") localize(cell, value);
    else cell.textContent = value;
    row.append(cell);
  }
  return row;
}

let providerEntries = [];
let antigravitySummary;
async function loadAntigravitySummary() {
  try {
    const data = await readDashboard('/_ccdx/ui/gemini?scope=summary', { signal: new AbortController().signal, timeout: 5000, source: 'gemini_antigravity' });
    if (globalThis.ccdxGeminiStatus) return;
    antigravitySummary = data;
    const auth = dashboardRefresh.state('auth').value;
    if (auth) renderProviders({ ...auth, gemini: data });
  } catch { /* The dedicated app page can retry independently. */ }
}
let usageProviders = {};
let selectedProvider = "";
function usageModelLabel(value) {
  if (typeof value !== "string") return value;
  const at = value.indexOf(" / "), id = value.slice(0, at);
  if (at < 0) return value;
  const name = providerEntries.find(provider => provider.id === id)?.name || ({ github: "GitHub Copilot", m365: "Microsoft 365", google: "Google" })[id];
  return name ? name + value.slice(at) : value;
}
const modelSnapshots = new Map();
const providerTabs = new Map();
const sourceDirectory = () => globalThis.ccdxConnections?.providers?.() ?? providerEntries;
const providerEnabled = id => sourceDirectory().some(provider => provider.id === id && provider.enabled !== false);
try { selectedProvider = localStorage.getItem("ccdx.dashboard.modelProvider") || ""; } catch { /* Page-local choice still works. */ }

function syncUsageProviders() {
  const selector = element("usage-provider"), selected = selector.value;
  const entries = new Map(providerEntries.map(provider => [provider.id, provider.name]));
  for (const id of Object.keys(usageProviders)) if (usageProviders[id] > 0 && !entries.has(id)) entries.set(id, ({ google: "Google", github: "GitHub Copilot", m365: "Microsoft 365" })[id] || id);
  const signature = JSON.stringify([...entries]);
  if (selector.dataset.providers === signature) return;
  selector.dataset.providers = signature;
  selector.replaceChildren();
  const all = document.createElement("option");all.value = "";localize(all, "all_providers");selector.append(all);
  for (const [id, name] of entries) { const option = document.createElement("option");option.value = id;option.textContent = name;selector.append(option); }
  selector.value = entries.has(selected) ? selected : "";
}

function chooseProvider(id) {
  if (selectedProvider === id) return;
  selectedProvider = id;
  syncProviderDetails();
  try { localStorage.setItem("ccdx.dashboard.modelProvider", id); } catch { /* Keep the current choice. */ }
  renderProviderTabs();
  dashboardRefresh.invalidate("models", { clear: true });
  const previous = providerEnabled(id) ? modelSnapshots.get(id) : null;
  if (previous) applyModels(previous, { changed: true });
  else { emptyTable("live-models-body", 3, "reading_provider_catalog");text("models-note", "reading_provider_catalog"); }
  window.dispatchEvent(new CustomEvent("ccdx:source-view"));
  if (providerEnabled(id) && !element("upstream-models").closest("[hidden]")) void loadModels();
}

function syncProviderDetails() {
  for (const row of element("provider-auth").children) row.hidden = row.dataset.provider !== selectedProvider;
}

function applyProviders(data, { changed }) {
  const wasInitialized = providerEntries.length > 0, previousSelection = selectedProvider;
  const choices = entries => JSON.stringify(entries.map(source => [source.id, source.name, source.generation, source.selection]));
  const sourceChoicesChanged = choices(providerEntries) !== choices(data.providers);
  let reloadModels = false;
  const previous = new Map(providerEntries.map(entry => [entry.id, JSON.stringify([entry.generation, entry.auth?.account])]));
  providerEntries = data.providers;
  if (!providerEntries.length) { text("models-state", "api_no_enabled_sources");emptyTable("live-models-body", 3, "api_no_enabled_sources"); }
  for (const [id] of modelSnapshots) {
    const provider = providerEntries.find(entry => entry.id === id);
    if (!provider) {
      modelSnapshots.delete(id);
      if (id === selectedProvider) { reloadModels = true;dashboardRefresh.invalidate("models", { clear: true });emptyTable("live-models-body", 3, "reading_provider_catalog"); }
    }
  }
  for (const provider of providerEntries) {
    if (previous.has(provider.id) && previous.get(provider.id) !== JSON.stringify([provider.generation, provider.auth?.account])) {
      modelSnapshots.delete(provider.id);
      if (dashboardRefresh.state("models").attemptVariant === provider.id) dashboardRefresh.invalidate("models", { clear: true });
      if (provider.id === selectedProvider) { reloadModels = true;dashboardRefresh.invalidate("models", { clear: true });emptyTable("live-models-body", 3, "reading_provider_catalog"); }
    }
  }
  if (changed || dashboardRefresh.state("auth").error) renderProviders({ ...data, gemini: globalThis.ccdxGeminiStatus || data.gemini || antigravitySummary });
  syncUsageProviders();
  if (sourceChoicesChanged) usageView.refreshModelLabels();
  const directory = sourceDirectory();
  if (!directory.some(provider => provider.id === selectedProvider)) {
    selectedProvider = providerEntries.find(provider => provider.clients?.some(client => client.id === "codex" && client.selected))?.id
      || directory.find(provider => provider.enabled !== false)?.id || directory[0]?.id || "";
  }
  syncProviderDetails();
  renderProviderTabs();
  if (sourceChoicesChanged) window.dispatchEvent(new CustomEvent("ccdx:providers"));
  if (!providerEntries.length) { text("models-state", "api_no_enabled_sources");emptyTable("live-models-body", 3, "api_no_enabled_sources");return; }
  if ((!wasInitialized || reloadModels || selectedProvider !== previousSelection) && providerEnabled(selectedProvider) && !element("upstream-models").closest("[hidden]")) { dashboardRefresh.invalidate("models", { clear: true });void loadModels(); }
}

function renderProviderTabs() {
  const providers = sourceDirectory(), ids = new Set(providers.map(provider => provider.id));
  for (const [id, button] of providerTabs) if (!ids.has(id)) { button.remove();providerTabs.delete(id); }
  const enabled = element("model-providers"), disabled = element("connection-disabled-source-list");
  for (const provider of providers) {
    let button = providerTabs.get(provider.id);
    if (!button) {
      button = document.createElement("button");button.type = "button";button.setAttribute("role", "tab");
      button.id = `model-provider-${provider.id}`;button.setAttribute("aria-controls", "source-account-panel");
      const icon = globalThis.ccdxIcons?.provider?.(provider.id);
      if (icon) button.append(icon, document.createElement("span"));
      button.addEventListener("click", () => chooseProvider(provider.id));
      button.addEventListener("keydown", event => {
        if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const order = sourceDirectory().slice().sort((a, b) => Number(a.enabled === false) - Number(b.enabled === false));
        const index = order.findIndex(provider => provider.id === selectedProvider);
        const step = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1;
        const next = event.key === "Home" ? 0 : event.key === "End" ? order.length - 1 : (index + step + order.length) % order.length;
        const nextId = order[next]?.id;
        if (nextId) { chooseProvider(nextId);providerTabs.get(nextId)?.focus(); }
      });
      providerTabs.set(provider.id, button);
    }
    const label = button.lastElementChild || button;
    if (label.textContent !== provider.name) label.textContent = provider.name;
    button.setAttribute("aria-selected", String(provider.id === selectedProvider));
    button.tabIndex = provider.id === selectedProvider ? 0 : -1;
    const container = provider.enabled === false ? disabled : enabled;
    if (!Array.from(container.children).includes(button)) container.append(button);
  }
  element("source-enabled-empty").hidden = providers.some(provider => provider.enabled !== false);
  element("connection-disabled-sources").hidden = !providers.some(provider => provider.enabled === false);
  const hasSource = ids.has(selectedProvider);
  const canReadCatalog = providerEnabled(selectedProvider);
  element("upstream-models").hidden = !canReadCatalog;
  element("source-disabled-catalog").hidden = !hasSource || canReadCatalog;
  if (hasSource) element("source-account-panel").setAttribute("aria-labelledby", `model-provider-${selectedProvider}`);
  else element("source-account-panel").removeAttribute("aria-labelledby");
}

function catalogProvider() {
  return element("source-provider").closest('[data-view="codex"]')?.hidden === false ? element("source-provider").value : providerEnabled(selectedProvider) ? selectedProvider : "";
}
function refreshCatalog({ force = false } = {}) {
  const entry = dashboardRefresh.state("models");
  if (entry.attemptVariant && entry.attemptVariant !== catalogProvider()) dashboardRefresh.invalidate("models", { clear: true });
  return dashboardRefresh.refresh("models", { force });
}
async function readModelCatalog(provider) {
  const data = await refreshCatalog();
  const entry = dashboardRefresh.state("models");
  if (entry.attemptVariant === provider && entry.error) throw entry.error;
  if (!data || data.provider !== provider) throw new Error("Model list unavailable");
  return data;
}
async function loadModels() { return refreshCatalog({ force: true }); }

function catalogReadDetails(data) {
  const read = data?.catalog_read;if (!read) return;
  text("models-note", "catalog_read_summary", { origin: phrase(read.source === "network" ? "catalog_read_network" : "catalog_read_cache"),
    total: number(read.total), claude: number(read.claude), gpt: number(read.gpt), time: time(read.checked_at) });
  const fields = element("model-check-fields");fields.replaceChildren();element("model-check-details").hidden = false;
  for (const [key, value] of [["source", data.upstream_host], ["source_check_time", time(read.checked_at)], ["http_status", read.http_status],
    ["catalog_local_cache", phrase(read.local_cache_used ? "catalog_cache_used" : "catalog_cache_unused")],
    ["catalog_http_cache", read.http_revalidation_requested ? phrase("catalog_revalidation_requested") : null], ["catalog_filtered", read.filtered],
    ["catalog_response_age", read.response_age_seconds], ["upstream_request_id", read.request_id], ["catalog_correlation", read.client_correlation_id]]) {
    if (value === null || value === undefined || value === "") continue;
    const term = document.createElement("dt"), detail = document.createElement("dd");localize(term, key);
    if (value && typeof value === "object" && typeof value.key === "string") localize(detail, value);
    else detail.textContent = String(value);
    fields.append(term, detail);
  }
}
const catalogClientName = id => ({ codex: "Codex App", claude_app: "Claude App", claude_code: "Claude Code", antigravity: "Antigravity" })[id] || id;
function fillCatalogModelDetails(model, fields) {
  const append = (label, value, translated, client) => {
    const field = document.createElement("div"), term = document.createElement("dt"), detail = document.createElement("dd");
    if (client) term.textContent = catalogClientName(label);else localize(term, label);
    if (translated) localize(detail, value);else detail.textContent = value;
    field.append(term, detail);fields.append(field);
  };
  for (const [key, value, translated] of [["model_id", model.id], ["vendor", model.vendor && model.vendor !== "Unknown" ? model.vendor : "cap_unknown", !model.vendor || model.vendor === "Unknown"],
    ["model_owner", model.owned_by], ["api", model.endpoints.join(" / ") || "—"], ["reasoning", model.reasoning_efforts?.join(" / ") || "—"],
    ["state", model.preview ? "preview" : model.state || "listed", true], ["model_window", number(model.context_window)]]) {
    if (value !== undefined) append(key, value, translated);
  }
  for (const item of model.client_visibility || []) if (item.reason) append(item.client, "visibility_" + item.reason, true, true);
}
function applyModels(data, { changed }) {
  modelSnapshots.set(data.provider || selectedProvider, data);
  if (changed) void globalThis.ccdxConnections?.load?.();
  if (data.provider && data.provider !== selectedProvider) return;
  if (changed) {
    const body = element("live-models-body");
    const sameProvider = body.dataset.provider === selectedProvider;
    const expanded = new Set(sameProvider ? [...body.querySelectorAll(".model-detail-toggle[aria-expanded=true]")].map(node => node.dataset.model) : []);
    const focused = sameProvider ? document.activeElement?.closest?.(".model-detail-toggle")?.dataset.model : null;
    body.dataset.provider = selectedProvider;
    body.replaceChildren();
    for (const [index, model] of data.models.entries()) {
      const clients = (model.clients || []).map(catalogClientName).join(" / ") || "—";
      const row = tableRow([model.display_name || model.id, clients, ""]);row.children[0].className = "model-name";
      row.className = "model-catalog-row";
      row.children[0].id = "model-catalog-name-" + index;
      if (model.kind === "image") { const badge = document.createElement("span");badge.className = "model-maker";localize(badge, "image_purpose");row.children[0].append(badge); }
      if (model.vendor && model.vendor !== "Unknown") { const maker = document.createElement("span");maker.className = "model-maker";maker.textContent = model.vendor;row.children[0].append(maker); }
      const detailRow = document.createElement("tr"), detailCell = document.createElement("td"), fields = document.createElement("dl");
      detailRow.id = "model-catalog-detail-" + index;
      detailRow.className = "model-catalog-detail-row";
      detailCell.colSpan = 3;detailCell.className = "request-detail-cell";fields.className = "request-detail-fields";
      detailCell.append(fields);detailRow.append(detailCell);
      const toggle = document.createElement("button");
      toggle.type = "button";toggle.className = "model-detail-toggle";toggle.dataset.model = model.id;
      toggle.id = "model-catalog-toggle-" + index;
      toggle.setAttribute("aria-labelledby", toggle.id + " " + row.children[0].id);
      toggle.setAttribute("aria-controls", detailRow.id);localize(toggle, "model_details");
      const show = open => {
        if (open && !fields.children.length) fillCatalogModelDetails(model, fields);
        detailRow.hidden = !open;toggle.setAttribute("aria-expanded", String(open));
      };
      show(expanded.has(model.id));
      toggle.addEventListener("click", () => show(detailRow.hidden));
      row.children[2].append(toggle);body.append(row, detailRow);
      if (focused === model.id) toggle.focus({ preventScroll: true });
    }
    if (!data.models.length) emptyTable("live-models-body", 3, "no_models_advertised");
  }
  text("models-note", "selectable_selectable_advertised_advertised_host_time", { selectable: number(data.selectable), advertised: number(data.advertised), host: data.upstream_host, time: data.checked_at ? time(data.checked_at) : phrase("unknown") });
}

async function loadUsage() { return dashboardRefresh.refresh("usage", { force: true }); }

async function readDashboard(url, { signal, timeout = 15000, source } = {}) {
  const response = await fetch(url, { cache: "no-store", headers: { "X-CCDX-Dashboard": "1", Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  const data = await response.json();
  if (!response.ok || (source && !(Array.isArray(source) ? source : [source]).includes(data.source))) {
    throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { diagnostic: data.diagnostic });
  }
  return data;
}

function refreshTime(target, state) {
  const updated = state.updatedAt === null ? null : time(state.updatedAt);
  if (state.error) localize(target, updated ? "update_failed_last_time" : "update_failed", { time: updated });
  else if (updated) localize(target, "updated_time", { time: updated });
}

const timestamps = new Map();
for (const [key, ids] of [["auth", ["account-authorization", "client-features", "claude-connections"]], ["status", ["source-requests", "request-context", "recent-failures", "runtime-resources", "additional-capabilities", "codex-performance", "claude-performance", "runtime-diagnostics"]], ["models", ["upstream-models"]], ["usage", ["model-usage"]], ["animation", ["animation-settings"]]]) {
  timestamps.set(key, ids.map(id => {
    const node = document.createElement("p");
    node.className = "refresh-time";
    element(id).append(node);
    return node;
  }));
}

const updateView = globalThis.ccdxViewBoundary.create("version-updates", () => globalThis.ccdxDashboardUpdates.create(viewHelpers), ["render", "state"], "updates");
function statusState(state) {
  if (!liveActivity.current && (state.error || !state.value)) globalThis.ccdxDashboardActivity?.unavailable();
  if (!liveActivity.current && (state.error || !state.value) && statusResourceKey() === "status") { globalThis.ccdxDashboardFlow?.unavailable();globalThis.ccdxToolActivity?.unavailable(); }
  text("connection", state.pending && !state.value ? "reading" : state.error ? "unavailable_eb0be" : "service_reachable");
  element("connection").className = `badge ${state.pending ? "neutral" : state.error ? "bad" : "good"}`;
  globalThis.ccdxIcons?.set(element("connection"), state.pending && !state.value ? "reading" : state.error ? "unavailable_eb0be" : "service_reachable",
    state.pending && !state.value ? "progress" : state.error ? "failed" : "ok");
  if (state.error) refreshTime(element("updated"), state);
  for (const node of timestamps.get("status")) refreshTime(node, state);
}
const dashboardRefresh = globalThis.ccdxRefresh.createController({
  visible: () => document.visibilityState === "visible",
  onState: ({ pendingKeys }) => {
    // Account and release reads must not block normal dashboard refreshes.
    const busy = pendingKeys.some(key => key !== "auth" && key !== "updates");
    element("refresh").disabled = busy;
    element("refresh").setAttribute("aria-busy", String(busy));
  },
  resources: {
    context: {
      visible: () => globalThis.ccdxContextView?.visible() === true,
      load: ({ signal }) => readDashboard("/_ccdx/ui/context", { signal, timeout: 5000, source: "run_context" }),
      apply: data => globalThis.ccdxContextView?.apply(data),
      state: state => globalThis.ccdxContextView?.state(state),
    },
    updates: {
      visible: () => !element("version-updates").closest("[hidden]"),
      load: ({ signal }) => readDashboard("/_ccdx/ui/updates", { signal, timeout: 20000, source: "release_status" }),
      apply: updateView.render,
      state: updateView.state,
    },
    status: {
      visible: () => statusResourceKey() === "status",
      load: async ({ signal }) => {
        const data = await readDashboard("/_ccdx/status", { signal, timeout: 5000 });
        if (data.ok !== true || data.name !== "codex-copilot-dx") throw new Error("Unexpected status response");
        return data;
      },
      apply: data => { if (statusResourceKey() === "status") { render(data);restoreLive(data); } },
      state: state => { if (statusResourceKey() === "status") statusState(state); },
    },
    "status-summary": {
      visible: () => statusResourceKey() === "status-summary",
      load: async ({ signal }) => {
        const data = await readDashboard("/_ccdx/status?scope=summary", { signal, timeout: 5000 });
        if (data.ok !== true || data.name !== "codex-copilot-dx") throw new Error("Unexpected status response");
        return data;
      },
      apply: data => { if (statusResourceKey() === "status-summary") { render(data);restoreLive(data); } },
      state: state => { if (statusResourceKey() === "status-summary") statusState(state); },
    },
    auth: {
      visible: () => true,
      load: ({ signal }) => readDashboard("/_ccdx/ui/providers", { signal, timeout: 5000, source: "provider_status" }),
      apply: applyProviders,
      state: state => {
        if (state.error) {
          if (state.value) localize(element("source-status-note"), "update_failed_last_time", { time: time(state.updatedAt) });
          else text("source-status-note", "unavailable_eb0be");
        } else element("source-status-note").textContent = "";
        for (const node of timestamps.get("auth")) refreshTime(node, state);
      },
    },
    models: {
      visible: () => providerEntries.length > 0 && (element("source-provider").closest('[data-view="codex"]')?.hidden === false || providerEnabled(selectedProvider) && !element("upstream-models").closest("[hidden]")),
      variant: catalogProvider,
      load: async ({ signal, variant }) => {
        if (!variant) throw new Error("reading_provider_catalog");
        const data = await readDashboard(`/_ccdx/ui/models/live?provider=${encodeURIComponent(variant)}`, { signal, source: ["live", "catalog", "configured"] });
        if (!Array.isArray(data.models) || data.models.some(model => !model || typeof model.id !== "string" || !Array.isArray(model.endpoints))) throw new Error("Invalid model snapshot");
        if (variant === "github" && !signal.aborted) window.dispatchEvent(new CustomEvent("ccdx:github-catalog-refreshed"));
        return { ...data, provider: variant };
      },
      project: data => [data.provider, data.models, data.selectable, data.advertised, data.upstream_host],
      apply: applyModels,
      state: state => {
        if (state.attemptVariant !== selectedProvider) return;
        element("refresh-models").disabled = Boolean(state.pending);
        text("models-state", state.pending ? "checking_live" : state.error ? "live_lookup_failed" : state.value?.catalog_read ? state.value.catalog_read.source === "network" ? "catalog_read_network" : "catalog_read_cache" : state.value?.source === "configured" ? "api_configured_models" : state.value?.source === "catalog" ? "catalog_snapshot" : "live_snapshot");
        const evidence = state.value?.provider === selectedProvider ? state.value : modelSnapshots.get(selectedProvider);
        element("model-check-details").hidden = !state.error && !evidence?.catalog_read;
        if (!state.error) catalogReadDetails(evidence);
        if (state.error) {
          const message = String(state.error.message || state.error).slice(0, 240);
          const httpError = /^Live model lookup failed \(HTTP (\d{3})\)\. Run ccdx (?:app codex )?models for details\.$/.exec(message);
          const sourceReason = /^Model catalog unavailable \/ (m365_[a-z0-9_]+)$/.exec(message);
          const diagnostic = state.error.diagnostic || {}, network = diagnostic.network, catalog = diagnostic.catalog;
          const reason = catalog ? phrase(`catalog_cause_${catalog.cause_code}`) : network ? phrase(`network_cause_${network.cause_code}`) : httpError ? phrase("live_model_lookup_failed_http_status_run_ccdx_models_for_details", { status: httpError[1] })
            : sourceReason ? phrase("source_catalog_unavailable", { code: sourceReason[1] }) : phrase(message);
          const source = providerEntries.find(entry => entry.id === selectedProvider)?.name || selectedProvider;
          const previous = modelSnapshots.get(selectedProvider);
          element("models-note").removeAttribute("data-i18n");
          element("models-note").replaceChildren();
          const summary = document.createElement("span"), kept = document.createElement("span");
          localize(summary, "source_check_failed", { source });
          localize(kept, previous?.checked_at ? "source_check_previous" : "source_check_none", { time: previous?.checked_at ? time(previous.checked_at) : "" });
          element("models-note").append(summary, document.createElement("br"), kept);
          const fields = element("model-check-fields");fields.replaceChildren();
          for (const [key, value] of [["source", source], ["source_check_time", diagnostic.checked_at], ["source_check_reason", reason],
            ["network_route_source", network ? phrase(`network_source_${network.source}`) : null],
            ["network_failure_stage", network ? phrase(`network_stage_${network.stage}`) : null],
            ["network_cause_code", network?.cause_code], ["http_status", catalog?.http_status || diagnostic.http_status], ["last_success", catalog?.last_success_at], ["upstream_request_id", catalog?.request_id]]) {
            if (value === null || value === undefined || value === "") continue;
            if (value === undefined) continue;
        const term = document.createElement("dt"), detail = document.createElement("dd");localize(term, key);
            if (value?.key) localize(detail, value.key, value.values);else detail.textContent = String(value).slice(0, 300);
            fields.append(term, detail);
          }
          if (Number.isFinite(diagnostic.retry_after_ms) && diagnostic.retry_after_ms > 0) {
            const term = document.createElement("dt"), detail = document.createElement("dd");localize(term, "retry");
            const checked = Date.parse(diagnostic.checked_at);
            if (Number.isFinite(checked)) { localize(detail, "source_retry_time", { time: time(checked + diagnostic.retry_after_ms) });fields.append(term, detail); }
          }
        }
        if (state.error && !modelSnapshots.has(selectedProvider)) emptyTable("live-models-body", 3, "no_catalog_available");
        for (const node of timestamps.get("models")) refreshTime(node, state);
      },
    },
    usage: {
      visible: () => (element("model-usage").open || element("usage-analytics").open) && !element("model-usage").closest("[hidden]"),
      variant: () => {
        const mode = (element("usage-analytics").open || Boolean(usageView.selectedDate)) ? "analytics" : "summary";
        const provider = element("usage-provider")?.value || "";
        return JSON.stringify({ mode, provider, model: element("analytics-model").value || "", days: element("analytics-range").value || "all", date: usageView.selectedDate, end: usageView.selectedEndDate, purpose: element("usage-purpose")?.value || "" });
      },
      load: async ({ variant, signal }) => {
        const { mode, provider, model, days, date, end, purpose } = JSON.parse(variant), query = new URLSearchParams();
        if (mode === "analytics") { query.set("analytics", "1");query.set("time_zone", Intl.DateTimeFormat().resolvedOptions().timeZone); }
        if (provider) query.set("provider", provider);
        if (purpose) query.set("purpose", purpose);
        if (model) query.set("model", model);
        if (date?.startsWith("<")) query.set("to", new Date(Date.parse(date.slice(1)) - 86400000).toISOString().slice(0, 10));
        else if (date) { query.set("from", date);query.set("to", end || date); }
        else if (days !== "all") query.set("days", days);
        if (date || days !== "all") query.set("time_zone", Intl.DateTimeFormat().resolvedOptions().timeZone);
        const data = await readDashboard(`/_ccdx/ui/usage${query.size ? `?${query}` : ""}`, { signal, source: "local_usage_log" });
        if (!data.total || !Array.isArray(data.rows) || (mode === "analytics" && (!Array.isArray(data.analytics?.days) || !data.analytics.days.length))) throw new Error("Invalid usage snapshot");
        return data;
      },
      apply: (data, options) => {
        usageProviders = data.provider && data.provider !== "all" ? { ...usageProviders, ...data.providers } : data.providers || {};
        syncUsageProviders();applyUsage(data, options);
      },
      state: state => {
        element("refresh-usage").disabled = Boolean(state.pending);
        if (element("usage-provider")) element("usage-provider").disabled = Boolean(state.pending);
        if (state.pending) text("usage-state", "reading_log");
        else if (state.error) {
          text("usage-state", "log_unavailable");
          if (element("usage-analytics").open) text("analytics-note", "analytics_unavailable_refresh_usage_to_retry");
          if (!state.value) emptyTable("usage-body", 7, "no_usage_summary_available");
        } else if (state.value) renderUsageState();
        for (const node of timestamps.get("usage")) refreshTime(node, state);
      },
    },
    animation: {
      visible: () => element("animation-settings").open && !element("animation-settings").closest("[hidden]") && !animationView.saving,
      variant: () => element("animation-settings").open && !animationView.framesLoaded ? "frames" : "metadata",
      project: data => [data.theme, data.source, data.disabled_by_environment, data.themes.map(theme => [theme.id, theme.label, theme.default, Boolean(theme.frames)])],
      load: ({ variant, signal }) => readDashboard(`/_ccdx/ui/animation${variant === "frames" ? "" : "?frames=0"}`, { signal, timeout: 8000 }),
      apply: applyAnimation,
      state: state => {
        if (state.error) {
          text("animation-state", "unavailable_eb0be");
          text("animation-note", String(state.error.message || state.error).slice(0, 180));
        }
        for (const node of timestamps.get("animation")) refreshTime(node, state);
      },
    },
  },
});

const autoRefreshKey = "ccdx.dashboard.autoRefresh";
let liveCompleted = null, liveConnected = false;
const liveActivity = globalThis.ccdxLive.create({
  visible: () => document.visibilityState === "visible",
  apply: data => {
    globalThis.ccdxPrivacy?.sync(data.local_privacy);
    renderActivity(data);
    const completed = JSON.stringify([data.instance_id, data.requests?.completed]);
    if (completed !== liveCompleted && globalThis.ccdxContextView?.visible()) void dashboardRefresh.refresh("context", { force: true });
    liveCompleted = completed;
  },
  tick: () => globalThis.ccdxDashboardFlow?.tick(),
  state: value => {
    const nextLive = value === "live";
    if (nextLive !== liveConnected) {
      liveConnected = nextLive;
      globalThis.dispatchEvent?.(new CustomEvent("ccdx:live-state", { detail: { live: liveConnected } }));
    }
    if (value === "live") {
      element("connection").className = "badge good";
      globalThis.ccdxIcons?.set(element("connection"), "service_reachable", "ok");
    } else {
      globalThis.ccdxDashboardActivity?.unavailable();globalThis.ccdxDashboardFlow?.unavailable();globalThis.ccdxToolActivity?.unavailable();
      if (value !== "paused") {
        element("connection").className = "badge neutral";
        globalThis.ccdxIcons?.set(element("connection"), "reading", "progress");
      }
    }
  },
});
function restoreLive(data) { if (liveActivity.current && liveActivity.current.instance_id === data.instance_id) renderActivity(liveActivity.current); }
const updateAutoRefresh = () => {
  element("auto-refresh").setAttribute("aria-pressed", String(dashboardRefresh.automatic));
  text("auto-refresh-label", dashboardRefresh.automatic ? "auto_refresh_on" : "auto_refresh_off");
};
let automatic = true;
try { automatic = localStorage.getItem(autoRefreshKey) !== "off"; } catch { /* Keep the default when browser storage is unavailable. */ }
dashboardRefresh.setAutomatic(automatic);liveActivity.setAutomatic(automatic);
updateAutoRefresh();
element("auto-refresh").addEventListener("click", () => {
  dashboardRefresh.setAutomatic(!dashboardRefresh.automatic);liveActivity.setAutomatic(dashboardRefresh.automatic);
  updateAutoRefresh();
  try { localStorage.setItem(autoRefreshKey, dashboardRefresh.automatic ? "on" : "off"); } catch { /* Keep the current choice. */ }
});
document.addEventListener("visibilitychange", () => { dashboardRefresh.visibilityChanged();liveActivity.sync(); });
window.addEventListener("pagehide", () => { dashboardRefresh.suspend();liveActivity.suspend(); stopAnimationPreview();usageView.stopMotion(); });
window.addEventListener("pageshow", () => { dashboardRefresh.resume();liveActivity.resume(); syncAnimationPreview(); });

for (const [id, key] of [["account-authorization", "auth"], ["client-features", "status"], ["request-context", "status"], ["recent-failures", "status"], ["model-usage", "usage"]]) {
  element(id).addEventListener("toggle", () => {
    if (element(id).open) {
      if (id === "request-context") renderContext();
      dashboardRefresh.refresh(key);
    }
  });
}

element("save-animation").addEventListener("click", saveAnimation);
element("check-updates").addEventListener("click", () => dashboardRefresh.refresh("updates", { force: true }));
element("animation-settings").addEventListener("toggle", () => {
  if (element("animation-settings").open) loadAnimation();
  syncAnimationPreview();
});
element("usage-analytics").addEventListener("toggle", () => {
  if (element("usage-analytics").open) usageView.revealChart();else usageView.stopMotion();
  if (element("usage-analytics").open) dashboardRefresh.refresh("usage");
});
for (const id of ["analytics-metric", "analytics-view"]) element(id).addEventListener("change", () => {
  renderAnalytics();
  if (usageView.data && usageView.selectedDate) renderUsageTable();
});
for (const id of ["analytics-model", "analytics-range"]) element(id).addEventListener("change", () => {
  if (id === "analytics-range" && usageView.selectedDate) { const range = element(id).value;selectUsageDay("", { refresh: false });element(id).value = range; }
  renderAnalytics();if (usageView.data && !usageView.data.filters) renderUsageTable();
  dashboardRefresh.invalidate("usage");void dashboardRefresh.refresh("usage", { force: true });
});
element("clear-usage-day").addEventListener("click", () => selectUsageDay(""));
element("usage-range-form")?.addEventListener("submit", event => {
  event.preventDefault();
  const start = element("usage-range-from"), end = element("usage-range-to");
  if (!start.value || !end.value) return;
  const [from, to] = [start.value, end.value].sort();
  selectUsageDay(from, { end: to });
});
element("usage-provider")?.addEventListener("change", () => { selectUsageDay("", { refresh: false });element("analytics-model").value = "";dashboardRefresh.invalidate("usage");dashboardRefresh.refresh("usage", { force: true }); });
element("refresh-models").addEventListener("click", loadModels);
element("refresh-usage").addEventListener("click", loadUsage);
for (const link of document.querySelectorAll("[data-source-link]")) link.addEventListener("click", () => {
  const id = link.dataset.sourceLink === "codex" ? providerEntries.find(provider => provider.clients?.some(client => client.id === "codex" && client.selected))?.id : link.dataset.sourceLink;
  if (providerEntries.some(provider => provider.id === id)) chooseProvider(id);
});
window.addEventListener("ccdx:context-view", () => { if (globalThis.ccdxContextView?.visible()) void dashboardRefresh.refresh("context"); });
refresh();
loadAuth();
void loadAntigravitySummary();
animateLogo();

element("usage-purpose")?.addEventListener("change", () => { dashboardRefresh.invalidate("usage");dashboardRefresh.refresh("usage", { force: true }); });
