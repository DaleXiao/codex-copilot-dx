(() => {
  const el = id => document.getElementById(id), root = el("privacy-settings");if (!root) return;
  const words = (id, key, values) => globalThis.ccdxLanguage.set(el(id), key, values);
  let state = null, pending = false, timer, pushed = 0, confirmBalanced = false, dialogMode = "strict";
  const visible = () => !root.closest("[hidden]") && document.visibilityState === "visible";
  function apply(value) {
    const previous = state?.revision;state = value;
    if (state.mode !== "strict") confirmBalanced = false;
    render();
    if (value.preferences || previous && previous !== state.revision) document.dispatchEvent(new CustomEvent("ccdx:privacy-preferences", { detail: value.preferences ? { preferences: value.preferences } : null }));
  }
  async function request(input) {
    const response = await fetch("/_ccdx/ui/privacy", { method: input ? "POST" : "GET", headers: { "X-CCDX-Dashboard": "1", ...(input ? { "Content-Type": "application/json" } : {}) }, body: input ? JSON.stringify(input) : undefined, signal: AbortSignal.timeout(20000) });
    const data = await response.json();if (!response.ok) throw Object.assign(Error(), { code: data.code });return data;
  }
  function renderDialogMode() {
    el("privacy-dialog-balanced")?.setAttribute("aria-pressed", String(dialogMode === "balanced"));
    el("privacy-dialog-strict")?.setAttribute("aria-pressed", String(dialogMode === "strict"));
    if (el("privacy-dialog-mode-hint")) words("privacy-dialog-mode-hint", dialogMode === "strict" ? "privacy_mode_strict_hint" : "privacy_mode_balanced_hint");
  }
  function render() {
    if (!state) return;
    const mode = state.mode === "balanced" ? "balanced" : "strict";
    const busy = pending || state.action_pending || ["downloading", "loading"].includes(state.state);
    const cooldownSec = state.retry_after_ms > 0 ? Math.max(1, Math.ceil(state.retry_after_ms / 1000)) : 0;
    const behindSec = state.enabled && state.state === "ready" && mode === "balanced" && state.behind_remaining_ms > 0
      ? Math.max(1, Math.ceil(state.behind_remaining_ms / 1000)) : 0;
    el("privacy-enabled").checked = state.enabled;el("privacy-enabled").disabled = pending || busy && !state.enabled;
    el("privacy-personal").checked = state.personal;el("privacy-personal").disabled = busy;
    el("privacy-options").hidden = !state.enabled || ["not_downloaded", "downloading"].includes(state.state);
    if (el("privacy-preview-box")) el("privacy-preview-box").hidden = state.state !== "ready";
    if (el("privacy-mode-balanced")) {
      el("privacy-mode-balanced").setAttribute("aria-pressed", String(mode === "balanced"));
      el("privacy-mode-balanced").disabled = busy;
    }
    if (el("privacy-mode-strict")) {
      el("privacy-mode-strict").setAttribute("aria-pressed", String(mode === "strict"));
      el("privacy-mode-strict").disabled = busy;
    }
    if (el("privacy-mode-hint")) words("privacy-mode-hint", mode === "strict" ? "privacy_mode_strict_hint" : "privacy_mode_balanced_hint");
    if (el("privacy-mode-confirm")) el("privacy-mode-confirm").hidden = !confirmBalanced || mode !== "strict";
    el("privacy-cancel").hidden = !busy;el("privacy-cancel").disabled = pending;
    el("privacy-retry").hidden = state.state !== "error" && !state.error && !cooldownSec;el("privacy-retry").disabled = pending;
    el("privacy-remove").hidden = busy || state.state === "not_downloaded";el("privacy-remove").disabled = pending;
    if (state.state === "error" && cooldownSec > 0) {
      words("privacy-status", "privacy_state_cooldown", { seconds: cooldownSec });
      el("privacy-status").hidden = false;
    } else if (behindSec > 0) {
      words("privacy-status", "privacy_state_behind", { seconds: behindSec });
      el("privacy-status").hidden = false;
    } else {
      const status = ["downloading", "loading", "error"].includes(state.state) ? state.state : state.enabled ? state.state === "ready" ? state.pending_checks ? "checking" : "ready" : "error" : state.state === "installed" || state.state === "ready" ? "installed" : "off";
      words("privacy-status", `privacy_state_${status}`, { percent: Math.min(100, Math.round((state.downloaded_bytes || 0) * 100 / Math.max(1, state.download_bytes))) });
      el("privacy-status").hidden = status === "off";
    }
    el("privacy-device").textContent = state.backend ? state.device && state.device !== state.backend ? `${state.backend} (${state.device})` : state.backend : "";
    const check = state.enabled && state.last_check?.state === "failed" ? state.last_check : null;
    if (state.enabled && cooldownSec > 0) words("privacy-error", mode === "strict" ? "privacy_cooldown_strict" : "privacy_cooldown_balanced", { seconds: cooldownSec });
    else if (state.error) words("privacy-error", state.error.includes("download") ? "privacy_download_error" : "privacy_error");
    else if (state.enabled && state.last_response?.state === "failed") words("privacy-error", "privacy_response_error", { code: state.last_response.privacy_error || "ccdx_privacy_response_invalid" });
    else if (behindSec > 0) words("privacy-error", "privacy_behind_hint");
    else if (check) words("privacy-error", check.code === "ccdx_privacy_busy" ? "privacy_busy" : check.code === "ccdx_privacy_check_timeout" && check.continuing ? "privacy_wait_timeout" : check.code === "ccdx_privacy_engine_invalid" ? "privacy_invalid_result" : "privacy_error");
    else { el("privacy-error").textContent = "";el("privacy-error").removeAttribute("data-i18n"); }
    clearTimeout(timer);
    if ((busy || cooldownSec > 0 || behindSec > 0) && visible()) timer = setTimeout(() => { if (Date.now() - pushed > 2500) void load();else render(); }, 3000);
  }
  async function load() {
    if (!visible() || pending) return;
    try { apply(await request()); } catch { words("privacy-error", "privacy_error"); }
  }
  async function act(action, extra = {}) {
    if (!state || pending) return;
    pending = true;render();let reload = false;
    try { apply(await request({ action, revision: state.revision, ...extra })); }
    catch (error) { reload = true;words("privacy-error", error.code === "ccdx_privacy_settings_changed" ? "privacy_changed" : "privacy_error"); }
    finally { pending = false;render();if (reload) await load(); }
  }
  function enable() {
    dialogMode = state?.mode === "balanced" ? "balanced" : "strict";
    renderDialogMode();
    el("privacy-dialog").showModal();
  }
  el("privacy-enabled").addEventListener("change", () => {
    if (el("privacy-enabled").checked) { el("privacy-enabled").checked = false;enable(); }
    else void act("disable");
  });
  el("privacy-personal").addEventListener("change", () => void act("personal", { personal: el("privacy-personal").checked }));
  el("privacy-mode-balanced")?.addEventListener("click", () => {
    if (!state || pending || state.mode !== "strict") return;
    confirmBalanced = true;render();
  });
  el("privacy-mode-strict")?.addEventListener("click", () => {
    if (!state || pending || state.mode === "strict") return;
    confirmBalanced = false;void act("mode", { mode: "strict" });
  });
  el("privacy-mode-confirm-cancel")?.addEventListener("click", () => { confirmBalanced = false;render(); });
  el("privacy-mode-confirm-apply")?.addEventListener("click", () => { confirmBalanced = false;void act("mode", { mode: "balanced" }); });
  el("privacy-dialog-balanced")?.addEventListener("click", () => { dialogMode = "balanced";renderDialogMode(); });
  el("privacy-dialog-strict")?.addEventListener("click", () => { dialogMode = "strict";renderDialogMode(); });
  el("privacy-dialog-cancel").addEventListener("click", () => el("privacy-dialog").close());
  el("privacy-dialog-confirm").addEventListener("click", () => { el("privacy-dialog").close();void act("enable", { mode: dialogMode }); });
  el("privacy-cancel").addEventListener("click", () => void act("disable"));
  el("privacy-retry").addEventListener("click", () => void act("enable"));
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
  globalThis.ccdxPrivacy = { sync(value) { if (!value || !visible()) return;pushed = Date.now();apply(value); } };
  void load();
})();
