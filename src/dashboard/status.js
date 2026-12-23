(() => {
  function create({ time, element, phrase, localize, text, finite, number, mib, tableRow, emptyTable, document, navigator }) {
    const visible = node => !node?.closest?.('[data-view]')?.hidden;
    const setPlainText = (node, value) => { if (node && node.textContent !== value) node.textContent = value; };
    const writeText = text;
    text = (id, ...args) => { if (visible(element(id))) writeText(id, ...args); };
    let contextRequests = [];
    let contextCompactions = {};
    let failureSignature, latencySignature, sourceRequestsSignature, failureHistorySignature;
    let issueGroups = { issues: [], capability: [], connection: [] }, issueRequests = [];
    let localPrivacy = null;
    const outcomeFilter = element("request-outcome-filter");
    const failedCount = element("request-run-failed");
    outcomeFilter?.addEventListener?.("change", () => renderContext());
    failedCount?.addEventListener?.("click", () => {
      if (!outcomeFilter) return;
      outcomeFilter.value = "failed";
      element("request-context").open = true;
      renderContext();
      outcomeFilter.focus();
    });
    element("failure-kind")?.addEventListener?.("change", () => renderFailures(issueGroups[element("failure-kind").value] || [], element("failure-kind").value === "issues" ? issueRequests : []));
    let contextSignature;
    const sourceNames = new Map([["github", "GitHub Copilot"], ["m365", "Microsoft 365"], ["google", "Google"]]);
    
    const sourceLabel = id => globalThis.ccdxConnectionNames?.[id] || sourceNames.get(id) || id;
    function renderProviders(data) {
      const providers = data.providers || [];
      const states = { saved: "saved_locally", authorized: "authorized", disabled: "disabled", unavailable: "unavailable_ca184",
        unknown: "unknown", paused: "access_paused", unconfigured: "not_configured", ready: "ready", checking: "checking", unsupported: "unsupported",
        configured: "configured", default_unavailable: "cap_default_unavailable", preserved: "existing_settings_kept", partially_preserved: "existing_settings_kept",
        restored: "settings_restored", not_installed: "not_installed", configuration_unavailable: "setup_unavailable", not_configured: "unknown", standby: "standby" };
      const auth = element("provider-auth"), clients = element("provider-clients"), requests = element("provider-requests"), claudeClients = element("claude-clients");
      auth.replaceChildren();clients.replaceChildren();requests.replaceChildren();claudeClients?.replaceChildren();
      const applications = new Map();
      for (const provider of providers) {
        sourceNames.set(provider.id, provider.name);
        const identity = provider.auth || {};
        const authRow = tableRow([provider.name, identity.account || "—", states[identity.state] || "unknown",
          states[provider.state] || "unknown", time(identity.checked_at, { date: true }), duration(identity.expires_in_ms)], { labels: [2, 3] });
        authRow.setAttribute("data-provider", provider.id);
        if (provider.reason) {
          const network = provider.network_diagnostic, catalog = provider.catalog_diagnostic;
          localize(authRow.children[3], "state_reason", { state: phrase(states[provider.state] || "unknown"),
            reason: catalog ? phrase(`catalog_cause_${catalog.cause_code}`) : network ? phrase(`network_cause_${network.cause_code}`) : provider.reason });
          if (network) localize(authRow.children[3], "network_detail", { source: phrase(`network_source_${network.source}`),
            stage: phrase(`network_stage_${network.stage}`), code: network.cause_code, category: provider.reason }, "title");
        }
        if (globalThis.ccdxIcons) {
          globalThis.ccdxIcons.set(authRow.children[2], states[identity.state] || "unknown", globalThis.ccdxIcons.kind(identity.state));
          globalThis.ccdxIcons.set(authRow.children[3], provider.reason ? "state_reason" : states[provider.state] || "unknown", globalThis.ccdxIcons.kind(provider.state),
            provider.reason ? { state: phrase(states[provider.state] || "unknown"), reason: provider.catalog_diagnostic ? phrase(`catalog_cause_${provider.catalog_diagnostic.cause_code}`) : provider.network_diagnostic ? phrase(`network_cause_${provider.network_diagnostic.cause_code}`) : provider.reason } : {});
        }
        auth.append(authRow);
        for (const client of provider.clients || []) {
          const id = client.id || client.name;
          if (!applications.has(id)) applications.set(id, []);
          applications.get(id).push({ provider, client });
        }
        if (provider.requests) {
          requests.append(tableRow([provider.name, provider.request_scope || "Claude Messages", number(provider.requests.completed),
            number(provider.requests.incomplete), number(provider.requests.failed)]));
        }
      }
      if (!requests.children.length) emptyTable("provider-requests", 5, "no_requests_observed");
      for (const entries of applications.values()) {
        const selected = entries.find(entry => entry.client.selected === true) || (entries.length === 1 ? entries[0] : null);
        const client = selected?.client || { name: entries[0].client.name, state: entries.every(entry => entry.client.state === "paused") ? "paused" : "unknown" };
        const row = tableRow([client.name, selected?.provider.name || "—", states[client.state] || "unknown",
          client.gateway || "—", time(client.last_request_at)], { labels: [2, 3] });
        if (client.reason) localize(row.children[2], "state_reason", { state: phrase(states[client.state] || "unknown"), reason: client.reason });
        if (globalThis.ccdxIcons) {
          globalThis.ccdxIcons.set(row.children[2], client.reason ? "state_reason" : states[client.state] || "unknown", globalThis.ccdxIcons.kind(client.state), client.reason ? { state: phrase(states[client.state] || "unknown"), reason: client.reason } : {});
          if (["running", "unavailable"].includes(client.gateway)) globalThis.ccdxIcons.set(row.children[3], client.gateway, client.gateway === "running" ? "ok" : "unavailable");
        }
        clients.append(row);
        if (String(client.id || "").startsWith("claude_")) {
          const detail = tableRow([client.name, states[client.state] || "unknown", client.gateway || "—", time(client.last_request_at)], { labels: [1, 2] });
          if (client.reason) localize(detail.children[1], "state_reason", { state: phrase(states[client.state] || "unknown"), reason: client.reason });
          if (globalThis.ccdxIcons) {
            globalThis.ccdxIcons.set(detail.children[1], client.reason ? "state_reason" : states[client.state] || "unknown", globalThis.ccdxIcons.kind(client.state), client.reason ? { state: phrase(states[client.state] || "unknown"), reason: client.reason } : {});
            if (["running", "unavailable"].includes(client.gateway)) globalThis.ccdxIcons.set(detail.children[2], client.gateway, client.gateway === "running" ? "ok" : "unavailable");
          }
          claudeClients?.append(detail);
        }
      }
      if (data.gemini || globalThis.ccdxGeminiStatus) {
        const gemini=data.gemini || globalThis.ccdxGeminiStatus;
        const setup=gemini.enabled&&gemini.source_enabled!==false?"configured":gemini.configured?"access_paused":"not_configured";
        const service=gemini.configured===true?"running":gemini.configured===false?"unavailable":"unknown";
        const row=tableRow(["Antigravity",gemini.model_source||(gemini.enabled&&gemini.source_enabled!==false?"Google + GitHub Copilot":"Google"),setup,service,"—"],{labels:[2,3]});
        if(globalThis.ccdxIcons){
          globalThis.ccdxIcons.set(row.children[2],setup,globalThis.ccdxIcons.kind(setup==="access_paused"?"paused":setup));
          globalThis.ccdxIcons.set(row.children[3],service,service==="running"?"ok":globalThis.ccdxIcons.kind(service));
        }
        clients.append(row);
      }
      if (element("claude-client-state")) element("claude-client-state").hidden = Boolean(claudeClients?.children.length);
      text("source-summary", "count_providers", { count: providers.length });
      element("source-detail").replaceChildren(...providers.map(provider => {
        const item = document.createElement("span");item.textContent = provider.name;return item;
      }));
    }

    function duration(value) {
      if (!finite(value)) return "—";
      const seconds = Math.max(0, Math.round(Number(value) / 1000));
      const days = Math.floor(seconds / 86400);
      const hours = Math.floor((seconds % 86400) / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`;
    }
    
    const requestTime = ms => ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${number(ms)} ms`;
    function privacyDiagnostic(context, origin) {
      const ctx = context || {};
      const parts = [];
      if (typeof ctx.privacy_state === "string" && ctx.privacy_state) parts.push(`state=${ctx.privacy_state}`);
      if (finite(ctx.privacy_ms)) parts.push(`elapsed_ms=${Number(ctx.privacy_ms)}`);
      if (finite(ctx.privacy_wait_budget_ms)) parts.push(`budget_ms=${Number(ctx.privacy_wait_budget_ms)}`);
      if (finite(ctx.privacy_queue_ms)) parts.push(`queue_ms=${Number(ctx.privacy_queue_ms)}`);
      if (finite(ctx.privacy_engine_ms)) parts.push(`engine_ms=${Number(ctx.privacy_engine_ms)}`);
      if (finite(ctx.privacy_pending_bytes)) parts.push(`pending_bytes=${Number(ctx.privacy_pending_bytes)}`);
      if (finite(ctx.privacy_new_bytes)) parts.push(`new_bytes=${Number(ctx.privacy_new_bytes)}`);
      if (finite(ctx.privacy_pending_windows)) parts.push(`pending_windows=${Number(ctx.privacy_pending_windows)}`);
      if (Number.isSafeInteger(ctx.privacy_checked_texts)) parts.push(`checked_texts=${ctx.privacy_checked_texts}`);
      if (Number.isSafeInteger(ctx.privacy_fallback_texts)) parts.push(`fallback_texts=${ctx.privacy_fallback_texts}`);
      if (Number.isSafeInteger(ctx.privacy_count)) parts.push(`count=${ctx.privacy_count}`);
      if (typeof ctx.privacy_error === "string" && ctx.privacy_error) parts.push(`error=${ctx.privacy_error}`);
      if ((origin === "privacy" || ["failed", "partial", "rules_only"].includes(ctx.privacy_state) || ctx.privacy_error) && localPrivacy) {
        const backend = localPrivacy.backend && localPrivacy.device && localPrivacy.device !== localPrivacy.backend
          ? `${localPrivacy.backend} (${localPrivacy.device})` : localPrivacy.backend || localPrivacy.device;
        if (backend) parts.push(`current_backend=${backend}`);
      }
      return parts.join(" / ");
    }
    function retryAfterSeconds(failure) {
      const value = failure.retry_after;
      if (typeof value !== "string") return null;
      if (/^\d{1,8}$/.test(value)) return Number(value) || null;
      const seconds = Math.ceil((Date.parse(value) - Date.parse(failure.at)) / 1000);
      return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
    }

    function renderFailures(recent, recentRequests = []) {
      if (!visible(element("failures"))) return;
      const privacyBackend = localPrivacy ? [localPrivacy.backend, localPrivacy.device] : null;
      const signature = JSON.stringify([element("failure-kind")?.value, recent, recentRequests, privacyBackend]);
      if (signature === failureSignature) return;
      failureSignature = signature;
      const list = element("failures");
      const expanded = new Set([...list.querySelectorAll(".failure-toggle[aria-expanded=true]")].map(item => item.dataset.key));
      const focused = document.activeElement?.closest?.(".failure-toggle")?.dataset.key;
      list.replaceChildren();
      const requests = Array.isArray(recentRequests) ? recentRequests.slice(-20) : [];
      const byRequest = new Map(requests.filter((request) => request.request_id).map((request) => [request.request_id, request]));
      const kind = element("failure-kind")?.value || "issues", grouped = new Map();
      const entries = Array.isArray(recent) ? recent : [];
      for (const failure of entries) {
        const key = kind === "issues" ? failure.request_id || `${failure.at}/${failure.code}`
          : JSON.stringify([failure.provider, failure.model, failure.route, failure.code, kind === "capability" ? null : failure.origin, failure.reason]);
        const old = grouped.get(key);
        grouped.set(key, { ...failure, occurrences: (old?.occurrences || 0) + 1, timeline: byRequest.get(failure.request_id) });
      }
      const failures = [...grouped.values()].slice(-10);
      const recorded = new Set(failures.map((failure) => failure.request_id).filter(Boolean));
      for (const request of requests) {
        if (!request.failed || request.outcome === "cancelled" || request.rejection_reason || recorded.has(request.request_id)) continue;
        failures.push({ at: request.at, model: request.model, request_id: request.request_id,
          event_type: `request.${request.outcome}`, code: request.origin, timeline: request,
          message: request.stop_reason === "max_tokens" ? "Output limit reached." : request.stop_reason === "content_filter" ? "Content filtered" : "Request ended without successful completion.", local_message: true, retried: request.upstream_attempts > 1 });
      }
      failures.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
      failures.splice(0, Math.max(0, failures.length - 10));
      failures.reverse();
      text("failure-count", "count_retained_requests_events", { count: failures.length });
      if (!failures.length) {
        emptyTable("failures", 4, "no_recent_request_failures_recorded");
        return;
      }
      for (const [index, failure] of failures.entries()) {
        const notModelRequest = ["not_found", "image_mcp", "models", "claude_models"].includes(failure.route);
        const detailRow = document.createElement("tr"), details = document.createElement("td");
        detailRow.className = "request-detail-row failure-detail-row";
        detailRow.id = "failure-detail-" + index;
        details.colSpan = 4;
        details.className = "request-detail-cell";
        detailRow.append(details);
        const title = document.createElement("button");
        title.type = "button";
        title.className = "failure-toggle";
        title.dataset.key = `${failure.at}/${failure.request_id || failure.response_id}/${failure.code}`;
        title.setAttribute("aria-controls", detailRow.id);
        const toggle = open => {
          title.setAttribute("aria-expanded", String(open));
          detailRow.hidden = !open;
        };
        toggle(expanded.has(title.dataset.key));
        title.addEventListener("click", () => toggle(detailRow.hidden));
        const timeline = failure.timeline;
        const attempt = (failure.attempt_timings || timeline?.attempts)?.at(-1);
        const seconds = retryAfterSeconds(failure);
        const code = failure.code || "";
        const continuationIssue = code === "ccdx_antigravity_continuation_outcome_unknown" ? "issue_antigravity_outcome_unknown"
          : code === "ccdx_antigravity_continuation_history_unverified" ? "issue_antigravity_history_unverified"
          : failure.route === "antigravity" && code === "ccdx_conversation_source_changed" ? "issue_antigravity_source_changed"
          : /^ccdx_antigravity_(?:tool_batch_(?:conflict|issued_step|issued_call|advanced|history_changed|ambiguous|result_changed|delivery_changed)|continuation_tool_result_conflict|ambiguous_tool_result|incomplete_tool_turn)$/.test(code)
            ? "issue_antigravity_tool_conflict"
            : code === "ccdx_antigravity_continuation_tool_origin" || code === "ccdx_antigravity_thought_signature"
              ? "issue_antigravity_tool_origin" : null;
        const cause = continuationIssue || (failure.route === "messages_count_tokens" && [404, 405, 501].includes(failure.http_status) ? "issue_count_unavailable"
          : ["credit_balance_exhausted", "insufficient_quota", "quota_exceeded"].includes(failure.upstream_code) ? "issue_source_quota"
            : ["rate_limit_exceeded", "rate_limit_error"].includes(failure.upstream_code) ? "issue_source_rate"
              : ["context_length_exceeded", "context_window_exceeded"].includes(failure.upstream_code) ? "issue_context_limit"
                : failure.upstream_code === "content_policy_violation" ? "issue_content_policy"
          : ["rate_limit_error", "rate_limit_exceeded", "insufficient_quota", "http_429"].includes(failure.code) ? "issue_source_limit"
            : /^m365_catalog_http_/.test(failure.code || "") ? "issue_catalog_unavailable"
              : failure.reason === "ccdx_model_not_selected" ? "issue_model_not_selected"
                : failure.http_status === 429 && (failure.origin === "upstream_http" || code === "ccdx_source_limited") ? "issue_source_rate"
                  : failure.http_status === 504 && failure.code === "upstream_timeout"
                    ? Number.isFinite(attempt?.body_sent_ms) && attempt.headers_ms === null ? "issue_after_send_timeout" : "issue_upstream_timeout"
                  : (failure.origin === "privacy" || timeline?.origin === "privacy")
                    ? code === "ccdx_privacy_check_timeout" ? "issue_privacy_timeout" : "issue_privacy_failed"
                  : failure.http_status === 401 || failure.http_status === 403 ? "issue_access_denied" : "issue_request_failed");
        const at = failure.at ? time(failure.at, { date: true }) : phrase("unknown_time");
        const app = failure.application || timeline?.application;
        const row = tableRow([at, "", notModelRequest ? "" : failure.model || "", ""]);
        row.className = "failure-summary-row";
        ["time", "client", "model", "failure_reason"].forEach((key, index) => { localize(row.children[index], key, {}, "data-field"); });
        localize(row.children[1], app ? `flow_app_${app}` : "unknown");
        if (notModelRequest || !failure.model) localize(row.children[2], notModelRequest ? "not_applicable" : "unknown_model");
        const retryWait = seconds && cause === "issue_source_rate";
        const causeKey = retryWait ? "issue_source_rate_wait" : cause, causeArgs = retryWait ? { seconds: number(seconds) } : {};
        if (failure.occurrences > 1) localize(title, "repeated_issue", { detail: phrase(causeKey, causeArgs), count: failure.occurrences });
        else localize(title, causeKey, causeArgs);
        const provider = failure.provider || timeline?.provider;
        const timings = timeline?.timings_ms || {};
        const timingText = ["admission", "body", "history", "images", "serialization", "upstream_start", "upstream_headers", "downstream_headers", "upstream_first_bytes", "upstream_first_content", "downstream_first_content", "first_output", "last_activity", "terminal", "finished"]
          .filter((key) => finite(timings[key])).map((key) => `${key}=${Number(timings[key]).toFixed(1)}`).join(" / ");
        const privacyText = privacyDiagnostic(timeline?.context, failure.origin || timeline?.origin);
        const fields = { time: failure.at, model: notModelRequest ? phrase("not_applicable") : failure.model, event: failure.event_type, code: failure.code, reason: failure.reason, application: failure.application === "gemini_app" ? phrase("flow_app_gemini_app") : failure.application, occurrences: failure.occurrences > 1 ? failure.occurrences : undefined, capability_cached: failure.capability_cached, shared_upstream: failure.shared_upstream,
          message: failure.message, response_id: failure.response_id, client_request_id: attempt?.client_request_id,
          upstream_request_id: failure.upstream_request_id, retry_after: failure.retry_after,
          request_total_time: Number.isFinite(timings.finished) ? requestTime(timings.finished) : undefined,
          retry: failure.retried ? (timeline ? "attempted" : "attempted (outcome not recorded here)") : "not attempted",
          retry_policy: failure.retry_policy, retry_skipped: failure.retry_skipped,
          recovery: failure.recovery ? JSON.stringify(failure.recovery) : undefined,
          request_id: failure.request_id, outcome: timeline?.outcome, origin: failure.origin || timeline?.origin,
          phase: timeline?.phase, http_status: failure.http_status ?? timeline?.http_status, route: failure.route,
          upstream_attempts: failure.upstream_attempts ?? timeline?.upstream_attempts,
          error_type: failure.error_type, upstream_code: failure.upstream_code, parameter: failure.parameter, error_body: failure.error_body,
          diagnostic_message: failure.diagnostic_message, method: failure.method, target: failure.target,
          request_options: failure.request_options ? JSON.stringify(failure.request_options) : undefined,
          transport: failure.transport ? JSON.stringify(failure.transport) : undefined,
          output_requested: timeline?.context?.max_output_tokens_requested, output_sent: timeline?.context?.max_output_tokens_sent,
          output_used: timeline?.context?.output_tokens, stop_reason: timeline?.stop_reason, requested_model: failure.requested_model, request_kind: failure.request_kind === "unknown" ? undefined : failure.request_kind, provider,
          attempt_timings: failure.attempt_timings || timeline?.attempts ? JSON.stringify(failure.attempt_timings || timeline.attempts) : undefined,
          privacy: privacyText || undefined,
          timings_ms: timingText };
        const diagnostic = document.createElement("dl");
        diagnostic.className = "request-detail-fields";
        const lines = [];
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined || value === null || value === "") continue;
          const label = document.createElement("dt");
          const content = document.createElement("dd");
          localize(label, key);
          const rawValue = (typeof value?.key === "string" ? globalThis.ccdxLanguage.format(value.key, value.values) : String(value)).slice(0, 500);
          if (key === "retry" || (key === "message" && failure.local_message)) localize(content, rawValue);
          else content.textContent = rawValue;
          const field = document.createElement("div");
          if (["message", "diagnostic_message", "attempt_timings", "privacy", "timings_ms", "transport"].includes(key)) field.className = "request-detail-wide";
          field.append(label, content);
          diagnostic.append(field);
          lines.push(`${key}: ${rawValue}`);
        }
        const copy = document.createElement("button");
        copy.type = "button";
        localize(copy, "copy_diagnostic");
        copy.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(lines.join("\n"));
            localize(copy, "copied");
          } catch { localize(copy, "copy_unavailable"); }
        });
        const privacy = document.createElement("p");privacy.className = "hint";
        localize(privacy, "upstream_messages_may_contain_sensitive_text");
        details.append(diagnostic);
        if (failure.diagnostic_message) details.append(privacy);
        details.append(copy);
        row.children[3].append(title);list.append(row, detailRow);
        if (focused && focused === title.dataset.key) title.focus({ preventScroll: true });
      }
    }
    
    function renderRequestCounts(data) {
      const requests = data.requests || {};
      text("requests", number(requests.total));
      text("requests-4xx", number(requests.status_4xx));
      text("requests-5xx", number(requests.status_5xx));
      text("requests-active", number(requests.active));
      const categories = data.http_errors?.by_category;
      for (const key of ["inference", "capability", "protocol", "route", "other"]) {
        const value = categories ? number(categories[key] ?? 0) : "—";
        text(`http-${key}`, value);
        text(`http-mobile-${key}`, value);
      }
    }

    function render(data) {
      observeInstance(data);
      if (data.scope === "summary") {
        globalThis.ccdxDashboardActivity?.update(data.model_activity);
        text("version", `v${data.version || "?"}`);
        text("uptime", "pid_pid_uptime_duration", { pid: number(data.pid), duration: duration(data.uptime_ms) });
        renderRuntimeUsage(data);
        text("updated", "snapshot_time", { time: time(Date.now()) });
        return;
      }
      const connections = data.providers?.connections;
      if (Array.isArray(connections?.providers)) {
        for (const source of connections.providers) sourceNames.set(source.id, source.name);
        globalThis.ccdxConnectionNames = Object.fromEntries(connections.providers.map(({ id, name }) => [id, name]));
      }
      globalThis.ccdxConnections?.updateMemory?.(data.providers?.connections);
      globalThis.ccdxDashboardActivity?.update(data.model_activity);
      globalThis.ccdxDashboardFlow?.update(data);globalThis.ccdxToolActivity?.update(data);
      if (visible(element("uptime"))) {
        text("version", `v${data.version || "?"}`);
        text("uptime", "pid_pid_uptime_duration", { pid: number(data.pid), duration: duration(data.uptime_ms) });
        text("updated", "snapshot_time", { time: time(Date.now()) });
      }
    
      const models = data.models || {};
      text("models", number(models.models));
      text("model-source", "source_source_live_ccdx_models", { source: phrase(String(models.source || "unknown").slice(0, 80)) });
    
      renderRequestCounts(data);
      text("body-limits", "raw_raw_decoded_decoded", { raw: mib(data.limits?.max_body_bytes), decoded: mib(data.limits?.max_decoded_body_bytes), upstream: mib(data.limits?.max_upstream_body_bytes) });
      text("gemini-request-limits", "gemini_request_limits_value", { decoded: mib(data.limits?.max_decoded_body_bytes), upstream: mib(data.limits?.max_upstream_body_bytes) });
    
      const outcomes = data.stream_performance?.by_route?.responses?.terminal_outcomes?.totals || {};
      for (const key of ["completed", "incomplete", "failed", "cancelled"]) text(key, number(outcomes[key]));
      const timing = data.stream_performance?.by_route?.responses || {};
      function percentiles(id, metric) {
        const valid = metric?.samples > 0 && metric.percentiles_estimated === true && finite(metric.p50) && finite(metric.p95);
        text(id, valid ? "percentile_values" : "—", valid ? { p50: Number(metric.p50).toFixed(0), p95: Number(metric.p95).toFixed(0), samples: number(metric.samples) } : {});
      }
      percentiles("ttft-percentiles", timing.ttft_ms);
      for (const [id, metric, scale, unit] of [["ttft", timing.ttft_ms, 1, "ms"], ["tpot", timing.output_tokens_per_second, 1, "token/s"]]) {
        const value = metric?.samples > 0 && finite(metric.avg) ? `${(Number(metric.avg) / scale).toFixed(1)} ${unit}` : "—";
        text(id, "value_samples_samples", { value, samples: number(metric?.samples) });
      }
    
      const history = data.response_history || {};
      const limit = Number(history.maxBytes || data.limits?.response_history_max_bytes || 0);
      const used = Number(history.bytes || 0);
      text("history", `${mib(used)} / ${mib(limit)}`);
      text("history-detail", "entries_entries_trees_trees_misses_misses_evicted_evicted", { entries: number(history.entries), trees: number(history.tree_count), misses: number(history.lookup_misses), evicted: number(history.evicted_lookup_misses) });
      if (visible(element("history-meter"))) {
        const meter = element("history-meter");
        const nextMeter = limit > 0 ? Math.min(100, Math.max(0, used / limit * 100)) : 0;
        if (meter.value !== nextMeter) meter.value = nextMeter;
      }
    
      const image = data.image_generation;
      text("image", image ? "count_succeeded" : "not_initialized", { count: number(image?.succeeded) });
      text("image-detail", image
        ? "active_active_failed_failed_delivery_failures_delivery"
        : "setup_state_unknown_ccdx_image_status", { active: number(image?.active), failed: number(image?.failed), delivery: number(image?.delivery_failures) });

      const claude = data.providers?.claude || data.providers?.m365?.claude, claudeMetrics = claude?.requests?.performance;
      percentiles("claude-ttft-percentiles", claudeMetrics?.by_route?.messages?.ttft_ms);
      renderRequestTables(data);
      if (element("claude-route") && visible(element("claude-route"))) {
        setPlainText(element("claude-route"), claude?.base_url || "—");
        const clientState = value => ({ configured: "configured", restored: "settings_restored", preserved: "existing_settings_kept", partially_preserved: "existing_settings_kept",
          not_installed: "not_installed", configuration_unavailable: "setup_unavailable" })[value] || "unknown";
        text("claude-client-state", "claude_code_code_claude_app_app", { code: phrase(clientState(claude?.clients?.code)), app: phrase(clientState(claude?.clients?.app)) });
        const totals = claudeMetrics?.by_route?.messages?.terminal_outcomes?.totals || claude?.requests || {};
        for (const key of ["completed", "incomplete", "failed", "cancelled"]) text(`claude-${key}`, totals[key] === undefined ? "—" : number(totals[key]));
        for (const [id, metric, unit] of [["claude-ttft", claudeMetrics?.by_route?.messages?.ttft_ms, "ms"], ["claude-speed", claudeMetrics?.by_route?.messages?.output_tokens_per_second, "token/s"]]) {
          text(id, metric?.samples > 0 ? `${Number(metric.avg).toFixed(1)} ${unit} / ${metric.samples}` : "—");
        }
      }
      renderRuntimeUsage(data);
      if (element("prediction-preference") && visible(element("prediction-preference"))) {
        const prediction = data.client_integrations?.prediction;
        text("prediction-preference", prediction ? prediction.configured ? "configured" : "not_configured" : "unknown");
        text("prediction-bridge", ({ running: "running_f4cca", recovering: "recovering", stopped: "stopped", unavailable: "unavailable_ca184" })[prediction?.bridge] || "unknown");
        text("prediction-route", prediction?.client_route === "observed" ? "observed" : "unknown");
        text("prediction-candidate", "unknown");
        setPlainText(element("prediction-note"), prediction?.reason || "");
      }
      text("updated", "snapshot_time", { time: time(Date.now()) });
    }
    let lastInstanceId = null, lastAntigravityIncidents = [];
    function observeInstance(data) {
      if (!data.instance_id || data.instance_id === lastInstanceId) return;
      const restarted = lastInstanceId !== null;
      lastInstanceId = data.instance_id;
      lastAntigravityIncidents = [];
      if (restarted) {
        latencySignature = undefined;
        const panel = element("request-latency-window");
        if (panel) panel.hidden = true;
        element("request-latency-body")?.replaceChildren();
        text("process-memory", "—");
        text("process-queues", "—");
      }
    }
    function renderRequestTables(data, { live = false } = {}) {
      if (Object.hasOwn(data, "local_privacy")) localPrivacy = data.local_privacy;
      const claudeMetrics = (data.providers?.claude || data.providers?.m365?.claude)?.requests?.performance;
      const coreMetrics = data.stream_performance;
      if (coreMetrics && visible(failedCount)) {
        const routes = [...Object.values(coreMetrics.by_route || {}), ...Object.values(claudeMetrics?.by_route || {})];
        const total = key => routes.reduce((sum, route) => sum + (route?.terminal_outcomes?.totals?.[key] || 0), 0);
        text("request-run-completed", number(total("completed")));
        text("request-run-active", number((coreMetrics.active_total || 0) + (claudeMetrics?.active_total || 0)));
        text("request-run-failed", number(total("failed")));
      }
      const hasLatency = !live
        || Object.hasOwn(data.stream_performance || {}, "recent_latency")
        || Object.hasOwn(claudeMetrics || {}, "recent_latency");
      const latencyPanel = element("request-latency-window");
      if (latencyPanel && hasLatency) {
        const recentLatency = [...(data.stream_performance?.recent_latency || []), ...(claudeMetrics?.recent_latency || [])];
        const nextLatencySignature = JSON.stringify(recentLatency.map(row => [row.application, sourceLabel(row.provider), row.headers, row.content]));
        if (nextLatencySignature !== latencySignature) {
          latencySignature = nextLatencySignature;
          latencyPanel.hidden = !recentLatency.length;
          const timing = sample => sample.samples
            ? phrase("percentile_values", { p50: Number(sample.p50).toFixed(0), p95: Number(sample.p95).toFixed(0), samples: number(sample.samples) }) : "—";
          const body = element("request-latency-body");
          body.replaceChildren(...recentLatency.map(row => tableRow([phrase(`flow_app_${row.application}`), sourceLabel(row.provider), timing(row.headers), timing(row.content)])));
        }
      }
      const sourceBody = element("source-requests-body");
      if (sourceBody && visible(sourceBody)) {
        const routes = { ...data.stream_performance?.by_route, ...claudeMetrics?.by_route };
        const sourceRows = [];
        for (const [protocol, route] of Object.entries(routes)) for (const [source, stats] of Object.entries(route.by_provider || {})) {
          const totals = stats.terminal_outcomes.totals;
          sourceRows.push([sourceLabel(source), protocol, number(stats.active), ...["completed", "incomplete", "failed", "cancelled", "unknown"].map(outcome => number(totals[outcome]))]);
        }
        const nextSourceSignature = JSON.stringify(sourceRows);
        if (nextSourceSignature !== sourceRequestsSignature) {
          sourceRequestsSignature = nextSourceSignature;
          sourceBody.replaceChildren(...sourceRows.map(values => tableRow(values)));
          if (!sourceRows.length) emptyTable("source-requests-body", 8, "no_requests_observed");
        }
      }
      if (!live || Object.hasOwn(data.stream_performance || {}, "antigravity_incidents")) {
        lastAntigravityIncidents = data.stream_performance?.antigravity_incidents || [];
      }
      const recentRequests = [...(data.stream_performance?.recent_requests || []), ...(claudeMetrics?.recent_requests || []), ...lastAntigravityIncidents];
      const seen = new Set();
      const requestDetails = recentRequests.filter(row => !row.request_id || !seen.has(row.request_id) && seen.add(row.request_id))
        .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
      issueGroups = {
        issues: [...(data.response_failures?.recent || []), ...(data.http_errors?.actionable_recent || data.http_errors?.recent || [])],
        capability: data.http_errors?.capability_recent || [],
        connection: [...(data.http_errors?.protocol_recent || []), ...(data.http_errors?.route_recent || [])],
        discovery: data.http_errors?.discovery_recent || [],
      };
      for (const rows of Object.values(issueGroups)) rows.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
      issueRequests = requestDetails;
      const kind = element("failure-kind")?.value || "issues";
      renderFailures(issueGroups[kind] || [], kind === "issues" ? requestDetails : []);
      const historyPanel = element("failure-history");
      if (historyPanel && (!live || Object.hasOwn(data.http_errors || {}, "history"))) {
        const history = data.http_errors?.history;
        const nextHistorySignature = JSON.stringify([document.documentElement?.lang, history || null]);
        if (nextHistorySignature !== failureHistorySignature) {
          failureHistorySignature = nextHistorySignature;
          historyPanel.hidden = !history?.total;
          if (history?.total) {
            writeText("failure-history-title", "failure_history_count", { count: number(history.total) });
            element("failure-history-body").replaceChildren(...history.groups.map(group => {
              const phaseKey = group.phase === "unknown" ? "unknown" : `failure_phase_${group.phase}`;
              const phaseCell = typeof group.last?.reason === "string" && group.last.reason
                ? phrase("failure_phase_reason", { phase: phrase(phaseKey), reason: group.last.reason })
                : phrase(phaseKey);
              const row = tableRow([phrase(`flow_app_${group.application}`), group.model, phaseCell,
                number(group.count), time(group.last.at, { date: true }), group.last.request_id || "—"]);
              if (group.last.client_request_id) row.lastElementChild.title = group.last.client_request_id;
              return row;
            }));
          }
        }
      }
      renderContext({ ...data.stream_performance, recent_requests: requestDetails });
    }
    function renderActivity(data) {
      observeInstance(data);
      globalThis.ccdxDashboardActivity?.update(data.model_activity, { live: true });
      globalThis.ccdxDashboardFlow?.update(data, { live: true });globalThis.ccdxToolActivity?.update(data, { live: true });
      text("version", `v${data.version || "?"}`);
      text("uptime", "pid_pid_uptime_duration", { pid: number(data.pid), duration: duration(data.uptime_ms) });
      renderRequestCounts(data);
      if (visible(element("completed"))) for (const key of ["completed", "incomplete", "failed", "cancelled"]) text(key, number(data.stream_performance?.by_route?.responses?.terminal_outcomes?.totals[key]));
      if (visible(element("claude-completed"))) for (const key of ["completed", "incomplete", "failed", "cancelled"]) text(`claude-${key}`, number(data.providers?.claude?.requests?.performance?.by_route?.messages?.terminal_outcomes?.totals[key]));
      renderRuntimeUsage(data, { live: true });renderRequestTables(data, { live: true });
    }
    function renderRuntimeUsage(data, { live = false } = {}) {
      if (element("runtime-usage") && visible(element("runtime-usage"))) {
        const usage = data.runtime_usage;
        text("runtime-usage", usage ? "records_usage_records_input_input_cache_read_cached_output_outpu" : "—",
          usage ? { records: number(usage.records), input: number(usage.input_tokens), cached: number(usage.cached_input_tokens), output: number(usage.output_tokens), partial: usage.partial_records ? " ~" : "" } : {});
        const rate = usage?.cache_hit_rate;
        text("runtime-cache-hit", Number.isFinite(rate) && rate >= 0 && rate <= 1 ? `${usage.cache_hit_rate_partial ? "~" : ""}${(rate * 100).toFixed(1)}%` : "—");
      }
      if (element("process-state") && visible(element("process-state"))) {
        setPlainText(element("process-state"), `PID ${data.pid || "—"} / ${globalThis.location?.origin || ""}`);
        if (!live && data.scope !== "summary" || data.process) {
          text("process-memory", "rss_rss_heap_heap", { rss: mib(data.process?.rss_bytes), heap: mib(data.process?.heap_used_bytes) });
        }
        if (!live && data.scope !== "summary" || data.admission) {
          text("process-queues", "codex_body_admission_active_active_queued_queued_queue_limit_lim", {
            active: number(data.admission?.activeRequests), queued: number(data.admission?.queued), limit: number(data.admission?.maxQueued) });
        }
      }
    }
    
    function renderContext(performance) {
      if (performance !== undefined) {
        contextRequests = Array.isArray(performance?.recent_requests) ? performance.recent_requests.slice(-20).reverse() : [];
        contextCompactions = performance?.by_route?.responses_compact?.terminal_outcomes?.totals || {};
      }
      const body = element("context-body");
      if (!body || !visible(body)) return;
      text("context-note", "20_latest_finished_requests_compactions_completed_completed_inco", {
        completed: number(contextCompactions.completed), incomplete: number(contextCompactions.incomplete), failed: number(contextCompactions.failed),
      });
      if (element("request-context")?.open === false || element("request-context")?.closest?.("[hidden]")) return;
      const filter = outcomeFilter?.value || "";
      const signature = JSON.stringify([contextRequests, filter, localPrivacy ? [localPrivacy.backend, localPrivacy.device] : null]);
      if (signature === contextSignature) return;
      contextSignature = signature;
      const openDetails = [...(body.querySelectorAll?.(".request-disclosure[aria-expanded=true]") || [])];
      const expanded = new Set(openDetails.map(button => button.getAttribute("data-request-key")));
      const viewport = document.defaultView;
      const focused = document.activeElement?.closest?.(".request-disclosure");
      const keepFocus = Boolean(focused && body.contains?.(focused));
      const topInView = summary => {
        if (!viewport?.scrollY || !summary) return null;
        const box = summary.getBoundingClientRect();return box.bottom > 0 && box.top < viewport.innerHeight ? box.top : null;
      };
      let reading = keepFocus ? focused : null;
      if (!reading && viewport?.scrollY) reading = openDetails.find(button => topInView(button) !== null);
      const readingKey = reading?.getAttribute("data-request-key"), readingTop = topInView(reading);
      let restoredSummary;
      body.replaceChildren();
      const matches = contextRequests.filter(request => {
        const failed = request.outcome === "failed" || request.http_status >= 400;
        return filter === "failed" ? failed : filter === "completed" ? request.outcome === "completed" && !failed : true;
      });
      for (const [rowIndex, request] of matches.entries()) {
        const context = request.context || {};
        const outcome = ["completed", "incomplete", "failed", "cancelled"].includes(request.outcome)
          ? request.outcome[0].toUpperCase() + request.outcome.slice(1) : "unknown";
        const ratio = finite(context.input_tokens) && finite(context.context_window_tokens) && Number(context.context_window_tokens) > 0
          ? `${(100 * Number(context.input_tokens) / Number(context.context_window_tokens)).toFixed(1)}%` : "—";
        const at = Date.parse(request.at);
        const totalMs = request.timings_ms?.finished;
        const app = ["codex", "codex_app", "codex_cli", "claude", "claude_app", "claude_code", "gemini_app", "api"].includes(request.application) ? request.application : "api";
        const row = tableRow([Number.isFinite(at) ? time(at) : "—", String(request.model || "unknown").slice(0, 80),
          Number.isFinite(totalMs) ? requestTime(totalMs) : "—", outcome, ""], { labels: [3] });
        const appName = document.createElement("span");
        appName.className = "recent-request-app";
        const appIcon = globalThis.ccdxIcons?.requestApp?.(app);
        if (appIcon) appName.dataset.requestApp = appIcon;
        localize(appName, `flow_app_${app}`);
        row.children[1].append(appName);
        ["time", "model", "duration", "result"].forEach((name, index) => { row.children[index].className = "recent-request-" + name; });
        const wireFailure = Number.isInteger(request.http_status) && request.http_status >= 400;
        if (request.rejection_reason) {
          if (globalThis.ccdxIcons) globalThis.ccdxIcons.set(row.children[3], "request_access_blocked", "unavailable");else localize(row.children[3], "request_access_blocked");
        } else if (globalThis.ccdxIcons) globalThis.ccdxIcons.set(row.children[3], wireFailure ? "request_http_failure" : outcome.toLowerCase(),
          wireFailure ? "failed" : globalThis.ccdxIcons.kind(outcome.toLowerCase()));
        else if (wireFailure) localize(row.children[3], "request_http_failure");
        const disclosure = document.createElement("button"), detailRow = document.createElement("tr"),
          cell = document.createElement("td"), fields = document.createElement("dl");
        const key = String(request.request_id || `${request.at || ""}/${request.provider || ""}/${request.model || ""}`).slice(0, 256);
        const id = "request-detail-" + rowIndex;
        disclosure.type = "button";
        disclosure.className = "request-disclosure";
        disclosure.setAttribute("data-request-key", key);
        disclosure.setAttribute("aria-controls", id);
        detailRow.className = "request-detail-row";
        detailRow.id = id;
        cell.colSpan = 5;
        cell.className = "request-detail-cell";
        fields.className = "request-detail-fields";
        localize(disclosure, "tools_details");
        function showDetails(open) {
          disclosure.setAttribute("aria-expanded", String(open));
          detailRow.hidden = !open;
        }
        showDetails(expanded.has(key));
        disclosure.addEventListener("click", () => showDetails(detailRow.hidden));
        if (key === readingKey) restoredSummary = disclosure;
        const queue = context.body_queue;
        const queueResult = queue?.outcome === "admitted" ? "body_queue_admitted" : queue?.outcome === "timed_out" ? "body_queue_timed_out"
          : queue?.outcome === "aborted" ? "body_queue_aborted" : "body_queue_result_unknown";
        const queueReason = queue?.reason === "upload_in_progress" ? "body_queue_upload_in_progress" : queue?.reason === "upload_growth" ? "body_queue_upload_growth"
          : queue?.reason === "exclusive_waiter" ? "body_queue_exclusive"
            : queue?.length_known === false && queue.requested_bytes === queue.limit_bytes ? "body_queue_unknown_length" : "body_queue_budget";
        const attempt = request.attempts?.at(-1);
        for (const [key, value] of [["request_id", request.request_id || "—"], ["http_status", number(request.http_status)], ["attempts", number(request.upstream_attempts)], ["model_outcome", globalThis.ccdxLanguage?.format(outcome.toLowerCase()) || outcome],
          ["time", Number.isFinite(at) ? time(at, { date: true }) : "—"],
          ["client", request.application ? phrase(`flow_app_${request.application}`) : phrase("unknown")],
          ...(request.request_host ? [["request_host", request.request_host === "t3_code" ? "T3 Code" : "Claude Code"]] : []),
          ...(request.execution_engine ? [["execution_engine", phrase(`flow_app_${request.execution_engine}`)]] : []),
          ...(Number.isFinite(request.timings_ms?.finished) ? [["request_total_time", requestTime(request.timings_ms.finished)]] : []),
          ["source", String(sourceLabel(request.provider) || "—")], ["input_tokens", number(context.input_tokens)],
          ...(Number.isSafeInteger(queue?.wait_ms) && queue.wait_ms > 0 ? [["body_queue_wait", phrase("body_queue_detail", {
            ms: number(queue.wait_ms), result: phrase(queueResult), reason: phrase(queueReason),
            reserved: mib(queue.requested_bytes), occupied: mib(queue.active_bytes), limit: mib(queue.limit_bytes),
          })]] : []),
          ...(Number.isSafeInteger(context.source_queue_ms) && context.source_queue_ms > 0 ? [["source_queue_wait", `${number(context.source_queue_ms)} ms`]] : []),
          ...(Number.isSafeInteger(attempt?.body_written_bytes) && !Number.isFinite(attempt.body_sent_ms) ? [["upstream_body_written", `${number(attempt.body_written_bytes)} / ${number(context.payload_bytes)} B`]] : []),
          ...(attempt?.transport_error ? [["upstream_transport_error", attempt.transport_error]] : []),
          ...(Number.isFinite(attempt?.body_sent_ms) ? [["upstream_request_sent", `${number(attempt.body_sent_ms - attempt.started_ms)} ms`]] : []),
          ...(Number.isFinite(attempt?.body_sent_ms) && Number.isFinite(attempt.headers_ms) ? [["upstream_wait_headers", requestTime(Math.max(0, attempt.headers_ms - attempt.body_sent_ms))]]
            : Number.isFinite(attempt?.body_sent_ms) && attempt.headers_ms === null && request.origin === "transport" && request.http_status === 504 ? [["upstream_wait_headers", phrase("upstream_no_headers")]] : []),
          ...(Number.isFinite(request.timings_ms?.first_output) ? [["request_first_output", requestTime(request.timings_ms.first_output)]] : []),
          ...["downstream_headers", "upstream_first_bytes", "upstream_first_content", "downstream_first_content"].flatMap(key =>
            Number.isFinite(request.timings_ms?.[key]) ? [[key, requestTime(request.timings_ms[key])]] : []),
          ...(context.reconnect_request_id ? [["reconnect_request_id", context.reconnect_request_id]] : []),
          ...(attempt?.client_request_id ? [["client_request_id", attempt.client_request_id]] : []),
          ...(Number.isSafeInteger(context.privacy_count) ? [["request_masking", phrase("privacy_result", { count: context.privacy_count, ms: context.privacy_ms || 0 })]] : []),
          ...(() => { const detail = privacyDiagnostic(context, request.origin);return detail && (!Number.isSafeInteger(context.privacy_count) || finite(context.privacy_pending_bytes) || finite(context.privacy_pending_windows) || Boolean(context.privacy_error) || ["failed", "cancelled", "partial", "rules_only"].includes(context.privacy_state)) ? [["privacy", detail]] : []; })(),
          ...["privacy_restored","privacy_unresolved"].flatMap(key => Number.isSafeInteger(context[key]) ? [[key, number(context[key])]] : []),
          ["wire_mib", finite(context.payload_bytes) ? `${(Number(context.payload_bytes) / 1048576).toFixed(2)} MiB` : "—"],
          ["images", number(context.images)], ["model_window", number(context.context_window_tokens)], ["input_window", ratio],
          ["output_requested", number(context.max_output_tokens_requested)], ["output_sent", number(context.max_output_tokens_sent)], ["output_used", number(context.output_tokens)],
          ["stop_reason", request.stop_reason === "max_tokens" ? phrase("stop_output_limit") : request.stop_reason === "content_filter" ? phrase("stop_content_filter") : request.stop_reason || "—"],
          ...(["conversation_model", "background_default", "background_available"].includes(context.routing_reason)
            ? [["routing_reason", phrase(`routing_${context.routing_reason}`)]] : []),
          ...(context.requested_model && context.requested_model !== request.model ? [["requested_model", context.requested_model]] : []),
          ...(["reported", "partial", "missing", "unavailable"].includes(context.usage_state) ? [["request_usage_state", globalThis.ccdxLanguage?.format("request_usage_" + context.usage_state) || context.usage_state]] : []),
          ...(context.client_tool_errors_received > 0 ? [["client_tool_errors_received", number(context.client_tool_errors_received)]] : [])]) {
          const term = document.createElement("dt"), detail = document.createElement("dd");localize(term, key);
          if (value?.key) localize(detail, value.key, value.values);else detail.textContent = value;
          if (wireFailure && key === "http_status") detail.className = "request-error-code";
          const pair = document.createElement("div");
          if (["request_id", "client_request_id", "body_queue_wait", "upstream_transport_error", "requested_model", "privacy"].includes(key)) pair.className = "request-detail-wide";
          pair.append(term, detail);fields.append(pair);
        }
        const note = document.createElement("p");
        note.className = "hint";
        localize(note, "http_2xx_model_completed");
        cell.append(fields, note);detailRow.append(cell);
        row.children[4].append(disclosure);body.append(row, detailRow);
      }
      if (restoredSummary) {
        if (keepFocus) restoredSummary.focus({ preventScroll: true });
        if (readingTop !== null) {
          const shift = restoredSummary.getBoundingClientRect().top - readingTop;
          if (Math.abs(shift) > 1) viewport.scrollBy(0, shift);
        }
      }
      if (!matches.length) emptyTable("context-body", 5, filter ? "request_history_empty" : "no_observed_request_metadata");
    }
    return { render, renderActivity, renderProviders, renderFailures, renderContext };
  }
  globalThis.ccdxDashboardStatus = { create };
})();
