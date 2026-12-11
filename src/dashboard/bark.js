(() => {
  function create({ api, element: el }) {
    const form = el("bark-settings");
    if (!form) return null;
    const fieldset = form.querySelector("fieldset"), status = el("bark-status"), fields = form.elements;
    const minimum = el("bark-minimum");
    let dirty = false, saving = false, notice, lastMinimum;
    const words = (node, key, prop) => globalThis.ccdxLanguage.set(node, key, {}, prop);
    function renderTiming() {
      minimum.hidden = fields.timing.value === "all";
      fields.minutes.disabled = minimum.hidden;
      const minutes = fields.minutes.valueAsNumber;
      if (Number.isInteger(minutes) && minutes >= Number(fields.minutes.min) && minutes <= Number(fields.minutes.max)) lastMinimum = minutes;
    }
    function sync(data, justSaved = false) {
      if (!data || dirty || saving) return;
      for (const key of ["title", "body"]) fields[key].value = data[key];
      fields.minutes.value = data.minimum_minutes ?? (data.minutes || fields.minutes.defaultValue);
      fields.timing.value = data.minutes === 0 ? "all" : "threshold";
      renderTiming();
      fields.enabled.checked = data.enabled;
      fields.include_session_name.checked = data.include_session_name === true;
      fields.url.value = "";
      const apps = (data.sources || []).map(id => globalThis.ccdxLanguage.format("bark_source_" + id)).join(", ");
      if (apps) globalThis.ccdxLanguage.set(el("bark-sources"), "bark_active_sources", { apps });
      if (data.configured) words(fields.url, "bark_url_saved", "placeholder");
      else { fields.url.removeAttribute("data-i18n-placeholder");fields.url.placeholder = "https://bark.example/…"; }
      const transportWarning = el("bark-transport-warning");
      if (transportWarning) transportWarning.hidden = !data.insecure;
      const message = justSaved ? "bark_saved" : data.delivery === "sent" ? "bark_sent"
        : data.delivery === "ledger_failed" ? "bark_ledger_failed" : data.delivery === "failed" ? "bark_failed"
        : data.enabled && !data.watching ? "bark_waiting" : notice;
      if (message) words(status, message);
      else { status.removeAttribute("data-i18n");status.textContent = ""; }
      fieldset.disabled = false;
    }
    form.addEventListener("input", () => { dirty = true;notice = null;renderTiming(); });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (saving) return;
      saving = true;fieldset.disabled = true;
      let data;
      try {
        data = await api({ action: "bark", enabled: fields.enabled.checked, minutes: fields.timing.value === "all" ? 0 : fields.minutes.valueAsNumber,
          minimum_minutes: lastMinimum,
          title: fields.title.value, body: fields.body.value, url: fields.url.value,
          include_session_name: fields.include_session_name.checked,
          language: document.documentElement.lang.startsWith("zh") ? "zh" : "en" });
        dirty = false;notice = "bark_saved";
      } catch (error) {
        words(status, error.message === "ccdx_bark_https_required" ? "bark_https_required"
          : error.message === "ccdx_bark_invalid" ? "bark_invalid" : "bark_save_failed");
      }
      finally { saving = false;fieldset.disabled = false; }
      if (data) sync(data.bark, true);
    });
    return { sync };
  }
  globalThis.ccdxBarkSettings = { create };
})();
