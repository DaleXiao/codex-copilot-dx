(() => {
  const dialog = document.getElementById("annual-report-welcome");
  if (typeof dialog?.showModal !== "function" || location.hash === "#report2026") return;
  const endpoint = "/_ccdx/ui/annual-report";
  const headers = { "X-CCDX-Dashboard": "1" };
  function dismiss() {
    if (dialog.open) dialog.close();
    void fetch(endpoint, { method: "POST", cache: "no-store", keepalive: true,
      headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ action: "dismiss" }) }).catch(() => {});
  }
  document.getElementById("annual-report-later").addEventListener("click", dismiss);
  document.getElementById("annual-report-open").addEventListener("click", dismiss);
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  void fetch(endpoint, { headers, cache: "no-store", signal: AbortSignal.timeout(3000) })
    .then(response => response.ok ? response.json() : null)
    .then(state => {
      if (state?.available && !state.seen && !document.querySelector("dialog[open]") && !document.hidden && location.hash !== "#report2026") {
        dialog.showModal();
      }
    }).catch(() => {});
})();
