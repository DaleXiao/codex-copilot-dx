(() => {
  const el = id => document.getElementById(id), root = el("connection-sources");if (!root) return;
  const words = (node, key, args) => globalThis.ccdxLanguage.set(node, key, args), format = (key, args) => globalThis.ccdxLanguage.format(key, args);
  let data = null, editing = null, editingClient = null, disabling = null, models = [], selectedModels = new Set(), busy = false, generation = 0;
  let claudeClient = "claude_app", bindingSelection = new Set(), bindingDefault = null, bindingImageModel = null, bindingImageDirty = false, bindingDirty = false;
  let bindingEfforts = new Map();
  let memoryAction = null, memoryOrigin = null;
  let disableRevision = null;
  const drafts = new Map();let editorOrigin = null, discovery = null, desiredSource = null;
  let importSequence = 0;
  const apiForm = el("connection-api-form"), clientForm = el("connection-client-form");
  const node = (tag, text, className) => { const item = document.createElement(tag);if (text !== undefined) item.textContent = text;if (className) item.className = className;return item; };
  const source = id => data.providers.find(item => item.id === id), client = id => data.clients.find(item => item.id === id);
  const accessDrafts = new Map(), accessResults = new Map();
  const sourceLimitDrafts = new Map();
  const sourceViews = ["connection", "access", "models", "billing"];
  const sourceTabs = sourceViews.map(view => el(`source-${view}-tab`));
  const billingIndex = sourceViews.indexOf("billing"), billingTab = sourceTabs[billingIndex];
  let billingRequest = null, billingSnapshot = null;
  function renderBilling() {
    const data = billingSnapshot;
    const available = data?.status === "available";
    const limit = available && Number.isFinite(data.allowance);
    const progress = limit && Number.isFinite(data.percent_used);
    const reset = available && data.reset_at ? new Date(data.reset_at) : null;
    const locale = document.documentElement.lang || undefined;
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    const note = el("copilot-billing-note");
    const refresh = el("refresh-copilot-billing");
    refresh.disabled = Boolean(billingRequest);
    el("copilot-billing-summary").hidden = !available;
    el("copilot-billing-limit-row").hidden = !limit;
    el("copilot-billing-progress").hidden = !progress;
    el("copilot-billing-reset-row").hidden = !reset || !Number.isFinite(reset.getTime());
    if (available) {
      note.removeAttribute("data-i18n");note.textContent = "";
      words(el("copilot-billing-used"), "copilot_billing_used", { credits: number.format(data.used) });
      if (limit) el("copilot-billing-limit").textContent = number.format(data.allowance);
      if (progress) {
        el("copilot-billing-meter").value = data.percent_used;
        el("copilot-billing-percent").textContent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(data.percent_used / 100);
      }
      if (!el("copilot-billing-reset-row").hidden) el("copilot-billing-reset").textContent = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(reset);
    } else {
      words(note, billingRequest ? "reading" : data?.status === "signed_out" ? "copilot_billing_sign_in" : "copilot_billing_unavailable");
    }
  }
  function stopBilling() {
    billingRequest?.abort();
    billingRequest = null;
    billingSnapshot = null;
  }
  async function refreshBilling() {
    if (billingTab.hidden || el("source-billing-view").hidden || billingRequest) return;
    const request = new AbortController();
    billingRequest = request;
    billingSnapshot = null;
    renderBilling();
    try {
      const response = await fetch("/_ccdx/ui/copilot/billing", { headers: { "X-CCDX-Dashboard": "1" },
        cache: "no-store", signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) throw new Error();
      const snapshot = await response.json();
      if (billingRequest === request) billingSnapshot = snapshot;
    } catch { /* Show the unavailable state when this request is still current. */ }
    finally {
      if (billingRequest === request) { billingRequest = null;renderBilling(); }
    }
  }
  el("refresh-copilot-billing").addEventListener("click", () => void refreshBilling());
  function selectSourceView(index, focus = false) {
    if (sourceTabs[index].hidden) return;
    for (const [i, tab] of sourceTabs.entries()) {
      const active = i === index;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      el(`source-${sourceViews[i]}-view`).hidden = !active;
    }
    if (focus) sourceTabs[index].focus();
    if (sourceViews[index] === "models" && providerEnabled(selectedProvider)) void refreshCatalog();
    if (index === billingIndex) void refreshBilling();
    else stopBilling();
  }
  sourceTabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectSourceView(index));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const visible = sourceTabs.filter(value => !value.hidden), position = visible.indexOf(tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1
        : (position + (event.key === "ArrowRight" ? 1 : -1) + visible.length) % visible.length;
      selectSourceView(sourceTabs.indexOf(visible[next]), true);
    });
  });
  const accessForm = el("source-access-form");
  el("source-limit-maximum").addEventListener("input", event => {
    sourceLimitDrafts.set(selectedProvider, event.target.value);
    el("source-limit-save").disabled = busy || (event.target.value === "" ? null : Number(event.target.value)) === (source(selectedProvider)?.concurrency?.maximum ?? null);
  });
  el("source-limit-form").addEventListener("submit", event => {
    event.preventDefault();const id = selectedProvider, field = el("source-limit-maximum");
    if (!field.reportValidity()) return;
    void change({ operation: "source_limits", id, maximum: field.value === "" ? null : Number(field.value), impact_revision: data.source_impacts?.[id]?.revision }, () => {
      sourceLimitDrafts.delete(id);renderAccess();words(el("source-limit-note"), "api_saved");
    });
  });
  const sameAccess = (a,b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  function accessChoices(id) {
    const provider=source(id);if(!provider)return [];
    return [...data.clients.filter(c=>compatible(provider,c.id)),...(id==="github"?[{id:"antigravity",name:"Antigravity"}]:[])];
  }
  function savedAccess(id) {
    return [...data.clients.filter(c=>c.allowed.includes(id)).map(c=>c.id),...(id==="github"&&globalThis.ccdxAntigravity?.state?.enabled?["antigravity"]:[])];
  }
  function renderAccess() {
    const id=selectedProvider,provider=source(id),root=el("source-app-access");root.hidden=!provider;if(!provider)return;
    const limit = el("source-limit-maximum"), maximum = provider.concurrency?.maximum ?? null;
    if (document.activeElement !== limit || limit.dataset.source !== id) limit.value = sourceLimitDrafts.has(id) ? sourceLimitDrafts.get(id) : maximum ?? "";
    limit.dataset.source = id;limit.placeholder = format("source_concurrency_auto");
    limit.disabled = busy || !provider.enabled;el("source-limit-save").disabled = limit.disabled || (limit.value === "" ? null : Number(limit.value)) === maximum;
    const waiting=provider.enabled&&id==="github"&&!globalThis.ccdxAntigravity?.state,pending=busy||!provider.enabled||id==="github"&&Boolean(globalThis.ccdxAntigravity?.pending);
    const saved=savedAccess(id),selected=accessDrafts.get(id)||saved,dirty=!sameAccess(saved,selected),area=el("source-allowed-apps");
    const focus=area.contains(document.activeElement)?document.activeElement.value:null;
    area.replaceChildren(...(waiting?[]:accessChoices(id).map(c=>{
      const item=check("source-app",c.id,selected.includes(c.id),c.name);item.firstChild.disabled=pending;
      item.firstChild.addEventListener("change",()=>{const next=new Set(accessDrafts.get(id)||savedAccess(id));if(item.firstChild.checked)next.add(c.id);else next.delete(c.id);accessDrafts.set(id,[...next]);accessResults.delete(id);renderAccess();[...area.querySelectorAll("input")].find(input=>input.value===c.id)?.focus()});return item;
    })));
    el("source-access-save").disabled=pending||waiting||!dirty;el("source-access-cancel").disabled=pending||!dirty;
    words(el("source-access-save"),busy?"api_saving":"api_save");if(busy)el("source-access-save").setAttribute("aria-busy","true");else el("source-access-save").removeAttribute("aria-busy");
    words(el("source-access-state"),!provider.enabled?"source_enable_for_access":waiting?"reading":dirty?"cap_unsaved":"cap_saved");
    const affected=data.clients.filter(c=>!selected.includes(c.id)&&(c.source===id||c.deployments?.some(item=>item.source===id))).map(c=>c.name);
    if(id==="github"&&saved.includes("antigravity")&&!selected.includes("antigravity"))affected.push("Antigravity");
    el("source-access-warning").hidden=!provider.enabled||!affected.length;words(el("source-access-warning"),"source_apps_revoke",{apps:affected.join(" / ")});
    const result=accessResults.get(id);el("source-access-note").title=result?.detail||"";if(result)words(el("source-access-note"),result.key,result.args);else{el("source-access-note").removeAttribute("data-i18n");el("source-access-note").textContent="";}
    if(focus)[...area.querySelectorAll("input")].find(input=>input.value===focus)?.focus();
  }
  accessForm.addEventListener("submit",async event=>{
    event.preventDefault();const id=selectedProvider,wanted=accessDrafts.get(id);if(busy||!wanted)return;
    if(id==="github"&&globalThis.ccdxAntigravity?.pending)return;
    busy=true;generation++;let wrote=false,review=[],refresh=[];renderAccess();
    try{
      const allowed=wanted.filter(value=>value!=="antigravity"),before=data.clients.filter(c=>c.allowed.includes(id)).map(c=>c.id);
      if(!sameAccess(allowed,before)){data=await api({operation:"source_access",id,allowed,impact_revision:data.source_impacts[id].revision});review=data.client_review||[];refresh=data.client_refresh||[];wrote=true;}
      if(id==="github"&&globalThis.ccdxAntigravity.state.enabled!==wanted.includes("antigravity")){await globalThis.ccdxAntigravity.setEnabled(wanted.includes("antigravity"));refresh=[...refresh,"antigravity"];wrote=true;}
      accessDrafts.delete(id);
      if(review.length||refresh.length)accessResults.set(id,{key:review.length?"source_apps_review":"source_apps_reopen",args:{apps:[...new Set([...review,...refresh])].map(value=>value==="antigravity"?"Antigravity":data.clients.find(c=>c.id===value)?.name||value).join(" / ")}});else accessResults.delete(id);
      window.dispatchEvent(new CustomEvent("ccdx:connections",{detail:{imageChanged:false}}));void dashboardRefresh.refresh("auth",{force:true});void dashboardRefresh.refresh("status",{force:true});
    }catch(error){accessResults.set(id,{key:wrote?"source_apps_partial":error.message==="ccdx_connections_conflict"?"source_apps_conflict":"source_apps_failed",detail:error.message});}
    finally{busy=false;list();}
  });
  el("source-access-cancel").addEventListener("click",()=>{accessDrafts.delete(selectedProvider);accessResults.delete(selectedProvider);renderAccess()});
  const supportsClient = (protocols, id) => id === "codex" ? protocols.includes("responses") || protocols.includes("chat") : protocols.includes("messages");
  const compatible = (provider, id) => (provider.id !== "github" || id !== "claude_code") && supportsClient(provider.protocols, id);
  const selectableSource = (provider, id) => compatible(provider, id)
    && (provider.builtin || provider.models?.some(model => supportsClient(model.protocols, id)));
  const message = (key, values) => words(el("connection-note"), key, values);
  function button(key, action) { const item = node("button");item.type = "button";words(item, key);item.addEventListener("click", action);return item; }
  function check(name, value, checked, text) { const label = node("label"), input = node("input");input.type = "checkbox";input.name = name;input.value = value;input.checked = checked;label.append(input, node("span", text));return label; }
  async function api(input, signal) {
    const response = await fetch("/_ccdx/ui/connections", { method: input ? "POST" : "GET", headers: { "X-CCDX-Dashboard": "1", ...(input ? { "Content-Type": "application/json" } : {}) },
      cache: "no-store", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000), ...(input ? { body: JSON.stringify(input) } : {}) });
    const result = await response.json();if (!response.ok) throw new Error(result.error || "ccdx_connections_action_failed");
    if (input?.operation === "preview_import" && Array.isArray(result.drafts)) return result;
    if (result.source !== "connections" || !Array.isArray(result.providers) || !Array.isArray(result.clients)) throw new Error("ccdx_connections_unavailable");return result;
  }
  function panels(which = "list") {
    if (which !== "api") stopDiscovery();
    root.hidden = which !== "list";
    el("connection-editor").hidden = which !== "api";el("connection-disable-editor").hidden = which !== "disable";
    const note = el("connection-note");
    if (which === "list") el("connection-source-list").after(note);
    else el(which === "api" ? "connection-editor" : "connection-disable-editor").append(note);
    apiForm.elements.key.value = "";
  }
  function choice(options, selected, pause = true) {
    const select = node("select");if (pause) { const item = node("option");item.value = "";words(item, "api_pause");select.append(item); }
    for (const value of options) { const item = node("option", value.name);item.value = value.id;select.append(item); }select.value = selected || "";return select;
  }
  function renderSelectedSource(provider) {
    const header = el("connection-source-list");
    const bound = data.clients.some(c => c.source === provider.id || c.deployments?.some(item => item.source === provider.id));
    const signature = JSON.stringify([provider.id, provider.name, provider.enabled, provider.local_profile_saved, provider.local_profile_busy, bound]);
    if (header.dataset.sourceState !== signature) {
      header.dataset.sourceState = signature;
      const row = node("div", undefined, "connection-row source-selected"), info = node("div", undefined, "source-selected-identity");
      const title = node("h2", provider.name);
      const state = node("span");
      globalThis.ccdxIcons.set(state, provider.enabled ? "enabled" : "disabled", provider.enabled ? "ok" : "unavailable");
      const name = node("div");name.append(title, state);
      info.append(globalThis.ccdxIcons.provider(provider.id), name);
      const actions = node("div", undefined, "connection-actions");
      const activity = provider.enabled
        ? button("api_disable_source", () => disableSource(provider))
        : button(provider.id === "m365" && !provider.local_profile_saved ? "enable_service" : "api_restore",
          () => void change({ operation: "provider", id: provider.id, enabled: true }));
      activity.setAttribute("aria-label", format(provider.enabled ? "source_disable_named" : "source_enable_named", { source: provider.name }));
      actions.append(activity);
      if (!provider.enabled && (!provider.builtin || provider.id === "m365" && provider.local_profile_saved)) {
        const m365 = provider.id === "m365";
        const remove = button(m365 ? "source_remove_m365" : "api_remove_source", async () => {
          const title = m365 ? "source_remove_m365" : "api_remove_source";
          const detail = m365 ? "source_remove_m365_confirm" : "api_remove_source_confirm";
          const revision = data.source_impacts?.[provider.id]?.revision;
          if (await globalThis.ccdxConfirmAction(title, detail)) void change({
            operation: m365 ? "remove_m365" : "remove_api", id: provider.id, impact_revision: revision,
          });
        });
        remove.disabled = bound || Boolean(provider.local_profile_busy);
        if (remove.disabled) remove.title = format(bound ? "ccdx_source_in_use" : "ccdx_source_busy");
        actions.append(remove);
      }
      row.dataset.source = provider.id;
      row.append(info, actions);header.replaceChildren(row);
    }
    const showGithub = provider.id === "github" && provider.enabled;
    el("github-account").hidden = !showGithub;
    billingTab.hidden = !showGithub;
    if (!showGithub && billingTab.getAttribute("aria-selected") === "true") selectSourceView(0);
    el("m365-source-access").hidden = provider.id !== "m365" || !provider.enabled;
    el("account-authorization").hidden = !provider.enabled;
    const disabledNote = el("source-disabled-note");
    disabledNote.hidden = provider.enabled;
    if (!provider.enabled) words(disabledNote, provider.id === "m365" && !provider.local_profile_saved ? "source_local_profile_empty" : "api_provider_disabled");
      const details = el("source-api-connection");
    details.hidden = provider.builtin;
    if (provider.builtin) { details.dataset.sourceState = "";details.replaceChildren();return; }
    const detailsSignature = JSON.stringify([provider.id, provider.base_url, provider.enabled, provider.discovery]);
    if (details.dataset.sourceState === detailsSignature) return;
    details.dataset.sourceState = detailsSignature;
    const facts = node("dl", undefined, "account-summary"), endpoint = node("div");
    const term = node("dt");words(term, "api_base");endpoint.append(term, node("dd", provider.base_url));facts.append(endpoint);
    details.replaceChildren(facts);
    if (provider.enabled) {
      if (provider.discovery?.health) { const note = node("p", undefined, "hint");words(note, "source_cooling");details.append(note); }
      if (provider.discovery?.state === "stale") {
        const note = node("p", undefined, "hint");words(note, "cap_catalog_stale");note.append(" ", provider.discovery.code);details.append(note);
      }
      const actions = node("div", undefined, "section-actions");actions.append(button("api_manage", () => editApi(source(provider.id))));details.append(actions);
    }
  }
  function list() {
    if (!source(selectedProvider) && data.providers.length) {
      chooseProvider((data.providers.find(provider => provider.enabled) || data.providers[0]).id);
      return;
    }
    renderProviderTabs();
    const provider = source(selectedProvider);
    if (provider) renderSelectedSource(provider);
    const clientList = el("connection-client-list"), disabledClients = el("connection-disabled-client-list");
    clientList.replaceChildren();disabledClients.replaceChildren();
    const current = editingClient && client(editingClient);
    if (current) {
      const row = node("div", undefined, "connection-row"), title = node("strong", current.name), toggle = node("input");
      toggle.type = "checkbox";toggle.checked = current.enabled;toggle.setAttribute("role", "switch");toggle.setAttribute("aria-label", current.name);
      toggle.addEventListener("change", () => void change({ operation: "client", id: current.id, enabled: toggle.checked,
        source: toggle.checked ? current.source : null, allowed: current.allowed, ...(Array.isArray(current.deployments) ? { deployments: current.deployments, default_model: current.default_model, auto_sync: current.auto_sync } : {}) }));
      const hit = node("label", undefined, "switch-hit");hit.append(toggle);row.append(title, hit);clientList.append(row);
      if (!current.enabled) {
        const disabledRow = node("div", undefined, "connection-row");
        disabledRow.append(node("span", current.name), button("api_restore", () => void change({ operation: "client", id: current.id, enabled: true, source: null, allowed: current.allowed })));
        disabledClients.append(disabledRow);
      }
    }
    el("connection-disabled-clients").hidden = !disabledClients.children.length;
    // App pages remain reachable while disabled, so access can be restored there.
    for (const route of ["codex", "claude"]) { const link = document.querySelector(`[data-route="${route}"]`);if (link) link.hidden = false; }
    for (const link of document.querySelectorAll("[data-source-link]")) { const id = link.dataset.sourceLink;if (["m365", "github"].includes(id)) link.hidden = !source(id)?.enabled; }
    globalThis.ccdxConnectionNames = Object.fromEntries(data.providers.map(p => [p.id, p.name]));
    renderAccess();
  }
  async function load() {
    if (busy) return;const current = ++generation;
    try { const result = await api();if (current !== generation) return;data = result;mountClient();list(); }
    catch (error) { if (!data) message(error.message); }
  }
  const imageViewRevision = value => {
    const c = value?.clients.find(client => client.id === "codex"), image = c?.model_plan?.image;
    return JSON.stringify([c?.enabled, image?.selected_model, image?.selected_available, image?.models]);
  };
  async function change(input, done) {
    if (busy) return;busy = true;generation++;
    const previousImage = imageViewRevision(data);
    const trigger = ["client", "image_model"].includes(input.operation) ? clientForm.querySelector('button[type="submit"]') : input.operation === "preview_client" ? el("connection-sync-preview")
      : input.operation === "save_api" ? apiForm.querySelector('button[type="submit"]') : input.operation === "source_limits" ? el("source-limit-save") : document.activeElement;
    const oldKey = trigger?.dataset.i18n, oldText = trigger?.textContent;
    if (trigger?.tagName === "BUTTON") { trigger.setAttribute("aria-busy", "true");trigger.disabled = true;words(trigger, input.operation === "preview_client" ? "api_reading" : "api_saving"); }
    if (input.operation === "source_limits") renderAccess();
    try { if (input.operation === "save_api") await stopDiscovery();data = await api(input);if (["client", "image_model"].includes(input.operation)) { drafts.delete(input.id);if (editingClient === input.id) bindingDirty = false; }mountClient();list();done?.(data);if (!done) {
      if (input.operation === "save_api") {
        desiredSource = input.id || data.providers.find(p => !p.builtin && p.name === input.config.name)?.id;
        stopDiscovery();
      } else if (input.operation === "provider" && input.enabled) {
        desiredSource = input.id;
        if (selectedProvider === input.id && !el("source-models-view").hidden) void refreshCatalog({ force: true });
      }
      panels();let key = input.operation === "image_model" ? "api_saved" : input.operation === "save_api" ? "api_config_saved" : input.operation === "provider" ? input.enabled ? "api_provider_enabled" : "api_provider_disabled"
        : input.operation === "remove_m365" ? "source_m365_removed" : input.operation === "remove_api" ? "api_saved"
        : !input.enabled ? "api_client_disabled" : !input.source ? "api_client_enabled" : "api_saved";
      const setup = data.clients.find(c => c.id === input.id)?.setup;
      if (input.operation === "client" && ["preserved", "partially_preserved"].includes(setup)) key = "api_client_preserved";
      if (input.operation === "client" && setup === "configuration_unavailable") key = "api_client_config_failed";
      if (input.operation === "client" && setup === "not_installed") key = "api_client_not_installed";
      if (input.operation === "client" && setup === "configured") key = "sync_config_written";
      if (input.operation === "client" && setup === "manual_sync") key = "sync_manual";
      if (input.operation === "client") words(el("connection-client-note"), key);else message(key);
      if (input.operation === "save_api" && input.config.models.length) for (const c of data.clients.filter(c => c.enabled && input.allowed.includes(c.id))) {
        const link = node("a", c.name, "section-link");link.href = c.id === "codex" ? "#codex" : "#claude";link.addEventListener("click", event => { event.preventDefault();editClient(c); });el("connection-note").append(" ", link);
      }
    }if (input.operation !== "preview_client") window.dispatchEvent(new CustomEvent("ccdx:connections", { detail: { imageChanged: imageViewRevision(data) !== previousImage } }));void dashboardRefresh.refresh("auth", { force: true });void dashboardRefresh.refresh("status", { force: true }); }
    catch (error) {
      if (input.operation === "provider" && !input.enabled && error.message === "ccdx_connections_conflict") {
        try { data = await api();list();disableSource(source(input.id));message("api_impact_changed"); } catch { message(error.message); }return;
      }
      if (["client", "image_model"].includes(input.operation)) words(el("connection-client-note"), error.message);else message(error.message);return;
    }
    finally { busy = false;if (trigger?.tagName === "BUTTON") { trigger.removeAttribute("aria-busy");trigger.disabled = false;if (oldKey) words(trigger, oldKey);else trigger.textContent = oldText; }
      if (["client", "preview_client", "image_model"].includes(input.operation)) bindingRows();
      if (["source_access", "source_limits"].includes(input.operation)) renderAccess();
      if (input.operation === "save_api") words(apiForm.querySelector('button[type="submit"]'), editing ? "api_save" : "api_save_read");
    }
    return true;
  }
  const resolved = (model, protocol = model.protocols.includes("messages") ? "messages" : model.protocols[0]) => {
    const metadata = model.metadata?.deployment === source(editing)?.deployment_revision ? model.metadata : null;
    const values = { ...metadata?.values, ...metadata?.protocols?.[protocol], ...(model.context_window === undefined ? {} : { context_window: model.context_window }),
      ...(model.reasoning_efforts === undefined ? {} : { reasoning_efforts: model.reasoning_efforts }), ...(model.capabilities || {}) };
    if (values.reasoning_format && values.reasoning_format !== protocol) for (const key of Object.keys(values).filter(key => key.startsWith("reasoning"))) delete values[key];
    if (values.reasoning === false) delete values.reasoning_efforts;
    return values;
  };
  const count = value => !value ? format("cap_unknown") : value >= 1000000 ? `${Number((value / 1000000).toFixed(2))}M` : value >= 1000 ? `${Number((value / 1000).toFixed(1))}K` : String(value);
  const reasoningText = values => values.reasoning === false ? format("cap_unsupported") : values.reasoning_efforts?.length ? values.reasoning_efforts.join(" / ") : values.reasoning === true ? format("cap_supported") : format("cap_unknown");
  const searchText = values => values.web_search === undefined ? format("cap_unknown") : values.web_search.length ? values.web_search.map(protocol => protocol === "messages" ? "Messages" : protocol === "responses" ? "Responses" : "Chat").join(" / ") : format("cap_unsupported");
  function closeModelDetail() {
    const detail = el("connection-model-detail");
    const row = detail.closest(".connection-detail-row");
    detail.hidden = true;
    el("connection-models").closest("fieldset").append(detail);
    row?.remove();
    for (const button of el("connection-models").querySelectorAll("[data-model-details]")) button.setAttribute("aria-expanded", "false");
  }
  function modelDetail(model, modelRow, trigger) {
    if (trigger.getAttribute("aria-expanded") === "true") { closeModelDetail();return; }
    closeModelDetail();
    const detail = el("connection-model-detail");detail.hidden = false;detail.replaceChildren();
    const row = node("tr", undefined, "connection-detail-row"), cell = node("td");
    row.setAttribute("role", "row");
    cell.setAttribute("role", "cell");
    cell.colSpan = modelRow.children.length;
    cell.append(detail);row.append(cell);modelRow.after(row);
    trigger.setAttribute("aria-expanded", "true");
    const heading = node("div", undefined, "panel-heading");heading.append(node("h3", model.id), button("close", () => { closeModelDetail();trigger.focus(); }));detail.append(heading);
    const protocol = choice(model.protocols.map(id => ({ id, name: { messages: "Messages", responses: "Responses", chat: "Chat", gemini: "Gemini" }[id] || id })), model.protocols.includes("messages") ? "messages" : model.protocols[0], false);
    protocol.setAttribute("aria-label", format("cap_api"));detail.append(protocol);
    const status = node("p", undefined, "hint"), table = node("table"), body = node("tbody");table.append(body);detail.append(status, table);
    const maker = model.display || source(editing)?.model_display?.[model.id] || {};
    const identity = node("dl", undefined, "model-identity");
    for (const [label, value] of [["vendor", maker.publisher || maker.vendor || format("cap_unknown")], ["model_owner", maker.owned_by]]) {
      if (!value) continue;const term = node("dt");words(term, label);identity.append(term, node("dd", value));
    }
    detail.insertBefore(identity, protocol);
    const advanced = node("details"), summary = node("summary");words(summary, "cap_manual");advanced.append(summary);detail.append(advanced);
    const note = node("p", undefined, "hint");words(note, "cap_metadata_scope");advanced.append(note);
    const fields = node("div", undefined, "connection-fields");
    const numeric = ["context_window", "max_input_tokens", "max_output_tokens", "reasoning_budget_min", "reasoning_budget_max", "max_tool_definitions"];
    const flags = ["reasoning", "reasoning_required", "reasoning_adaptive", "tools", "parallel_tools", "streaming", "structured_output", "mid_conversation_system"];
    const arrays = ["reasoning_efforts", "thinking_modes", "input_modalities", "web_search", "supported_parameters"];
    for (const key of [...numeric, ...flags, ...arrays, "reasoning_format"]) {
      const label = node("label"), title = node("span");words(title, "cap_field_" + key);label.append(title);
      let input;
      if (flags.includes(key) || key === "reasoning_format") {
        input = node("select");for (const [value, text] of [["", "cap_follow_catalog"], ...(key === "reasoning_format" ? [["messages", "Messages"], ["responses", "Responses"], ["chat", "Chat"]] : [["true", "cap_supported"], ["false", "cap_unsupported"]])]) {
          const option = node("option");option.value = value;words(option, text);input.append(option);
        }
      } else { input = node("input");input.type = numeric.includes(key) ? "number" : "text";if (numeric.includes(key)) { input.min = "1";input.max = "100000000";input.step = "1"; } }
      input.dataset.capability = key;
      const manual = model.capabilities?.[key] ?? (key === "context_window" ? model.context_window : key === "reasoning_efforts" ? model.reasoning_efforts : undefined);
      input.value = manual === undefined ? "" : Array.isArray(manual) ? manual.length ? manual.join(", ") : "[]" : String(manual);
      const evidence = node("span", undefined, "hint");words(evidence, manual !== undefined ? "cap_manual" : "cap_follow_catalog");label.append(input, evidence);fields.append(label);
    }
    function showCapabilities() {
      const values = resolved(model, protocol.value), fresh = model.metadata?.deployment === source(editing)?.deployment_revision;
      words(status, fresh ? "cap_catalog_" + (model.metadata.state || "reported") : "cap_unknown");
      if (fresh && model.metadata.checked_at) {
        const checkedAt = document.createElement("time");checkedAt.className = "metadata-check-time";
        checkedAt.textContent = new Date(model.metadata.checked_at).toLocaleString();status.append(checkedAt);
      }
      body.replaceChildren();
      for (const key of ["context_window", "max_input_tokens", "max_output_tokens", "max_tool_definitions", "supported_parameters", "reasoning_efforts", "reasoning_adaptive", "tools", "input_modalities", "web_search"]) {
        const row = node("tr"), label = node("th");words(label, ({ reasoning_efforts: "cap_reasoning", input_modalities: "cap_input_types", web_search: "cap_search" })[key] || "cap_field_" + key);
        const value = values[key], text = key === "reasoning_efforts" ? reasoningText(values) : key === "web_search" ? searchText(values)
          : value === undefined ? format("cap_unknown") : typeof value === "boolean" ? format(value ? "cap_supported" : "cap_unsupported") : Array.isArray(value) ? value.join(" / ") || format("cap_unsupported") : count(value);
        row.append(label, node("td", text));body.append(row);
      }
      for (const input of fields.querySelectorAll("input[data-capability]")) { const value = values[input.dataset.capability];input.placeholder = value === undefined ? format("cap_unknown") : Array.isArray(value) ? value.join(", ") : String(value); }
    }
    protocol.addEventListener("change", showCapabilities);showCapabilities();advanced.append(fields);
    const save = button("cap_apply_details", () => {
      const override = {};
      for (const input of fields.querySelectorAll("[data-capability]")) {
        const key = input.dataset.capability, text = input.value.trim();if (!text) continue;
        override[key] = numeric.includes(key) ? Number(text) : flags.includes(key) ? text === "true" : arrays.includes(key) ? text === "[]" ? [] : text.split(/[,，]\s*/).filter(Boolean) : text;
      }
      model.capabilities = override;delete model.context_window;delete model.reasoning_efforts;modelRows();detail.hidden = true;message("cap_details_draft");
    });advanced.append(save);
  }
  function syncPreview(preview) {
    const c = client(editingClient), result = el("connection-sync-result");result.hidden = false;result.replaceChildren();
    const table = node("table"), head = node("tr");for (const key of ["model", "cap_context", "cap_current_budget", "cap_proposed_budget", "cap_reasoning", "cap_search"]) { const cell = node("th");words(cell, key);head.append(cell); }
    const thead = node("thead"), body = node("tbody");thead.append(head);table.append(thead, body);
    for (const item of c.model_plan?.available || []) if (bindingSelection.has(bindingKey(item.source, item.id))) {
      const values = item.capability?.values || {}, row = node("tr"), proposed = preview?.models.find(model => model.id === item.id && model.source === item.source);
      row.append(node("td", item.id), node("td", count(values.context_window)), node("td", count(preview?.current?.budgets?.[proposed?.public_id])),
        node("td", count(preview?.shared?.budgets?.[proposed?.public_id])), node("td", reasoningText(values)), node("td", searchText(values)));body.append(row);
    }
    const wrap = node("div", undefined, "table-wrap");wrap.append(table);result.append(wrap);
    if (preview?.image?.selected_model) { const image = node("p");image.textContent = `${format("image_model")}: ${preview.image.selected_model}`;result.append(image); }
    const note = node("p", undefined, "hint");words(note, "cap_preview_scope");result.append(note);
    const sync = preview?.shared || c.model_plan?.sync;
    if (editingClient === "claude_app" && c.model_plan?.support?.app_contract?.status === "verified") {
      const contract = node("p", undefined, "hint");words(contract, "cap_contract_checked", { version: c.model_plan.support.app_version });result.append(contract);
      if (c.capability_adoption?.state === "effort_observed") { const observation = node("p", undefined, "hint");words(observation, "cap_effort_observed", { effort: c.capability_adoption.effort });result.append(observation); }
    }
    if (c.credential_state === "encrypted_unverified") { const kept = node("p", undefined, "hint");words(kept, "client_key_encrypted_kept");result.append(kept); }
    if (sync) { const status = node("p", undefined, "hint");words(status, "cap_sync_" + sync.state);result.append(status);
      for (const limitation of sync.limitations || []) { const line = node("p", undefined, "hint");words(line, "cap_limit_" + limitation.code);if (limitation.model) line.prepend(limitation.model + ": ");result.append(line); }
    }
  }
  function modelRows() {
    closeModelDetail();
    const body = el("connection-models");body.replaceChildren();
    for (const model of models) {
      const tr = node("tr"), name = node("td"), apis = node("td"), actions = node("td"), group = node("div", undefined, "connection-checks connection-model-protocols");
      tr.setAttribute("role", "row");
      tr.dataset.model = model.id;
      const selection = check("selected-model", model.id, selectedModels.has(model.id), model.id);
      selection.firstChild.addEventListener("change", e => { if (e.target.checked) selectedModels.add(model.id);else selectedModels.delete(model.id); });name.append(selection);
      const maker = model.display || source(editing)?.model_display?.[model.id];
      if (maker?.publisher || maker?.vendor) name.append(node("span", maker.publisher || maker.vendor, "model-maker"));
      for (const [protocol, title] of Object.entries({ messages: "Messages", responses: "Responses", chat: "Chat", gemini: "Gemini" })) {
        const label = check("model-api", protocol, model.protocols.includes(protocol), title);
        label.firstChild.disabled = !apiForm.querySelector(`[name="protocol"][value="${protocol}"]`).checked;
        label.firstChild.addEventListener("change", e => {
          model.protocols = [...new Set([...model.protocols.filter(api => api !== protocol), ...(e.target.checked ? [protocol] : [])])];
          if (e.target.checked) { selectedModels.add(model.id);selection.firstChild.checked = true; }
        });group.append(label);
      }
      const capability = resolved(model);
      const context = node("td", count(capability.context_window)), reasoning = node("td", reasoningText(capability)), search = node("td", searchText(capability));
      for (const [cell, key] of [[context, "cap_context"], [reasoning, "cap_reasoning"], [search, "cap_search"]]) {
        const label = node("span", undefined, "connection-model-cell-label");
        label.setAttribute("aria-hidden", "true");
        words(label, key);
        cell.prepend(label);
      }
      for (const cell of [name, apis, context, reasoning, search, actions]) cell.setAttribute("role", "cell");
      const details = button("cap_details", () => modelDetail(model, tr, details));
      details.dataset.modelDetails = "";
      details.setAttribute("aria-expanded", "false");
      details.setAttribute("aria-controls", "connection-model-detail");
      apis.append(group);actions.append(details, button("api_remove_model", () => { models = models.filter(item => item !== model);selectedModels.delete(model.id);modelRows(); }));tr.append(name, apis, context, reasoning, search, actions);body.append(tr);
    }
  }
  function setEndpoints(base, endpoints) { for (const [api, path] of [["messages", "messages"], ["responses", "responses"], ["chat", "chat/completions"], ["gemini", "models"]]) apiForm.elements[api + "_url"].value = endpoints?.[api] || base.replace(/\/+$/, "") + "/" + path; }
  function editApi(provider) {
    stopDiscovery();editorOrigin = document.activeElement;editing = provider?.id || null;panels("api");apiForm.reset();words(el("connection-editor-title"), provider ? "api_manage" : "api_add");
    apiForm.elements.name.value = provider?.name || "";apiForm.elements.base.value = provider?.base_url || "";
    apiForm.elements.key.required = !provider;globalThis.ccdxLanguage.set(apiForm.elements.key, provider ? "api_key_keep" : "api_key_enter", {}, "placeholder");
    apiForm.elements.auth_header.value = provider?.auth_header || "x-api-key";
    apiForm.elements.key_env.value = provider?.key_env || "";keyMode();
    for (const input of apiForm.querySelectorAll('[name="protocol"]')) input.checked = provider ? Boolean(provider.endpoints?.[input.value]) : ["messages", "responses"].includes(input.value);
    setEndpoints(provider?.base_url || "", provider?.endpoints);
    el("connection-model-detail").hidden = true;
    models = structuredClone(provider?.models || []);selectedModels = new Set(models.map(model => model.id));modelRows();el("connection-manual-model").open = false;el("connection-discover").disabled = !editing;el("connection-discover-note").hidden = editing;el("connection-model-id").value = "";apiForm.elements.name.focus();
    words(apiForm.querySelector('button[type="submit"]'), provider ? "api_save" : "api_save_read");
  }
  apiForm.elements.base.addEventListener("change", () => setEndpoints(apiForm.elements.base.value));
  for (const input of apiForm.querySelectorAll('[name="protocol"]')) input.addEventListener("change", () => {
    const available = new Set([...apiForm.querySelectorAll('[name="protocol"]:checked')].map(item => item.value));
    for (const model of models) model.protocols = model.protocols.filter(api => available.has(api));modelRows();
  });
  function keyMode() { const external = Boolean(apiForm.elements.key_env.value.trim());apiForm.elements.key.disabled = external;apiForm.elements.key.required = !external && !editing;if (external) apiForm.elements.key.value = ""; }
  apiForm.elements.key_env.addEventListener("input", keyMode);
  apiForm.addEventListener("submit", e => {
    e.preventDefault();if (busy || !apiForm.reportValidity()) return;
    const chosenModels = models.filter(model => selectedModels.has(model.id)).map(({ display, ...model }) => model);
    const invalid = chosenModels.find(model => !model.protocols.length);
    if (invalid) {
      message("api_model_protocol_required", { model: invalid.id });
      [...el("connection-models").children].find(row => row.dataset.model === invalid.id)?.querySelector('input[name="model-api"]:not(:disabled)')?.focus();return;
    }
    const endpoints = Object.fromEntries([...apiForm.querySelectorAll('[name="protocol"]:checked')].map(input => [input.value, apiForm.elements[input.value + "_url"].value.trim()]));
    const key = apiForm.elements.key.value;apiForm.elements.key.value = "";
    const first = !editing;
    const input = { operation: "save_api", ...(editing ? { id: editing } : {}), key,
      config: { name: apiForm.elements.name.value.trim(), base_url: apiForm.elements.base.value.trim().replace(/\/+$/, ""), endpoints, auth_header: apiForm.elements.auth_header.value, models: chosenModels,
        ...(apiForm.elements.key_env.value.trim() ? { key_env: apiForm.elements.key_env.value.trim() } : {}) },
      allowed: data.clients.filter(c => c.allowed.includes(editing)).map(c => c.id) };
    void (async () => {
      const saved = await change(input, first ? result => { const provider = result.providers.find(p => !p.builtin && p.name === input.config.name);if (provider) editApi(provider); } : undefined);
      if (saved && first && editing) await discoverModels();
    })();
  });
  el("connection-model-add").addEventListener("click", () => {
    const id = el("connection-model-id").value.trim();if (!id || models.some(model => model.id === id) || models.length >= 500) return;
    models.push({ id, protocols: [] });selectedModels.add(id);el("connection-model-id").value = "";modelRows();
  });
  function stopDiscovery() {
    const previous = discovery;if (!previous) return;discovery = null;previous.controller.abort();
    const cancelled = api({ operation: "cancel_discovery", id: previous.id }).catch(() => {});
    el("connection-discover").disabled = !editing;el("connection-discover").removeAttribute("aria-busy");words(el("connection-discover"), "api_read_models");el("connection-discover-cancel").hidden = true;return cancelled;
  }
  el("connection-discover-cancel").addEventListener("click", () => { stopDiscovery();message("api_read_cancelled");el("connection-discover").focus(); });
  async function discoverModels() {
    if (discovery || !editing) return;
    const read = { id: editing, controller: new AbortController() };discovery = read;
    const trigger = el("connection-discover");trigger.disabled = true;trigger.setAttribute("aria-busy", "true");words(trigger, "api_reading");el("connection-discover-cancel").hidden = false;
    try {
      const result = await api({ operation: "discover", id: read.id }, read.controller.signal);if (discovery !== read || editing !== read.id) return;
      data = result;
      const known = new Map(models.map(model => [model.id, model]));for (const model of result.discovered || []) { const previous = known.get(model.id);known.set(model.id, previous ? { ...previous, ...(model.display ? { display: model.display } : {}), ...(model.metadata ? { metadata: model.metadata } : {}) } : model); }
      models = [...known.values()].slice(0, 500);modelRows();message("api_models_read");
    } catch (error) { if (discovery === read) message("api_read_failed", { code: error.message }); }
    finally { if (discovery === read) { discovery = null;trigger.disabled = false;trigger.removeAttribute("aria-busy");words(trigger, "api_read_models");el("connection-discover-cancel").hidden = true; } }
  }
  el("connection-discover").addEventListener("click", () => void discoverModels());
  function memoryMatches(item) {
    const model = client("codex")?.memory_model?.model;
    return Boolean(model && [item.id, item.model, item.route_id, item.public_id].includes(model));
  }
  function memoryRender() {
    const area = el("connection-memory-model");if (!area || !data) return;
    area.hidden = editingClient !== "codex";if (area.hidden) return;
    const c = client("codex"), dep = c.memory_model || {};
    el("connection-memory-name").textContent = dep.model || format(dep.enabled === true ? "memory_codex_default" : dep.enabled === false ? "memory_generation_off" : "memory_not_detected");
    words(el("connection-memory-basis"), dep.model ? `memory_basis_${dep.basis}` : dep.enabled === true ? "memory_default_unknown" : "");
    const selected = (c.deployments || c.model_plan?.models || []).some(memoryMatches);
    const draft = dep.model && [...bindingSelection].some(key => {
      const [source, id] = key.split("\0");return memoryMatches({ id, route_id: c.model_plan?.available?.find(x => x.source === source && x.id === id)?.route_id });
    });
    const pending = bindingDirty && Boolean(draft) !== selected;
    const label = !dep.model ? "memory_not_detected" : dep.enabled === false ? "memory_generation_off" : pending ? draft ? "memory_pending_on" : "memory_pending_off" : selected ? "memory_model_on" : "memory_model_off";
    const state = el("connection-memory-state");state.hidden = !dep.model;
    if (globalThis.ccdxIcons) globalThis.ccdxIcons.set(state, label, dep.enabled === false ? "unavailable" : !selected || pending && !draft ? "warning" : "ok");else words(state, label);
    const warning = el("connection-memory-warning");warning.hidden = !dep.model || dep.enabled === false || selected && !pending;
    words(warning, selected && pending && !draft ? "memory_pending_warning" : "memory_off_warning");
  }
  function confirmMemory(action) {
    memoryAction = action;memoryOrigin = document.activeElement;
    el("connection-memory-confirm").showModal();el("connection-memory-keep").focus();
  }
  function closeMemory(confirm) {
    const action = memoryAction;memoryAction = null;el("connection-memory-confirm").close();
    if (confirm) action?.();else if (memoryOrigin?.isConnected) memoryOrigin.focus();
  }
  el("connection-memory-keep").addEventListener("click", () => closeMemory(false));
  el("connection-memory-close").addEventListener("click", () => closeMemory(true));
  el("connection-memory-confirm").addEventListener("cancel", () => { memoryAction = null; });
  const bindingKey = (source, model) => source + "\0" + model;
  const routeId = item => item.route_id || item.public_id;
  function rememberDraft() {
    if (editingClient && bindingDirty) drafts.set(editingClient, { selection: new Set(bindingSelection), efforts: new Map(bindingEfforts), defaultModel: bindingDefault, imageModel: bindingImageModel, imageDirty: bindingImageDirty, autoSync: el("connection-auto-sync").checked });
  }
  function mountClient(force = false) {
    if (!data) return;
    const route = location.hash.slice(1), id = route === "claude" ? claudeClient : "codex";
    if (!["codex", "claude"].includes(route)) return;
    rememberDraft();
    const mount = el(route === "claude" ? "claude-model-management" : "codex-model-management");
    mount.append(el("connection-clients"), el("connection-client-editor"));
    const c = client(id);el("connection-client-editor").hidden = !c.enabled;
    if (editingClient !== id || force || !bindingDirty) {
      editingClient = id;const draft = drafts.get(id);bindingDirty = Boolean(draft);
      const selected = Array.isArray(c.deployments) ? c.deployments : (c.model_plan?.models || []).map(model => ({ source: model.source, model: model.id }));
      bindingSelection = draft ? new Set(draft.selection) : new Set(selected.map(item => bindingKey(item.source, item.model)));
      bindingEfforts = draft ? new Map(draft.efforts || []) : new Map(selected.filter(item => item.reasoning_effort !== undefined).map(item => [bindingKey(item.source, item.model), item.reasoning_effort]));
      bindingDefault = draft ? draft.defaultModel : c.default_model || c.model_plan?.models.find(model => model.public_id === c.model_plan?.default_model)?.route_id || null;
      bindingImageModel = draft?.imageDirty ? draft.imageModel : c.image_model || c.model_plan?.image?.selected_model || null;
      bindingImageDirty = draft?.imageDirty === true;
      el("connection-auto-sync").checked = draft ? draft.autoSync : c.auto_sync !== false;
      el("connection-sync-result").hidden = true;el("connection-client-note").textContent = "";
    }
    if (id === "codex" && !bindingImageDirty) bindingImageModel = c.image_model || c.model_plan?.image?.selected_model || null;
    bindingRows(document.activeElement?.name === "binding-model" ? { kind: "selection", key: document.activeElement.value } : document.activeElement?.dataset.effortBinding ? { kind: "effort", key: document.activeElement.dataset.effortBinding } : document.activeElement?.dataset.binding ? { kind: "default", key: document.activeElement.dataset.binding } : null);words(el("connection-client-title"), "cap_visible_model");list();
  }
  function bindingRows(focus) {
    memoryRender();
    el("connection-client-cancel").disabled = !bindingDirty;
    const body = el("connection-bindings"), c = client(editingClient);body.replaceChildren();
    let effortControls = 0;
    const available = c.model_plan?.available || [], availableKeys = new Set(available.map(item => bindingKey(item.source, item.id)));
    const missing = [...bindingSelection].filter(key => !availableKeys.has(key)).map(key => { const [source, id] = key.split("\0"), saved = c.model_plan?.unavailable?.find(item => item.source === source && item.id === id);return { source, id, route_id: saved?.route_id, reason: saved?.reason, unavailable: true }; });
    for (const item of [...available, ...missing]) {
      const key = bindingKey(item.source, item.id), row = node("tr"), name = node("td"), capability = item.capability?.values || {};
      const selection = check("binding-model", key, bindingSelection.has(key), item.display_name || item.id);
      selection.firstChild.addEventListener("change", event => {
        const checked = event.target.checked;
        const apply = () => {
          bindingDirty = true;if (checked) { bindingSelection.add(key);bindingDefault ||= routeId(item); }
          else { bindingSelection.delete(key);if (bindingDefault === routeId(item) || !bindingSelection.size) bindingDefault = null; }
          rememberDraft();bindingRows({ kind: "selection", key });
        };
        if (!checked && editingClient === "codex" && client("codex").memory_model?.enabled !== false && memoryMatches(item)) { event.target.checked = true;confirmMemory(apply); }
        else apply();
      });name.append(selection);
      if (editingClient === "codex" && memoryMatches(item)) { const badge = node("span", undefined, "memory-model-badge");words(badge, "memory_extract_role");name.append(badge); }
      const action = button(bindingDefault === routeId(item) && bindingSelection.has(key) ? "cap_default" : "cap_set_default", () => { bindingDirty = true;bindingSelection.add(key);bindingDefault = routeId(item);rememberDraft();bindingRows({ kind: "default", key }); });
      action.setAttribute("aria-pressed", String(bindingDefault === routeId(item) && bindingSelection.has(key)));
      action.dataset.binding = key;action.disabled = Boolean(item.unavailable);action.setAttribute("aria-label", format("model_action_label", { name: item.id, action: format(bindingDefault === routeId(item) ? "cap_default" : "cap_set_default") }));
      if (item.unavailable) { const warning = node("span", undefined, "hint binding-unavailable");words(warning, item.reason ? "visibility_" + item.reason : "cap_model_unavailable");name.append(warning); }
      const cell = node("td");cell.append(action);
      const details = [node("td", source(item.source)?.name || item.source), node("td", count(capability.context_window)), node("td", reasoningText(capability))];
      const levels = capability.reasoning === false ? [] : capability.reasoning_efforts || [];
      if (editingClient === "claude_app" && (item.effort_control === "gateway" && levels.length || bindingEfforts.has(key))) {
        const select = node("select"), follow = node("option");follow.value = "";words(follow, "cap_effort_follow");select.append(follow);
        const saved = bindingEfforts.get(key);
        if (saved && !levels.includes(saved)) { const option = node("option");option.value = saved;option.disabled = true;words(option, "cap_effort_unavailable", { effort: saved });select.append(option); }
        for (const effort of levels) { const option = node("option", effort);option.value = effort;select.append(option); }
        select.value = saved || "";select.dataset.effortBinding = key;select.setAttribute("aria-label", format("model_action_label", { name: item.display_name || item.id, action: format("cap_reasoning") }));
        select.disabled = busy || Boolean(item.unavailable) || !bindingSelection.has(key);
        select.addEventListener("change", () => { if (select.value) bindingEfforts.set(key, select.value);else bindingEfforts.delete(key);bindingDirty = true;rememberDraft();bindingRows({ kind: "effort", key }); });
        details[2].replaceChildren(select);effortControls++;
      }
      details.forEach((cell, i) => cell.dataset.label = format(["source", "cap_context", "cap_reasoning"][i]));
      row.append(name, ...details, cell);body.append(row);
    }
    if (editingClient === "codex") {
      for (const image of c.model_plan?.image?.models || []) {
        const row = node("tr"), name = node("td"), label = node("label"), radio = node("input");
        radio.type = "radio";radio.name = "binding-image-model";radio.value = image.id;radio.checked = bindingImageModel === image.id;
        radio.addEventListener("change", () => { if (radio.checked) { bindingImageModel = image.id;bindingImageDirty = true;bindingDirty = true;rememberDraft();bindingRows({ kind: "image", key: image.id }); } });
        label.append(radio, node("span", image.name || image.id));name.append(label);
        const purpose = node("td");words(purpose, "image_purpose");
        row.dataset.imageModel = image.id;row.append(name, node("td", source("github")?.name || "GitHub Copilot"), node("td", "—"), node("td", "—"), purpose);body.append(row);
      }
      if (bindingImageModel && !c.model_plan?.image?.models.some(model => model.id === bindingImageModel)) {
        const row = node("tr"), cell = node("td", bindingImageModel);cell.colSpan = 5;const warning = node("span", undefined, "hint binding-unavailable");words(warning, "image_selected_unavailable");cell.append(" ", warning);row.append(cell);body.append(row);
      }
    }
    const unavailableDefault = bindingSelection.size > 0 && !available.some(item => routeId(item) === bindingDefault && bindingSelection.has(bindingKey(item.source, item.id)));
    const warning = el("connection-default-note");warning.hidden = !unavailableDefault;words(warning, "cap_default_unavailable");
    clientForm.querySelector('button[type="submit"]').disabled = unavailableDefault || busy;
    words(el("connection-draft-state"), bindingDirty ? "cap_unsaved" : "cap_saved");
    const setup = c.setup || "not_configured", syncKey = setup === "configured" ? "sync_config_written" : setup === "manual_sync" ? "sync_manual"
      : ["preserved", "partially_preserved"].includes(setup) ? "sync_preserved" : setup === "configuration_unavailable" ? "sync_failed"
        : setup === "default_unavailable" ? "cap_default_unavailable" : "sync_not_configured";
    globalThis.ccdxIcons.set(el("connection-setup-state"), syncKey, setup === "configured" ? "ok" : ["configuration_unavailable", "default_unavailable"].includes(setup) ? "warning" : "unavailable");
    const capabilityNote = el("connection-capability-state");capabilityNote.hidden = !c.model_plan?.sync?.limitations?.some(item => item.code === "client_version_unknown");
    el("connection-effort-note").hidden = !effortControls;
    if (!capabilityNote.hidden) words(capabilityNote, "sync_capability_unverified");
    words(clientForm.querySelector('button[type="submit"]'), el("connection-auto-sync").checked ? "cap_save_sync" : "api_save");
    if (focus) { const selector = focus.kind === "selection" ? 'input[name="binding-model"]' : focus.kind === "image" ? 'input[name="binding-image-model"]' : focus.kind === "effort" ? 'select[data-effort-binding]' : 'button[data-binding]';[...body.querySelectorAll(selector)].find(input => (input.dataset.effortBinding || input.value || input.dataset.binding) === focus.key)?.focus(); }
    if (!body.children.length) { const row = node("tr"), cell = node("td");cell.colSpan = 5;words(cell, "cap_no_models");const link = node("a");link.href = "#models";words(link, "model_services");cell.append(" ", link);row.append(cell);body.append(row); }
  }
  function editClient(c) { location.hash = c.id === "codex" ? "codex" : "claude";if (c.id !== "codex") claudeClient = c.id;mountClient(true); }
  for (const segment of document.querySelectorAll("[data-claude-client]")) segment.addEventListener("click", () => {
    rememberDraft();claudeClient = segment.dataset.claudeClient;
    for (const button of document.querySelectorAll("[data-claude-client]")) {
      button.setAttribute("aria-selected", String(button === segment));button.tabIndex = button === segment ? 0 : -1;
    }
    el("claude-model-management").setAttribute("aria-labelledby", segment.id);mountClient(true);
  });
  const claudeTabs = [...document.querySelectorAll("[data-claude-client]")];
  for (const [index, tab] of claudeTabs.entries()) tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = claudeTabs[event.key === "Home" ? 0 : event.key === "End" ? claudeTabs.length - 1 : 1 - index];
    next.click();next.focus();
  });
  el("connection-auto-sync").addEventListener("change", () => { bindingDirty = true;rememberDraft();el("connection-client-cancel").disabled = false;words(el("connection-draft-state"), "cap_unsaved");words(clientForm.querySelector('button[type="submit"]'), el("connection-auto-sync").checked ? "cap_save_sync" : "api_save"); });
  el("connection-client-cancel").addEventListener("click", () => { drafts.delete(editingClient);bindingDirty = false;mountClient(true); });
  function bindingInput(operation) {
    const c = client(editingClient);
    if (operation === "client" && editingClient === "codex" && bindingImageModel && bindingImageModel !== c.model_plan?.image?.selected_model) {
      const selected = c.deployments || c.model_plan?.models.map(model => ({ source: model.source, model: model.id })) || [];
      const keys = selected.map(item => bindingKey(item.source, item.model));
      const defaultModel = c.default_model || c.model_plan?.models.find(model => model.public_id === c.model_plan?.default_model)?.route_id || null;
      if (keys.length === bindingSelection.size && keys.every(key => bindingSelection.has(key)) && defaultModel === bindingDefault && (c.auto_sync !== false) === el("connection-auto-sync").checked)
        return { operation: "image_model", id: "codex", model: bindingImageModel, client_revision: c.revision };
    }
    return { operation, id: c.id, enabled: true, allowed: c.allowed,
      deployments: [...bindingSelection].map(key => { const [source, model] = key.split("\0");return { source, model, ...(editingClient === "claude_app" && bindingEfforts.has(key) ? { reasoning_effort: bindingEfforts.get(key) } : {}) }; }),
      ...(editingClient === "codex" && bindingImageModel ? { image_model: bindingImageModel } : {}),
      default_model: bindingDefault, auto_sync: el("connection-auto-sync").checked };
  }
  clientForm.addEventListener("submit", event => { event.preventDefault();void change(bindingInput("client")); });
  el("connection-sync-preview").addEventListener("click", () => void change(bindingInput("preview_client"), result => syncPreview(result.preview)));
  function disableSource(provider, confirmed = false) {
    const c = client("codex");
    if (!confirmed && c?.enabled && c.memory_model?.enabled !== false && c.model_plan?.models.some(item => item.source === provider.id && memoryMatches(item))) {
      confirmMemory(() => disableSource(provider, true));return;
    }
    const impact = data.source_impacts?.[provider.id];
    if (!impact) { message("api_impact_unavailable");void load();return; }
    const affected = impact.clients,antigravity=provider.id==="github"&&globalThis.ccdxAntigravity?.state?.enabled;disableRevision = impact.revision;
    if (!affected.length&&!antigravity) { void change({ operation: "provider", id: provider.id, enabled: false, impact_revision: disableRevision });return; }
    disabling = provider.id;panels("disable");const area = el("connection-replacements");area.replaceChildren();
    for (const item of affected) {
      const c = client(item.id), section = node("div", undefined, "source-impact");section.append(node("strong", c.name));
      const count = node("p");words(count, "api_impact_models", { before: item.removed + item.remaining, after: item.remaining, removed: item.removed });section.append(count);
      const note = node("p", undefined, "hint");words(note, item.needs_replacement ? "api_choose_replacements" : "api_impact_default_kept");section.append(note);
      if (item.needs_replacement) { const label = node("label"), select = choice(data.providers.filter(p => p.id !== provider.id && p.enabled && c.allowed.includes(p.id) && selectableSource(p, c.id)));select.name = c.id;select.setAttribute("aria-label", c.name);label.append(select);section.append(label); }
      area.append(section);
    }
    if(antigravity){const section=node("div",undefined,"source-impact"),note=node("p",undefined,"hint");section.append(node("strong","Antigravity"));words(note,"source_antigravity_pause");section.append(note);area.append(section);}
  }
  el("connection-disable-form").addEventListener("submit", e => { e.preventDefault();void change({ operation: "provider", id: disabling, enabled: false,
    impact_revision: disableRevision,
    replacements: Object.fromEntries([...el("connection-replacements").querySelectorAll("select")].map(select => [select.name, select.value || null])) }); });
  el("connection-add").addEventListener("click", () => { if (data) editApi(); });
  function closeImport() { importSequence++;el("connection-import-preview").hidden = true;el("connection-import").focus(); }
  function importPreview(result) {
      const preview = el("connection-import-preview");preview.replaceChildren();
      const heading = node("h3");words(heading, "import_preview");preview.append(heading);
      if (result.drafts.length) { const note = node("p", undefined, "hint");words(note, "import_scope");preview.append(note); }
      if (result.discovery && !result.drafts.length) { const state = node("p");words(state, "import_discovery_" + result.discovery.state);preview.append(state); }
      if (result.discovery?.skipped) { const skipped = node("p", undefined, "hint");words(skipped, "import_discovery_skipped");preview.append(skipped); }
      if (result.discovery?.truncated) { const limit = node("p", undefined, "hint");words(limit, "import_discovery_truncated");preview.append(limit); }
      for (const draft of result.drafts) {
        const row = node("div", undefined, "connection-row"), info = node("div"), actions = node("div", undefined, "connection-actions");
        info.append(node("h3", draft.config.name), node("p", draft.config.base_url, "hint"));
        for (const warning of draft.warnings) { const text = node("p", undefined, "hint");words(text, "import_" + warning);info.append(text); }
        actions.append(button("import_review", () => {
          editApi();editorOrigin = el("connection-import");const config = draft.config;
          apiForm.elements.name.value = config.name;apiForm.elements.base.value = config.base_url;apiForm.elements.auth_header.value = config.auth_header;
          apiForm.elements.key_env.value = config.key_env || "";keyMode();
          for (const input of apiForm.querySelectorAll('[name="protocol"]')) input.checked = Boolean(config.endpoints[input.value]);
          setEndpoints(config.base_url, config.endpoints);models = structuredClone(config.models);selectedModels = new Set(models.map(model => model.id));modelRows();importSequence++;preview.hidden = true;
        }));row.append(info, actions);preview.append(row);
      }
      preview.append(button("cancel", closeImport));preview.hidden = false;
  }
  async function importTool(tool) {
    const sequence = ++importSequence, preview = el("connection-import-preview"), reading = node("p");words(reading, "reading");
    preview.replaceChildren(reading, button("cancel", closeImport));preview.hidden = false;
    try { const result = await api({ operation: "preview_import", tool });if (sequence === importSequence) importPreview(result); }
    catch (error) { if (sequence === importSequence) { preview.hidden = true;message(/^ccdx_import_/.test(error.message) ? error.message : "ccdx_import_discovery_invalid"); } }
  }
  el("connection-import").addEventListener("click", () => {
    if (!data || busy) return;importSequence++;
    const preview = el("connection-import-preview"), heading = node("h3"), actions = node("div", undefined, "section-actions");words(heading, "import_source");
    const file = button("import_file", () => el("connection-import-file").click());
    const cc = node("button", "CC Switch"), magpie = node("button", "Magpie");cc.type = magpie.type = "button";
    cc.dataset.importTool = "cc-switch";magpie.dataset.importTool = "magpie";
    cc.addEventListener("click", () => void importTool("cc-switch"));magpie.addEventListener("click", () => void importTool("magpie"));
    actions.append(file, cc, magpie, button("cancel", closeImport));preview.replaceChildren(heading, actions);preview.hidden = false;file.focus();
  });
  el("connection-import-file").addEventListener("change", async event => {
    const file = event.target.files?.[0];event.target.value = "";if (!file) return;
    const sequence = ++importSequence, preview = el("connection-import-preview");preview.hidden = true;preview.replaceChildren();
    if (file.size > 256 * 1024) { message("ccdx_import_size_invalid");return; }
    try { const result = await api({ operation: "preview_import", content: JSON.parse(await file.text()) });if (sequence === importSequence) importPreview(result); }
    catch (error) { if (sequence === importSequence) message(/^ccdx_import_/.test(error.message) ? error.message : "ccdx_import_format_invalid"); }
  });
  for (const id of ["connection-cancel", "connection-disable-cancel"]) el(id).addEventListener("click", () => { panels();(editorOrigin?.isConnected ? editorOrigin : el(`model-provider-${selectedProvider}`) || el("connection-add")).focus(); });
  el("refresh").addEventListener("click", () => { if (["#models", "#codex", "#claude"].includes(location.hash)) void load(); });
  window.addEventListener("hashchange", () => { apiForm.elements.key.value = "";mountClient();if (["#models", "#claude", "#codex"].includes(location.hash)) void load();
    if (location.hash === "#models") void refreshBilling();else stopBilling();
  });
  window.addEventListener("ccdx:choose-source", event => { if (typeof event.detail?.id === "string" && sourceDirectory().some(p => p.id === event.detail.id)) chooseProvider(event.detail.id); });
  window.addEventListener("ccdx-gemini-state", () => { if (data) list(); });
  window.addEventListener("ccdx:source-view", () => {
    const note = el("connection-note");
    note.textContent = "";
    note.removeAttribute("data-i18n");
    if (data) list();
  });
  window.addEventListener("ccdx:providers", () => { if (desiredSource && providerEntries.some(p => p.id === desiredSource)) { const id = desiredSource;desiredSource = null;chooseProvider(id); }if (data) list(); });
  new MutationObserver(() => { if (data) list();if (!el("source-billing-view").hidden) renderBilling(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  globalThis.ccdxConnections = { load, ready: load(), providers: () => data?.providers,
    updateMemory(snapshot) { const c = snapshot?.clients?.find(c => c.id === "codex");if (data && c?.memory_model) { client("codex").memory_model = c.memory_model;memoryRender(); } }, editClient: id => { if (data && client(id)) { editClient(client(id)); } } };
  for (const button of document.querySelectorAll("[data-client-access]")) button.addEventListener("click", () => globalThis.ccdxConnections.editClient(button.dataset.clientAccess));
})();
