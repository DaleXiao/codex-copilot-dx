(() => {
  function create({ element: el, change, localize }) {
    let saved = null, limitDirty = false, inflightDirty = false, upstreamDirty = false, codexRawDirty = false, imageSignature = "", imageApp = { status: "unknown" }, appInspectionStarted = false;
    function renderImageApp() {
      const connected = imageApp.status === "running" && imageApp.host === "connected";
      const restart = imageApp.status === "running" && (imageApp.needs_restart === true || saved?.features?.prediction?.display_pending === true);
      const action = restart ? "image_restart" : imageApp.status === "running" ? "image_focus" : imageApp.status === "stopped" ? "image_open" : "image_inspect";
      localize(el("image-open"), action);
      localize(el("prediction-open"), imageApp.status === "unsupported" ? "prediction_open" : action);
      el("image-restart-warning").hidden = !restart;
      el("prediction-restart-warning").hidden = !restart;
      localize(el("image-host-note"), imageApp.status === "stopped" ? "image_app_stopped" : imageApp.status === "multiple" ? "image_action_multiple_apps"
        : connected ? imageApp.tool_registration === "observed" ? "image_host_registered" : "image_host_connected" : "image_host_unconfirmed");
    }
    async function codexAction(operation, intent, button, { quiet = false } = {}) {
      const data = await change({ action: "codex_app", operation, intent, ...(operation === "restart" ? { confirmed: true } : {}) }, button, { quiet });
      const result = data?.last_operation?.feature === "codex_app" ? data.last_operation.result : null;
      if (!result) return;
      if (result.app) imageApp = result.app;
      if (!quiet) {
        const note = el(intent === "prediction" ? "prediction-open-note" : "image-action-note");
        note.dataset.operation = operation;note.hidden = false;
        const key = operation === "check" ? "codex_action_checked" : result.status === "opened_with_pending"
          ? result.prediction_pending && result.image_pending ? "codex_action_both_pending" : result.prediction_pending ? "codex_action_prediction_pending" : "codex_action_image_pending"
          : result.status === "already_connected" ? "codex_action_ready"
            : result.status === "opened_new_chat_required" && intent === "prediction" ? "codex_action_opened" : "image_action_" + result.status;
        localize(note, key);
      }
      renderImageApp();
    }
    async function imageAction(operation, button, { quiet = false } = {}) {
      const data = await change({ action: "image", operation, ...(operation === "restart" ? { confirmed: true } : {}) }, button);
      const result = data?.last_operation?.feature === "image" ? data.last_operation.result : null;
      if (result) {
        if (result.app) imageApp = result.app;
        if (!quiet) {
          el("image-action-note").dataset.operation = operation;
          el("image-action-note").hidden = false;
          localize(el("image-action-note"), operation === "check" ? "image_connection_" + result.connection?.state : "image_action_" + result.status);
        }
        renderImageApp();
      }
    }
    el("image-check").addEventListener("click", () => void imageAction("check", el("image-check")));
    el("image-repair").addEventListener("click", () => void imageAction("repair", el("image-repair")));
    const dockAction = (operation, button) => change({ action: "image", operation: "dock-" + operation }, button);
    el("image-dock-enabled").addEventListener("change", async () => {
      const enabled = el("image-dock-enabled").checked;
      if (enabled && !(await globalThis.ccdxConfirmAction("image_dock_enable", "image_dock_scope"))) {
        el("image-dock-enabled").checked = false;
        return;
      }
      void dockAction(enabled ? "enable" : "disable", el("image-dock-enabled"));
    });
    el("image-dock-check").addEventListener("click", () => void dockAction("status", el("image-dock-check")));
    el("image-dock-repair").addEventListener("click", () => void dockAction("repair", el("image-dock-repair")));
    const appButton = (intent, button) => {
      if (imageApp.status === "unsupported" && intent === "prediction") { void prediction("open");return; }
      const operation = imageApp.status === "running" ? imageApp.needs_restart || saved?.features?.prediction?.display_pending ? "restart" : "focus"
        : imageApp.status === "stopped" ? "open" : "check";
      void codexAction(operation, intent, button);
    };
    el("image-open").addEventListener("click", () => appButton("image", el("image-open")));
    el("additional-capabilities").addEventListener("toggle", () => {
      if (el("additional-capabilities").open) void codexAction("check", "image", el("image-check"), { quiet: true });
    });
    const prediction = operation => change({ action: "prediction", operation }, el(operation === "open" ? "prediction-open" : "prediction-continue"));
    el("setting-prediction_enabled").addEventListener("change", () => void prediction(el("setting-prediction_enabled").checked ? "enable" : "disable"));
    el("prediction-continue").addEventListener("click", () => void prediction(saved?.features?.prediction?.enabled ? "enable" : "disable"));
    el("fix-prediction").addEventListener("click", () => void prediction("repair"));
    el("prediction-open").addEventListener("click", () => appButton("prediction", el("prediction-open")));
    el("prediction-setup").addEventListener("click", () => void prediction("setup"));
    el("prediction-remove").addEventListener("click", () => { if (window.confirm(globalThis.ccdxLanguage.format("prediction_remove_confirm"))) void prediction("remove"); });
    el("decoded-limit").addEventListener("input", () => { limitDirty = true; });
    const saveLimit = async mib => {
      const data = await change({ action: "decoded_limit", mib }, el(mib === null ? "decoded-limit-default" : "decoded-limit-save"));
      if (data?.decoded_body) { limitDirty = false;render(data); }
    };
    el("decoded-limit-save").addEventListener("click", () => void saveLimit(Number(el("decoded-limit").value)));
    el("decoded-limit-default").addEventListener("click", () => void saveLimit(null));
    const inflightField = el("inflight-body-limit");
    inflightField.addEventListener("input", () => { inflightDirty = true; });
    const saveInflight = async useDefault => {
      if (inflightField.disabled) return;
      if (!useDefault && !inflightField.checkValidity()) {
        localize(el("inflight-body-limit-note"), "ccdx_inflight_limit_invalid");
        return;
      }
      const data = await change({ action: "inflight_body_limit", mib: useDefault ? null : inflightField.valueAsNumber }, el(useDefault ? "inflight-body-limit-default" : "inflight-body-limit-save"));
      if (data?.inflight_body) { inflightDirty = false;inflightField.value = data.inflight_body.bytes / 1048576;render(data); }
    };
    el("inflight-body-limit-save").addEventListener("click", () => void saveInflight(false));
    el("inflight-body-limit-default").addEventListener("click", () => void saveInflight(true));
    inflightField.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault();void saveInflight(false); }
    });
    const upstreamField = el("upstream-body-limit");
    upstreamField.addEventListener("input", () => { upstreamDirty = true; });
    const saveUpstream = async useDefault => {
      if (upstreamField.disabled) return;
      if (!useDefault && !upstreamField.checkValidity()) {
        localize(el("upstream-body-limit-note"), "ccdx_upstream_limit_invalid");
        return;
      }
      const data = await change({ action: "upstream_body_limit", mib: useDefault ? null : upstreamField.valueAsNumber }, el(useDefault ? "upstream-body-limit-default" : "upstream-body-limit-save"));
      if (data?.upstream_body) {
        upstreamDirty = false;
        upstreamField.value = Number((data.upstream_body.bytes / 1048576).toFixed(data.upstream_body.bytes % 1048576 === 0 ? 0 : 1));
        render(data);
      }
    };
    el("upstream-body-limit-save").addEventListener("click", () => void saveUpstream(false));
    el("upstream-body-limit-default").addEventListener("click", () => void saveUpstream(true));
    upstreamField.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault();void saveUpstream(false); }
    });
    const codexRawField = el("codex-raw-body-limit");
    codexRawField.addEventListener("input", () => { codexRawDirty = true; });
    const saveCodexRaw = async useDefault => {
      if (codexRawField.disabled) return;
      if (!useDefault && !codexRawField.checkValidity()) {
        localize(el("codex-raw-body-limit-note"), "ccdx_codex_raw_limit_invalid");
        return;
      }
      const data = await change({ action: "codex_raw_body_limit", mib: useDefault ? null : codexRawField.valueAsNumber }, el(useDefault ? "codex-raw-body-limit-default" : "codex-raw-body-limit-save"));
      if (data?.codex_raw_body) {
        codexRawDirty = false;
        codexRawField.value = Number((data.codex_raw_body.bytes / 1048576).toFixed(data.codex_raw_body.bytes % 1048576 === 0 ? 0 : 1));
        render(data);
      }
    };
    el("codex-raw-body-limit-save").addEventListener("click", () => void saveCodexRaw(false));
    el("codex-raw-body-limit-default").addEventListener("click", () => void saveCodexRaw(true));
    codexRawField.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault();void saveCodexRaw(false); }
    });
    el("install-update").addEventListener("click", async () => {
      if (await globalThis.ccdxConfirmAction("update_install_now", "update_install_confirm")) void change({ action: "update", confirmed: true }, el("install-update"));
    });
    function render(data, { notes = true } = {}) {
      if (!data) return;
      saved = data;
      const value = data.features?.prediction;
      el("setting-prediction_enabled").checked = value?.enabled === true;
      el("setting-prediction_enabled").disabled = !value || value.status === "unavailable";
      const pending = value?.display_pending || value?.enabled && (!value.configured || value.display?.enabled === false);
      el("prediction-continue-actions").hidden = !pending;
      el("prediction-continue").hidden = !pending;
      el("prediction-open").disabled = !value?.configured && !value?.display_pending;
      el("prediction-remove").disabled = !value?.configured;
      if (notes) {
        el("prediction-open-note").hidden = true;
        localize(el("prediction-action-note"), !value ? "feature_unavailable" : value.status === "unavailable" ? "feature_read_failed" : pending ? "prediction_quit_continue" : value.enabled && value.bridge !== "running" ? "prediction_bridge_missing" : value.enabled ? "prediction_ready" : "prediction_disabled");
      }
      el("effect-prediction_enabled").hidden = !pending;
      if (pending) localize(el("effect-prediction_enabled"), "feature_pending");
      const ccui = data.effective?.codex_ccui_enabled;
      const ccuiNote = !ccui ? "feature_unavailable" : ccui.state === "conflict" ? "codex_ccui_conflict"
        : ccui.state === "unavailable" ? "codex_ccui_unavailable" : ccui.value ? "codex_ccui_on" : "codex_ccui_off";
      el("setting-codex_ccui_enabled").checked = ccui?.value === true;
      el("setting-codex_ccui_enabled").disabled = !ccui || ccui.state === "conflict" || ccui.state === "unavailable";
      if (notes) localize(el("effect-codex_ccui_enabled"), ccuiNote);
      renderImageApp();
      const image = data.features?.image, signature = JSON.stringify(image ? { ...image, runtime: undefined, dock: undefined } : null);
      const docking = image?.dock;
      el("image-dock-controls").hidden = docking?.supported !== true;
      el("image-dock-enabled").checked = docking?.saved === true;
      el("image-dock-enabled").disabled = docking?.supported !== true;
      el("image-dock-check").disabled = docking?.supported !== true;
      el("image-dock-repair").disabled = docking?.supported !== true || !docking?.saved;
      const dockKey = docking?.state === "connected"
        ? image?.enabled === false ? "image_dock_connected_paused"
          : docking.tool_registration === "observed" ? "image_dock_registered" : "image_dock_connected"
        : docking?.state === "pending_reopen" && image?.enabled === false ? "image_dock_pending_paused"
          : "image_dock_" + (docking?.state || "unsupported");
      if (notes) localize(el("image-dock-status"), dockKey);
      if (signature !== imageSignature) {
        imageSignature = signature;
        const list = el("image-models"), focus = list.contains(document.activeElement) ? document.activeElement.value : null;
        list.replaceChildren();
        for (const model of image?.models || []) {
          const label = document.createElement("label"), name = document.createElement("span");name.textContent = model.name || model.id;
          label.className = "image-model-choice";label.dataset.model = model.id;
          if (image.models.length > 1 || image.selected_model !== model.id) {
            const radio = document.createElement("input");radio.type = "radio";radio.name = "image-model";radio.value = model.id;radio.checked = image.selected_model === model.id;
            radio.addEventListener("change", () => { if (radio.checked) void change({ action: "image", operation: "select", model: model.id }, radio); });label.append(radio);
          }
          label.append(name);list.append(label);
        }
        const note = el("image-model-note");note.hidden = image?.availability === "ready";
        if (!note.hidden) localize(note, image?.availability === "needs_github_access" ? "image_needs_github" : image?.availability === "selected_unavailable" ? "image_selected_unavailable" : "image_no_models");
        if (focus) [...list.querySelectorAll("input")].find(input => input.value === focus)?.focus();
      }
      for (const radio of el("image-models").querySelectorAll('input[name="image-model"]')) radio.checked = radio.value === image?.selected_model;
      const limit = data.decoded_body;
      if (!limitDirty && document.activeElement !== el("decoded-limit")) el("decoded-limit").value = limit?.bytes / 1048576 || 128;
      el("decoded-limit").disabled = el("decoded-limit-save").disabled = el("decoded-limit-default").disabled = !limit || limit.source === "environment";
      if (notes) localize(el("decoded-limit-note"), limit?.source === "environment" ? "controlled_by_environment" : "decoded_limit_next_start");
      const inflight = data.inflight_body;
      if (inflight && (!inflightDirty && document.activeElement !== inflightField || inflight.source === "environment")) inflightField.value = inflight.bytes / 1048576;
      inflightField.disabled = el("inflight-body-limit-save").disabled = el("inflight-body-limit-default").disabled = !inflight || inflight.source === "environment";
      if (notes) localize(el("inflight-body-limit-note"), !inflight ? "feature_unavailable" : inflight.source === "environment" ? "controlled_by_environment" : "inflight_body_limit_next_start");
      const upstream = data.upstream_body;
      if (upstream && (!upstreamDirty && document.activeElement !== upstreamField || upstream.source === "environment")) {
        upstreamField.value = Number((upstream.bytes / 1048576).toFixed(upstream.bytes % 1048576 === 0 ? 0 : 1));
      }
      upstreamField.disabled = el("upstream-body-limit-save").disabled = el("upstream-body-limit-default").disabled = !upstream || upstream.source === "environment";
      if (notes) localize(el("upstream-body-limit-note"), !upstream ? "feature_unavailable" : upstream.source === "environment" ? "controlled_by_environment" : "upstream_body_limit_immediate");
      const codexRaw = data.codex_raw_body;
      if (codexRaw && (!codexRawDirty && document.activeElement !== codexRawField || codexRaw.source === "environment")) {
        codexRawField.value = Number((codexRaw.bytes / 1048576).toFixed(codexRaw.bytes % 1048576 === 0 ? 0 : 1));
      }
      codexRawField.disabled = el("codex-raw-body-limit-save").disabled = el("codex-raw-body-limit-default").disabled = !codexRaw || codexRaw.source === "environment";
      if (notes) localize(el("codex-raw-body-limit-note"), !codexRaw ? "feature_unavailable" : codexRaw.source === "environment" ? "controlled_by_environment" : "codex_raw_body_limit_immediate");
      el("install-update").disabled = !data.manual_update?.available;
      const update = data.nightly_update;
      if (notes) localize(el("manual-update-note"), !data.manual_update?.available ? "update_external_launch" : update?.manual ? `manual_update_${update.phase}` : "update_idle_switch");
      if (!appInspectionStarted && el("prediction-open").closest('[data-view="codex"]')?.hidden === false) {
        appInspectionStarted = true;setTimeout(() => void codexAction("check", "prediction", el("prediction-open"), { quiet: true }), 0);
      }
    }
    return { render };
  }
  globalThis.ccdxDashboardFeatures = { create };
})();
