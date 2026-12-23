(() => {
  const el = id => document.getElementById(id), root = el("privacy-settings");if (!root) return;
  const words = (id, key, values) => globalThis.ccdxLanguage.set(el(id), key, values);
  const modes = ["balanced", "strict"];
  const ocrEngines = ["auto", "system", "ppocr"];
  let state = null, pending = false, timer, pushed = 0, confirmBalanced = false, confirmLegacyClear = false, dialogMode = "strict", transientError = null;
  const visible = () => !root.closest("[hidden]") && document.visibilityState === "visible";
  const savedMode = () => state?.mode === "balanced" ? "balanced" : "strict";
  const savedOcrEngine = () => ocrEngines.includes(state?.ocr_engine) ? state.ocr_engine : "auto";
  function formatBytes(value) {
    const bytes = Number.isFinite(value) && value > 0 ? value : 0;
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
    if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MiB`;
    return `${(bytes / 1073741824).toFixed(2)} GiB`;
  }
  function apply(value) {
    const previous = state?.revision;state = value;
    if (savedMode() !== "strict") confirmBalanced = false;
    if (!(Number.isFinite(state?.cache?.legacy_shared_bytes) && state.cache.legacy_shared_bytes > 0)) confirmLegacyClear = false;
    render();
    if (value.preferences || previous && previous !== state.revision) document.dispatchEvent(new CustomEvent("ccdx:privacy-preferences", { detail: value.preferences ? { preferences: value.preferences } : null }));
  }
  async function request(input) {
    const response = await fetch("/_ccdx/ui/privacy", { method: input ? "POST" : "GET", headers: { "X-CCDX-Dashboard": "1", ...(input ? { "Content-Type": "application/json" } : {}) }, body: input ? JSON.stringify(input) : undefined, signal: AbortSignal.timeout(20000) });
    const data = await response.json();if (!response.ok) throw Object.assign(Error(), { code: data.code });return data;
  }
  function renderMode(group, mode, disabled = false) {
    for (const choice of modes) {
      const input = el(`${group}-${choice}`);
      input.checked = mode === choice;
      input.disabled = disabled;
    }
    words(`${group}-hint`, `privacy_mode_${mode}_hint`);
  }
  function render() {
    if (!state) return;
    const mode = savedMode();
    const busy = pending || state.action_pending || ["downloading", "loading"].includes(state.state);
    const cooldownSec = state.retry_after_ms > 0 ? Math.max(1, Math.ceil(state.retry_after_ms / 1000)) : 0;
    const behindSec = state.enabled && state.state === "ready" && mode === "balanced" && state.behind_remaining_ms > 0
      ? Math.max(1, Math.ceil(state.behind_remaining_ms / 1000)) : 0;
    el("privacy-enabled").checked = state.enabled;el("privacy-enabled").disabled = pending || busy && !state.enabled;
    el("privacy-personal").checked = state.personal;el("privacy-personal").disabled = busy;
    el("privacy-options").hidden = !state.enabled || ["not_downloaded", "downloading"].includes(state.state);
    const ocrModel = state.ocr_model && typeof state.ocr_model === "object" ? state.ocr_model : null;
    const ocrState = ocrModel?.state || "not_downloaded";
    const ocrBusy = pending || state.ocr_action_pending || ocrState === "downloading";
    const ocrEngine = savedOcrEngine();
    const imageSupported = state.image_masking_supported !== false;
    const ppocrSupported = state.ppocr_supported !== false;
    const componentUpdating = state.component_update === "downloading";
    if (el("privacy-images-hint")) words("privacy-images-hint", ppocrSupported ? "privacy_images_hint" : "privacy_images_hint_system_only");
    const imagesToggle = el("privacy-images");
    if (imagesToggle) {
      imagesToggle.checked = Boolean(state.images);
      imagesToggle.disabled = busy || (!imageSupported && !state.images);
    }
    const imagesStatus = el("privacy-images-status");
    if (imagesStatus) {
      if (!imageSupported) {
        words("privacy-images-status", "privacy_images_platform_unsupported");
      } else if (!state.images) {
        imagesStatus.textContent = "";
        imagesStatus.removeAttribute("data-i18n");
      } else if (componentUpdating) {
        words("privacy-images-status", "privacy_images_component_downloading");
      } else if (state.component_update === "staged" && state.image_masking !== true) {
        words("privacy-images-status", "privacy_images_component_staged");
      } else if (state.image_masking !== true) {
        if (state.component_update === "error") {
          words("privacy-images-status", "privacy_images_component_error");
        } else if (state.state === "ready" && state.target_component_release && state.component_release === state.target_component_release) {
          words("privacy-images-status", "privacy_images_capability_missing");
        } else if (state.state === "ready") {
          words("privacy-images-status", "privacy_images_upgrade_required");
        } else {
          imagesStatus.textContent = "";
          imagesStatus.removeAttribute("data-i18n");
        }
      } else if (ppocrSupported && (ocrEngine === "ppocr" || (ocrEngine === "auto" && ocrState === "installed"))) {
        words("privacy-images-status", ocrState === "installed" ? "privacy_images_status_ppocr" : "privacy_images_status_missing");
      } else if (state.system_ocr) {
        const label = state.system_ocr === "vision" || state.system_ocr === "apple-vision" ? "Apple Vision" : state.system_ocr === "winocr" ? "Windows OCR" : state.system_ocr;
        words("privacy-images-status", "privacy_images_status_system", { engine: label });
      } else {
        words("privacy-images-status", "privacy_images_status_no_system");
      }
    }
    const ocrControls = el("privacy-ocr-controls");
    if (ocrControls) {
      ocrControls.hidden = !state.images || !imageSupported;
      const engineRow = el("privacy-ocr-engine-row");
      if (engineRow) engineRow.hidden = !ppocrSupported;
      for (const choice of ocrEngines) {
        const input = el(`privacy-ocr-engine-${choice}`);
        if (!input) continue;
        input.checked = ocrEngine === choice;
        input.disabled = busy || ocrBusy || !ppocrSupported || (choice === "ppocr" && ocrState !== "installed" && ocrEngine !== "ppocr");
      }
      if (el("privacy-ocr-engine-hint")) words("privacy-ocr-engine-hint", ppocrSupported ? `privacy_ocr_engine_${ocrEngine}_hint` : "privacy_ocr_engine_vision_only_hint");
      const componentUpgrade = el("privacy-component-upgrade"), ocrDownload = el("privacy-ocr-download"), ocrCancel = el("privacy-ocr-cancel"), ocrRemove = el("privacy-ocr-remove"), ocrModelStatus = el("privacy-ocr-model-status");
      if (componentUpgrade) {
        const needsComponentUpgrade = imageSupported && Boolean(state.images) && state.state === "ready" && state.image_masking !== true
          && !componentUpdating && (!state.target_component_release || state.component_release !== state.target_component_release || state.component_update === "error");
        componentUpgrade.hidden = !needsComponentUpgrade;
        componentUpgrade.disabled = busy || ocrBusy;
      }
      if (ocrDownload) {
        ocrDownload.hidden = !ppocrSupported || !ocrModel || ocrState === "installed" || ocrState === "downloading";
        ocrDownload.disabled = busy || ocrBusy;
      }
      if (ocrCancel) {
        ocrCancel.hidden = !ocrModel || ocrState !== "downloading";
        ocrCancel.disabled = pending;
      }
      if (ocrRemove) {
        ocrRemove.hidden = !ocrModel || ocrState !== "installed";
        ocrRemove.disabled = busy || ocrBusy;
      }
      if (ocrModelStatus) {
        if (!ocrModel || (!ppocrSupported && ocrState !== "installed" && ocrState !== "downloading")) {
          ocrModelStatus.textContent = "";
          ocrModelStatus.removeAttribute("data-i18n");
        } else if (ocrState === "downloading") {
          const percent = Math.min(100, Math.round((ocrModel.downloaded_bytes || 0) * 100 / Math.max(1, ocrModel.download_bytes)));
          words("privacy-ocr-model-status", "privacy_ocr_model_downloading", { percent });
        } else if (ocrState === "installed") {
          words("privacy-ocr-model-status", ppocrSupported ? "privacy_ocr_model_installed" : "privacy_ocr_model_unused_mac", { size: formatBytes(ocrModel.download_bytes) });
        } else if (ocrState === "error") {
          words("privacy-ocr-model-status", "privacy_ocr_model_error");
        } else {
          words("privacy-ocr-model-status", "privacy_ocr_model_optional", { size: formatBytes(ocrModel.download_bytes) });
        }
      }
    }
    if (el("privacy-preview-box")) el("privacy-preview-box").hidden = state.state !== "ready";
    renderMode("privacy-mode", mode, busy);
    if (el("privacy-mode-confirm")) el("privacy-mode-confirm").hidden = !confirmBalanced || mode !== "strict";
    el("privacy-cancel").hidden = !busy;el("privacy-cancel").disabled = pending;
    el("privacy-retry").hidden = state.state !== "error" && !state.error && !cooldownSec;el("privacy-retry").disabled = pending;
    el("privacy-remove").hidden = busy || state.state === "not_downloaded";el("privacy-remove").disabled = pending;
    const clearCacheButton = el("privacy-clear-cache"), cacheSize = el("privacy-cache-size"), legacyCacheNote = el("privacy-legacy-cache-note");
    const legacyCacheActions = el("privacy-legacy-cache-actions"), clearLegacyButton = el("privacy-clear-legacy-cache"), legacyConfirm = el("privacy-legacy-cache-confirm");
    if (clearCacheButton || cacheSize || legacyCacheNote || clearLegacyButton || legacyConfirm) {
      const cache = state.cache;
      const totalBytes = Number.isFinite(cache?.total_bytes) && cache.total_bytes > 0 ? cache.total_bytes : 0;
      const diskBytes = Number.isFinite(cache?.disk_bytes) && cache.disk_bytes > 0 ? cache.disk_bytes : 0;
      const memoryBytes = Number.isFinite(cache?.memory_bytes) && cache.memory_bytes > 0 ? cache.memory_bytes : 0;
      const legacySharedBytes = Number.isFinite(cache?.legacy_shared_bytes) && cache.legacy_shared_bytes > 0 ? cache.legacy_shared_bytes : 0;
      const legacyInstallPresent = cache?.legacy_install_present === true;
      const showCache = state.state !== "downloading" && (state.state !== "not_downloaded" || totalBytes > 0);
      const showLegacyClear = state.state !== "downloading" && legacySharedBytes > 0;
      if (cacheSize) {
        cacheSize.hidden = !showCache;
        if (showCache) {
          words("privacy-cache-size", "privacy_cache_size", { size: formatBytes(totalBytes) });
          globalThis.ccdxLanguage.set(cacheSize, "privacy_cache_breakdown", { disk: formatBytes(diskBytes), memory: formatBytes(memoryBytes) }, "title");
        }
      }
      if (clearCacheButton) {
        clearCacheButton.hidden = !showCache;
        clearCacheButton.disabled = busy || totalBytes === 0;
      }
      if (legacyCacheNote) {
        if (legacySharedBytes > 0) {
          legacyCacheNote.hidden = false;
          words("privacy-legacy-cache-note", "privacy_legacy_cache_preserved", { size: formatBytes(legacySharedBytes) });
        } else if (legacyInstallPresent && state.state === "not_downloaded") {
          legacyCacheNote.hidden = false;
          words("privacy-legacy-cache-note", "privacy_legacy_install_preserved");
        } else {
          legacyCacheNote.hidden = true;
          legacyCacheNote.textContent = "";
          legacyCacheNote.removeAttribute("data-i18n");
        }
      }
      if (legacyCacheActions) legacyCacheActions.hidden = !showLegacyClear;
      if (clearLegacyButton) {
        clearLegacyButton.hidden = !showLegacyClear;
        clearLegacyButton.disabled = busy;
      }
      if (legacyConfirm) {
        legacyConfirm.hidden = !showLegacyClear || !confirmLegacyClear;
        if (!legacyConfirm.hidden && el("privacy-legacy-cache-confirm-text")) {
          words("privacy-legacy-cache-confirm-text", "privacy_clear_legacy_cache_confirm", { size: formatBytes(legacySharedBytes) });
        }
        const cancelLegacy = el("privacy-legacy-cache-confirm-cancel"), applyLegacy = el("privacy-legacy-cache-confirm-apply");
        if (cancelLegacy) cancelLegacy.disabled = pending;
        if (applyLegacy) applyLegacy.disabled = busy;
      }
    }
    if (state.state === "error" && cooldownSec > 0) {
      words("privacy-status", "privacy_state_cooldown", { seconds: cooldownSec });
      el("privacy-status").hidden = false;
    } else if (behindSec > 0) {
      words("privacy-status", "privacy_state_behind", { seconds: behindSec });
      el("privacy-status").hidden = false;
    } else {
      const status = ["downloading", "loading", "error"].includes(state.state) ? state.state : state.action_pending && state.enabled ? "loading" : state.enabled ? state.state === "ready" ? state.pending_checks ? "checking" : "ready" : "error" : state.state === "installed" || state.state === "ready" ? "installed" : "off";
      words("privacy-status", `privacy_state_${status}`, { percent: Math.min(100, Math.round((state.downloaded_bytes || 0) * 100 / Math.max(1, state.download_bytes))) });
      el("privacy-status").hidden = status === "off";
    }
    el("privacy-device").textContent = state.backend ? state.device && state.device !== state.backend ? `${state.backend} (${state.device})` : state.backend : "";
    const check = state.enabled && state.last_check?.state === "failed" ? state.last_check : null;
    if (state.enabled && cooldownSec > 0) words("privacy-error", mode === "strict" ? "privacy_cooldown_strict" : "privacy_cooldown_balanced", { seconds: cooldownSec });
    else if (state.error) words("privacy-error", state.error === "ccdx_privacy_shared_cache_busy" ? "privacy_shared_cache_busy" : state.error.includes("download") ? "privacy_download_error" : "privacy_error");
    else if (state.enabled && state.last_response?.state === "failed") words("privacy-error", "privacy_response_error", { code: state.last_response.privacy_error || "ccdx_privacy_response_invalid" });
    else if (behindSec > 0) words("privacy-error", "privacy_behind_hint");
    else if (check) words("privacy-error", check.code === "ccdx_privacy_busy" ? "privacy_busy"
      : check.code === "ccdx_privacy_check_timeout" && check.continuing ? "privacy_wait_timeout"
      : check.code === "ccdx_privacy_engine_invalid" ? "privacy_invalid_result"
      : check.code === "ccdx_privacy_image_unread" ? "privacy_image_unread"
      : check.code === "ccdx_privacy_ocr_model_missing" ? "privacy_ocr_model_missing"
      : check.code === "ccdx_privacy_image_component_upgrade_required" ? "privacy_image_component_upgrade_required"
      : check.code === "ccdx_privacy_image_platform_unsupported" ? "privacy_image_platform_unsupported"
      : "privacy_error");
    else if (transientError) words("privacy-error", transientError);
    else { el("privacy-error").textContent = "";el("privacy-error").removeAttribute("data-i18n"); }
    clearTimeout(timer);
    if ((busy || ocrBusy || componentUpdating || cooldownSec > 0 || behindSec > 0) && visible()) timer = setTimeout(() => { if (Date.now() - pushed > 2500) void load();else render(); }, 3000);
  }
  async function load({ preserveError = false } = {}) {
    if (!visible() || pending) return;
    if (!preserveError) transientError = null;
    try { apply(await request()); } catch { words("privacy-error", "privacy_error"); }
  }
  async function act(action, extra = {}) {
    if (!state || pending) return;
    transientError = null;
    pending = true;render();let reload = false;
    try { apply(await request({ action, revision: state.revision, ...extra })); }
    catch (error) {
      reload = true;
      transientError = error.code === "ccdx_privacy_settings_changed"
        ? "privacy_changed"
        : error.code === "ccdx_privacy_shared_cache_busy"
          ? "privacy_shared_cache_busy"
          : error.code === "ccdx_privacy_image_platform_unsupported"
            ? "privacy_image_platform_unsupported"
            : error.code === "ccdx_privacy_ocr_platform_unsupported"
              ? "privacy_ocr_platform_unsupported"
              : error.code === "ccdx_privacy_busy" && (action === "clear_cache" || action === "clear_legacy_cache")
              ? "privacy_clear_cache_busy"
              : error.code === "ccdx_privacy_busy"
                ? "privacy_busy"
                : "privacy_error";
    }
    finally { pending = false;render();if (reload) await load({ preserveError: true }); }
  }
  function enable() {
    dialogMode = savedMode();
    renderMode("privacy-dialog-mode", dialogMode);
    el("privacy-dialog").showModal();
  }
  el("privacy-enabled").addEventListener("change", () => {
    if (el("privacy-enabled").checked) { el("privacy-enabled").checked = false;enable(); }
    else void act("disable");
  });
  el("privacy-personal").addEventListener("change", () => void act("personal", { personal: el("privacy-personal").checked }));
  el("privacy-images")?.addEventListener("change", () => void act("images", { images: el("privacy-images").checked }));
  for (const choice of ocrEngines) {
    const input = el(`privacy-ocr-engine-${choice}`);
    input?.addEventListener("change", () => {
      if (!state || input.disabled || !input.checked || savedOcrEngine() === choice) return;
      void act("ocr_engine", { ocr_engine: choice });
    });
  }
  el("privacy-component-upgrade")?.addEventListener("click", () => void act("upgrade_component"));
  el("privacy-ocr-download")?.addEventListener("click", () => void act("ocr_download"));
  el("privacy-ocr-cancel")?.addEventListener("click", () => void act("ocr_cancel"));
  el("privacy-ocr-remove")?.addEventListener("click", () => void act("ocr_remove"));
  for (const mode of modes) {
    const input = el(`privacy-mode-${mode}`);
    input.addEventListener("change", () => {
      if (!state || input.disabled || !input.checked || savedMode() === mode) return;
      if (mode === "balanced") {
        confirmBalanced = true;render();
        el("privacy-mode-confirm-apply").focus();
      } else {
        void changeMode(mode);
      }
    });
    el(`privacy-dialog-mode-${mode}`).addEventListener("change", () => {
      dialogMode = mode;renderMode("privacy-dialog-mode", mode);
    });
  }
  async function changeMode(mode) {
    confirmBalanced = false;
    await act("mode", { mode });
    if (visible() && document.activeElement === document.body) el(`privacy-mode-${savedMode()}`).focus();
  }
  el("privacy-mode-confirm-cancel").addEventListener("click", () => {
    confirmBalanced = false;render();
    el("privacy-mode-strict").focus();
  });
  el("privacy-mode-confirm-apply").addEventListener("click", () => void changeMode("balanced"));
  el("privacy-dialog-cancel").addEventListener("click", () => el("privacy-dialog").close());
  el("privacy-dialog-confirm").addEventListener("click", () => { el("privacy-dialog").close();void act("enable", { mode: dialogMode }); });
  el("privacy-cancel").addEventListener("click", () => void act("disable"));
  el("privacy-retry").addEventListener("click", () => void act("enable"));
  el("privacy-clear-cache")?.addEventListener("click", () => void act("clear_cache"));
  el("privacy-clear-legacy-cache")?.addEventListener("click", () => {
    if (!state || pending) return;
    confirmLegacyClear = true;render();
    el("privacy-legacy-cache-confirm-apply")?.focus?.();
  });
  el("privacy-legacy-cache-confirm-cancel")?.addEventListener("click", () => {
    confirmLegacyClear = false;render();
    el("privacy-clear-legacy-cache")?.focus?.();
  });
  el("privacy-legacy-cache-confirm-apply")?.addEventListener("click", () => {
    confirmLegacyClear = false;
    void act("clear_legacy_cache", { confirm_legacy: true });
  });
  el("privacy-remove").addEventListener("click", () => void act("remove"));
  el("privacy-preview").addEventListener("click", async () => {
    const trigger = el("privacy-preview");trigger.disabled = true;el("privacy-result").hidden = true;
    try {
      const result = await request({ action: "try", text: el("privacy-text").value });
      el("privacy-result").textContent = result.text;el("privacy-result").hidden = false;
      words("privacy-preview-count", "privacy_result", { count: result.count, ms: result.elapsed_ms });
    } catch { words("privacy-preview-count", "privacy_preview_error"); }
    finally { trigger.disabled = false; }
  });
  document.addEventListener("visibilitychange", () => { clearTimeout(timer);if (visible()) void load(); });
  window.addEventListener("hashchange", () => { clearTimeout(timer);if (visible()) void load(); });
  el("refresh").addEventListener("click", () => void load());
  globalThis.ccdxPrivacy = { sync(value) { if (!value || !visible()) return;pushed = Date.now();transientError = null;apply(value); } };
  void load();
})();
