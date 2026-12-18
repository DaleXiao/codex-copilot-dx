(() => {
  const el = id => document.getElementById(id), language = globalThis.ccdxLanguage;
  const label = (node, key, values) => language.set(node, key, values);
  const text = (id, key, values) => label(el(id), key, values);
  let account = null, pending = false, pollTimer = null, stopped = false, repairPreview = null;
  let codeCopy = null, copyGeneration = 0, accountGeneration = 0, copyState = "tools_code_copy_needed";
  const userCode = () => account?.operation?.state === "authorizing" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(account.operation.user_code || "") ? account.operation.user_code : null;
  function showCopyState() {
    el("github-copy-code").disabled = pending || !userCode();
    const node = el("github-copy-state");
    if (userCode()) { if (node.dataset.i18n !== copyState || node.textContent !== language.format(copyState)) text("github-copy-state", copyState); }
    else { node.removeAttribute("data-i18n");node.textContent = ""; }
  }
  function finishCodeCopy() { copyGeneration++;codeCopy?.reject(Error("Sign-in ended"));codeCopy = null;copyState = "tools_code_copy_needed"; }
  function copied(promise, generation, code, automatic = false) {
    return Promise.resolve(promise).then(() => {
      if (generation === copyGeneration && code === userCode()) { copyState = "tools_code_copied";showCopyState(); }return true;
    }, () => {
      if (generation === copyGeneration) { copyState = automatic ? "tools_code_copy_needed" : "tools_code_copy_failed";showCopyState(); }return false;
    });
  }
  function copyCode(automatic = false) {
    const code = userCode(), generation = copyGeneration;if (!code) return Promise.resolve(false);
    try { return copied(navigator.clipboard.writeText(code), generation, code, automatic); }
    catch { copyState = automatic ? "tools_code_copy_needed" : "tools_code_copy_failed";showCopyState();return Promise.resolve(false); }
  }
  function prepareCodeCopy() {
    finishCodeCopy();const generation = copyGeneration;
    let resolve, reject;const value = new Promise((yes, no) => { resolve = yes;reject = no; });value.catch(() => {});
    codeCopy = { resolve, reject, prepared: false, code: null };
    // Start the clipboard operation inside the original click. The code can
    // arrive later through polling without losing Safari's user activation.
    if (navigator.clipboard?.write && typeof ClipboardItem === "function") try {
      const payload = value.then(code => new Blob([code], { type: "text/plain" }));payload.catch(() => {});
      const item = new ClipboardItem({ "text/plain": payload });
      const write = navigator.clipboard.write([item]);codeCopy.prepared = true;
      void Promise.resolve(write).then(() => { if (generation === copyGeneration && codeCopy?.code && codeCopy.code === userCode()) { copyState = "tools_code_copied";showCopyState(); } }, () => {
        if (generation === copyGeneration) { copyState = "tools_code_copy_needed";showCopyState(); }
      });
    } catch { /* The explicit copy button remains available. */ }
  }
  const activeFlow = () => ["starting", "authorizing", "verifying"].includes(account?.operation?.state);
  async function api(path, body) {
    const response = await fetch(`/_ccdx/ui/${path}`, { method: body ? "POST" : "GET", cache: "no-store",
      headers: { "X-CCDX-Dashboard": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(body?.action === "compatibility" ? 600000 : 35000) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error("tools_action_failed"), { code: data.code || "tools_action_failed" });
    return data;
  }
  function status(id, key, kind, values) { globalThis.ccdxIcons.set(el(id), key, kind, values); }
  function field(list, key, value, kind) {
    const term = document.createElement("dt"), detail = document.createElement("dd");label(term, key);
    if (kind) globalThis.ccdxIcons.set(detail, value, kind);else detail.textContent = value;
    if (list.classList.contains("account-summary")) { const pair = document.createElement("div");pair.append(term, detail);list.append(pair); }else list.append(term, detail);
  }
  function syncSource() {
    const available = providerEnabled(selectedProvider);
    el("github-account").hidden = !available || selectedProvider !== "github";
    el("m365-source-access").hidden = !available || selectedProvider !== "m365";
  }
  function renderAccount(data) {
    account = data;
    const online = data.online, op = data.operation;
    const invalid = online?.reason === "github_token_invalid", failed = online?.checked && !online.ok;
    text("github-account-name", data.login || (data.saved ? "tools_saved_account" : "tools_not_signed_in"));
    status("github-account-state", invalid ? "tools_signin_invalid" : online?.ok ? "tools_verified" : data.saved ? "saved_locally" : "tools_not_signed_in",
      invalid ? "warning" : online?.ok ? "ok" : data.saved ? "unknown" : "unavailable");
    text("github-account-hint", !data.saved ? "tools_login_hint" : invalid ? "tools_saved_not_valid" : failed ? "tools_access_hint" : "tools_account_hint");
    const fields = el("github-account-fields");fields.replaceChildren();
    field(fields, "tools_saved_signin", data.saved ? "saved_locally" : "tools_not_signed_in", data.saved ? "ok" : "unavailable");
    for (const [id, key] of [["access", "tools_copilot_access"], ["models", "tools_catalog_read"]]) {
      const result = online?.stages?.[id] || "not_checked";
      field(fields, key, result === "passed" ? "tools_verified" : result === "invalid" ? "tools_signin_invalid" : result === "unavailable" ? "tools_unavailable" : "tools_not_checked",
        result === "passed" ? "ok" : result === "invalid" ? "warning" : result === "unavailable" ? "unavailable" : "unknown");
    }
    status("github-identity-detail", online?.stages?.identity === "passed" ? "tools_verified" : invalid ? "tools_signin_invalid" : "tools_not_checked",
      online?.stages?.identity === "passed" ? "ok" : invalid ? "warning" : "unknown");
    el("github-checked-at").textContent = data.checked_at ? time(data.checked_at, { date: true }) : "—";
    label(el("github-signin"), data.saved ? "tools_reauth" : "tools_login");
    el("github-signin").hidden = data.saved && !invalid;
    el("github-force-reauth").hidden = !data.saved || invalid;
    if (data.saved && !invalid && !failed) el("github-account-hint").textContent = "";
    el("github-signin").disabled = pending || activeFlow();el("github-check").disabled = pending || activeFlow() || !data.saved;
    el("github-logout").disabled = pending || activeFlow() || !data.saved;
    el("github-force-reauth").disabled = pending || activeFlow();
    el("github-login-flow").hidden = !activeFlow();
    status("github-flow-state", op?.state === "verifying" ? "tools_verifying" : "tools_waiting", op?.state === "verifying" ? "progress" : "waiting");
    el("github-user-code").textContent = op?.user_code || "—";
    el("github-authorize").hidden = op?.state !== "authorizing";
    el("github-authorize").href = op?.verification_uri === "https://github.com/login/device" ? op.verification_uri : "https://github.com/login/device";
    if (userCode() && codeCopy && !codeCopy.code) { codeCopy.code = userCode();codeCopy.resolve(codeCopy.code);if (!codeCopy.prepared) void copyCode(true); }
    if (!activeFlow() && codeCopy) finishCodeCopy();showCopyState();
    el("github-cancel").disabled = pending;
    el("github-check-code").textContent = online?.reason || "—";
    el("github-check-http").textContent = online?.http_status || "—";
    text("github-store", data.store === "ccdx" ? "tools_ccdx_store" : "tools_legacy_store");
    if (op?.state === "complete") text("github-account-note", op.reason === "auth_restart_required" ? "auth_restart_required" : "tools_signin_complete");
    else if (["failed", "cancelled"].includes(op?.state)) text("github-account-note", op.reason || "tools_action_failed");
    else if (failed) text("github-account-note", online.reason === "github_token_invalid" ? "tools_reauth_hint" : online.reason === "copilot_access_denied" ? "tools_access_denied" : "tools_network_hint");
    else if (online?.ok) text("github-account-note", "tools_check_complete");
    else if (!activeFlow()) el("github-account-note").textContent = "";
    schedulePoll();
  }
  function schedulePoll() {
    clearTimeout(pollTimer);pollTimer = null;
    if (stopped || pending || !activeFlow() || document.visibilityState !== "visible") return;
    pollTimer = setTimeout(async () => {
      try {
        const generation = accountGeneration, before = account.operation.state, data = await api("account");if (generation !== accountGeneration || pending) return;renderAccount(data);
        if (before !== data.operation?.state && data.operation?.state === "complete") {
          dashboardRefresh.invalidate("auth");dashboardRefresh.invalidate("models", { clear: true });
          void dashboardRefresh.refreshVisible({ force: true });
        }
      } catch { text("github-account-note", "tools_read_failed");schedulePoll(); }
    }, 1500);
  }
  async function accountAction(action) {
    if (pending) return;
    accountGeneration++;clearTimeout(pollTimer);
    pending = true;if (account) renderAccount(account);text("github-account-note", "checking");
    if (action.action === "start") prepareCodeCopy();
    else if (action.action === "cancel" || action.action === "logout") finishCodeCopy();
    let failureCode = null;
    try { renderAccount(await api("account", action)); }
    catch (error) { failureCode = error.code;if (action.action === "start") finishCodeCopy(); }
    finally { pending = false;if (account) renderAccount(account);if (failureCode) text("github-account-note", failureCode); }
  }
  el("github-signin").addEventListener("click", () => void accountAction({ action: "start", reauth: account?.saved === true }));
  el("github-force-reauth").addEventListener("click", () => void accountAction({ action: "start", reauth: true }));
  el("github-check").addEventListener("click", () => void accountAction({ action: "check" }));
  el("github-cancel").addEventListener("click", () => { if (account?.operation) void accountAction({ action: "cancel", id: account.operation.id }); });
  el("github-copy-code").addEventListener("click", () => void copyCode());
  el("github-authorize").addEventListener("click", event => { if (pending || !userCode()) event.preventDefault(); });
  window.addEventListener("pagehide", finishCodeCopy);
  el("github-logout").addEventListener("click", async () => { if (await globalThis.ccdxConfirmAction("tools_logout", "tools_logout_confirm")) void accountAction({ action: "logout", confirmed: true }); });
  async function loadAccount() { const generation = accountGeneration;try { const data = await api("account");if (generation === accountGeneration && !pending) renderAccount(data); } catch { if (generation === accountGeneration) text("github-account-note", "tools_read_failed"); } }
  function renderChecks(data) {
    if (Object.hasOwn(data, "client_versions")) globalThis.ccdxClientVersions?.render(data.client_versions);
    const body = el("checks-body");body.replaceChildren();
    const groups = new Map();
    for (const check of data.checks || []) { if (!groups.has(check.id)) groups.set(check.id, []);groups.get(check.id).push(check); }
    el("checks-results").hidden = !groups.size;
    let index = 0;
    for (const [id, checks] of groups) {
      const row = document.createElement("tr"), name = document.createElement("td"), result = document.createElement("td"), details = document.createElement("td");
      const kind = checks.some(check => check.kind === "err") ? "failed" : checks.some(check => check.kind === "warn") ? "warning" : checks.some(check => check.kind === "ok") ? "ok" : "unknown";
      label(name, ({ "github-auth": "tools_github_signin", "codex-config": "tools_codex_settings", "windows-command": "tools_windows_command", provider: "source" })[id] || "tools_environment");
      globalThis.ccdxIcons.set(result, kind === "failed" ? "tools_check_failed" : kind === "warning" ? "tools_needs_attention" : kind === "ok" ? "tools_verified" : "tools_observed", kind);
      const toggle = document.createElement("button"), detailRow = document.createElement("tr"), cell = document.createElement("td");
      name.id = "local-check-name-" + index;
      toggle.id = "local-check-toggle-" + index;
      detailRow.id = "local-check-detail-" + index++;
      toggle.type = "button";toggle.className = "failure-toggle";label(toggle, "tools_details");
      toggle.setAttribute("aria-controls", detailRow.id);
      toggle.setAttribute("aria-labelledby", toggle.id + " " + name.id);
      toggle.setAttribute("aria-expanded", "false");
      detailRow.className = "check-detail-row";detailRow.hidden = true;
      cell.className = "request-detail-cell";cell.colSpan = 3;
      for (const check of checks) { const p = document.createElement("p");p.className = "hint";p.textContent = check.message;cell.append(p); }
      toggle.addEventListener("click", () => {
        detailRow.hidden = !detailRow.hidden;
        toggle.setAttribute("aria-expanded", String(!detailRow.hidden));
      });
      detailRow.append(cell);details.append(toggle);row.append(name, result, details);body.append(row, detailRow);
    }
    if (!groups.size) text("checks-note", "tools_checks_empty");
    else text("checks-note", "tools_checks_completed", { time: time(data.checked_at) });
  }
  async function localAction(action, button) {
    button.disabled = true;text("checks-note", "checking");
    try {
      const data = await api("checks", action);
      if (action.action === "check") renderChecks(data);
      else if (action.action === "preview") {
        repairPreview = data;el("config-repair-preview").hidden = false;
        const fields = el("config-repair-fields");fields.replaceChildren();
        field(fields, "tools_managed_fields", data.managed_keys.join(", "));
        field(fields, "tools_backup", data.backup);
        el("config-preview-details").textContent = data.checks.map(check => check.message).join("\n");
        text("checks-note", "tools_review_repair");
      } else if (action.action === "compatibility") {
        el("compatibility-note").textContent = (data.checks || []).map(check => check.message).join("\n");
      } else if (action.action === "repair") {
        el("config-repair-preview").hidden = true;repairPreview = null;
        if (data.local?.checked_at) renderChecks(data.local);
        text("checks-note", ["verified", "unchanged"].includes(data.status) ? "tools_repair_complete" : "tools_repair_preserved");
      } else if (action.action === "network") { el("network-check-result").textContent = data.summary;text("checks-note", "tools_network_read_only"); }
      else if (action.action === "report") {
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        const link = document.createElement("a");link.href = url;link.download = "ccdx-diagnostic-report.json";link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);text("checks-note", "tools_report_saved");
      }
    } catch (error) { text("checks-note", error.code); }
    finally { button.disabled = false; }
  }
  for (const [id, action] of [["check-local", "check"], ["check-network", "network"], ["export-report", "report"], ["preview-config-repair", "preview"]]) {
    el(id).addEventListener("click", () => void localAction({ action }, el(id)));
  }
  el("check-compatibility")?.addEventListener("click", async () => { if (await globalThis.ccdxConfirmAction("compatibility_test", "compatibility_scope")) void localAction({ action: "compatibility", confirmed: true }, el("check-compatibility")); });
  el("apply-config-repair").addEventListener("click", () => { if (repairPreview) void localAction({ action: "repair", revision: repairPreview.revision }, el("apply-config-repair")); });
  el("cancel-config-repair").addEventListener("click", () => { repairPreview = null;el("config-repair-preview").hidden = true; });
  async function navigate() {
    syncSource();
    if (location.hash === "#models") await loadAccount();
    if (location.hash === "#checks") { try { const data = await api("checks");if (data.checked_at) renderChecks(data); } catch { text("checks-note", "tools_read_failed"); } }
  }
  window.addEventListener("ccdx:source-view", syncSource);
  window.addEventListener("ccdx:providers", () => { queueMicrotask(() => { syncSource();if (location.hash === "#models" && !pending) void loadAccount(); }); });
  el("refresh").addEventListener("click", () => { if (location.hash === "#models" && !pending) void loadAccount(); });
  window.addEventListener("hashchange", () => void navigate());
  window.addEventListener("pagehide", () => { stopped = true;clearTimeout(pollTimer); });
  window.addEventListener("pageshow", () => { stopped = false;schedulePoll(); });
  document.addEventListener("visibilitychange", schedulePoll);
  void navigate();
})();
