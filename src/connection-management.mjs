import { previewSourceImport } from "./source-import.mjs";
import { prepareSourceAccess, accessError, CLIENT_IDS } from "./access-settings.mjs";
import { publicModelCatalog } from "./provider-metadata.mjs";
import { createConnectionPolicy } from "./connection-policy.mjs";

const validObject = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));
export function createConnectionManagement({ binding, catalogRefresh, save, discoveries, getSettings, env,
  imageModels, enabled, getSource, legacy, capabilitySupport, capabilitySupportForSync, ensureClientCapabilities, inspectPreviewCapabilities, plan, snapshot, options, permitted, sourceImpact,
  isManaged, isClosed, clientRevision, editable, syncClients, clientAccessChanged, setup, secrets, lifecycle, retire, memoryModel, enqueue, catalogVisibility, sourceAdmission }) {
  const { removeApi, prepareApiSave, applyClientSelection, applyProviderEnabled } = createConnectionPolicy({
    validObject, binding, catalogRefresh, save, discoveries, getSettings, env, imageModels, enabled, getSource, legacy,
    capabilitySupport, capabilitySupportForSync, plan, snapshot, options, permitted, sourceImpact });

  async function change(input) {
    if (isClosed()) throw accessError("ccdx_connections_closed", 503);
    if (
      !validObject(input, [
        "operation",
        "id",
        "config",
        "key",
        "allowed",
        "source",
        "enabled",
        "replacements",
        "impact_revision",
        "model",
        "auto_review_model",
        "auto_review_effort",
        "deployments",
        "default_model",
        "auto_sync",
        "image_model",
        "client_revision",
        "maximum",
      ])
    )
      throw accessError("ccdx_connections_action_invalid");
    if (
      ["client", "preview_client", "sync_client", "client_state", "image_model"].includes(input.operation) &&
      input.client_revision !== undefined &&
      (!CLIENT_IDS.includes(input.id) || input.client_revision !== clientRevision(input.id))
    )
      throw accessError("ccdx_connections_conflict", 409);
    if (
      !["client", "preview_client", "sync_client", "client_state", "image_model"].includes(input.operation) &&
      input.impact_revision !== undefined &&
      input.impact_revision !== sourceImpact(input.id).revision
    )
      throw accessError("ccdx_connections_conflict", 409);
    if (shouldInspectClaudeApp(input)) {
      await ensureClientCapabilities?.();
      if (isClosed()) throw accessError("ccdx_connections_closed", 503);
    }
    if (input.operation === "remove_m365") {
      if (!validObject(input, ["operation", "id", "impact_revision"]) || input.id !== "m365"
        || typeof input.impact_revision !== "string") throw accessError("ccdx_connections_action_invalid");
      if (enabled("m365") || CLIENT_IDS.some(id => {
        const client = binding(id);
        return client.source === "m365" || client.deployments?.some(item => item.source === "m365");
      })) throw accessError("ccdx_source_in_use", 409);
      try { legacy.removeM365SavedProfile(); }
      catch (error) {
        if (error.code === "m365_profile_busy") throw accessError("ccdx_source_busy", 409);
        throw error;
      }
      return snapshot();
    }
    if (input.operation === "source_limits") {
      if (!validObject(input, ["operation", "id", "maximum", "impact_revision"]) || !["github", "m365", ...getSettings().apis.map(api => api.id)].includes(input.id)
        || input.maximum !== null && (!Number.isSafeInteger(input.maximum) || input.maximum < 1 || input.maximum > 128)) throw accessError("ccdx_source_limit_invalid");
      const next = editable();next.source_limits ||= {};
      if (input.maximum === null) delete next.source_limits[input.id];else next.source_limits[input.id] = input.maximum;
      save(next);sourceAdmission?.configure(input.id, input.maximum);return snapshot();
    }
    if (input.operation === "image_model") {
      if (!validObject(input, ["operation", "id", "model", "client_revision"]) || input.id !== "codex"
        || !imageModels().models.some(model => model.id === input.model)) throw accessError("ccdx_api_model_unavailable");
      const next = editable();next.clients.codex.image_model = input.model;save(next);
      await syncClients(["codex"]);
      return snapshot();
    }
    if (input.operation === "sync_client") {
      if (
        !validObject(input, ["operation", "id", "client_revision"]) ||
        !CLIENT_IDS.includes(input.id) ||
        typeof input.client_revision !== "string"
      )
        throw accessError("ccdx_connections_action_invalid");
      await syncClients([input.id], { manual: true });
      return snapshot();
    }
    if (input.operation === "client_state") {
      if (
        !validObject(input, ["operation", "id", "enabled", "client_revision"]) ||
        !CLIENT_IDS.includes(input.id) ||
        typeof input.enabled !== "boolean" ||
        typeof input.client_revision !== "string"
      )
        throw accessError("ccdx_connections_action_invalid");
      const next = editable();
      next.clients[input.id].enabled = input.enabled;
      save(next);
      await syncClients([input.id]);
      if (input.id === "codex") await clientAccessChanged?.(input.enabled);
      return snapshot();
    }
    const next = editable();
    let freshRef, previousRef;
    if (input.operation === "source_access") {
      const { targets, migrateClaude } = prepareSourceAccess(input, next);
      save(next);
      await syncClients([...targets]);
      const retained = migrateClaude
        ? [...targets].filter(
            id => id !== "codex" && next.clients[id].enabled && next.clients[id].source === "m365"
          )
        : [];
      return {
        ...snapshot(),
        client_refresh: retained.filter(id => setup[id] === "configured"),
        client_review: retained.filter(id =>
          ["preserved", "partially_preserved", "manual_sync", "configuration_unavailable"].includes(setup[id])
        ),
      };
    } else if (input.operation === "remove_api") {
      previousRef = removeApi(input, next);
    } else if (input.operation === "save_api") {
      ({ input, freshRef, previousRef } = prepareApiSave(input, next));
      try {
        if (freshRef) await secrets.set(freshRef, input.key);
        save(next);
      } catch (error) {
        if (freshRef) await secrets.remove(freshRef).catch(() => {});
        throw error;
      }
    } else if (["client", "preview_client"].includes(input.operation)) {
      const previewSupport = shouldPreviewClaudeApp(input) ? await inspectPreviewCapabilities?.() : undefined;
      if (isClosed()) throw accessError("ccdx_connections_closed", 503);
      const preview = applyClientSelection(input, next, previewSupport);
      if (input.operation === "preview_client") return preview;
    } else if (input.operation === "provider") {
      applyProviderEnabled(input, next);
      if (input.id === "m365") {
        if (input.enabled) await legacy.action({ action: "on" });
        else {
          const source = await legacy.pauseM365();
          if (source) retire(source);
        }
      }
    } else throw accessError("ccdx_connections_action_invalid");
    await syncClients();
    if (input.operation === "client" && input.id === "codex")
      await clientAccessChanged?.(binding("codex").enabled);
    if (previousRef && (freshRef || input.config?.key_env || input.operation === "remove_api")) {
      lifecycle.retireSecret(input.id, previousRef);
    }
    return snapshot();
  }
  function shouldPreviewClaudeApp(input) {
    return input?.operation === "preview_client" && input.id === "claude_app" && input.enabled !== false
      && (Array.isArray(input.deployments) ? input.deployments.length > 0 : Boolean(input.source));
  }
  function shouldInspectClaudeApp(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    if (input.operation === "client") {
      return input.id === "claude_app" && input.enabled !== false
        && (Array.isArray(input.deployments) ? input.deployments.length > 0 : Boolean(input.source));
    }
    if (input.operation === "sync_client") return input.id === "claude_app" && binding("claude_app").enabled;
    if (input.operation === "client_state") return input.id === "claude_app" && input.enabled === true;
    if (input.operation === "source_access" || input.operation === "save_api") {
      return Array.isArray(input.allowed) && input.allowed.includes("claude_app") && binding("claude_app").enabled;
    }
    if (input.operation === "provider") {
      const app = binding("claude_app");
      return input.enabled === true && app.enabled
        && (app.source === input.id || Boolean(app.deployments?.some(item => item.source === input.id)));
    }
    return false;
  }
  return {
    async manageConnections(input) {
      if (!input) {
        if (binding("codex").enabled) void memoryModel.refresh();
        return snapshot();
      }
      if (validObject(input, ["operation", "content", "tool"]) && input.operation === "preview_import") {
        try {
          if (Object.hasOwn(input, "content") === Object.hasOwn(input, "tool")) throw new Error("ccdx_import_format_invalid");
          if (Object.hasOwn(input, "tool")) {
            const { discoverSourceImport } = await import("./source-discovery.mjs");
            return await discoverSourceImport(input.tool, options, getSettings().apis);
          }
          return previewSourceImport(input.content, getSettings().apis);
        }
        catch (error) { throw accessError(/^ccdx_import_[a-z_]+$/.test(error.message) ? error.message : "ccdx_import_metadata_invalid"); }
      }
      if (validObject(input, ["operation", "id"]) && input.operation === "source_catalog") {
        if (!["github", "m365", ...getSettings().apis.map(api => api.id)].includes(input.id))
          throw accessError("ccdx_connections_action_invalid");
        const source = getSource(input.id),
          registry = source?.catalog?.() ?? source?.registry?.models,
          raw = Array.isArray(registry) ? registry : registry?.data;
        return catalogVisibility({
          source: input.id,
          loaded: Array.isArray(raw),
          evidence: input.id.startsWith("api_") ? "configured" : "cached",
          access_checked: false,
          models: publicModelCatalog(raw || []).map(({ selectable, clients, ...model }) => model),
        }, input.id);
      }
      if (validObject(input, ["operation", "id"]) && input.operation === "discover") {
        const models = await catalogRefresh.refresh(input.id, true);
        return { ...snapshot(), discovered: models };
      }
      if (validObject(input, ["operation", "id"]) && input.operation === "cancel_discovery") {
        catalogRefresh.cancel(input.id);
        return snapshot();
      }
      const result = await enqueue(() => change(input));
      if (input.operation === "save_api") {
        const id =
          input.id || result.providers.find(api => !api.builtin && api.name === input.config.name)?.id;
        if (enabled(id)) void catalogRefresh.refresh(id).catch(() => {});
      } else if (input.operation === "provider" && input.enabled && input.id?.startsWith("api_"))
        void catalogRefresh.refresh(input.id).catch(() => {});
      return input.operation === "save_api" ? snapshot() : result;
    },
    action(input) {
      const mutate = ["account", "switch", "auto-review", "on", "off", "remove"].includes(input?.action);
      return mutate ? enqueue(() => action(input)) : action(input);
    },
  };
  async function action(input) {
    if (isManaged() && input.action === "auto-review" && Array.isArray(binding("codex").deployments)) {
      const c = binding("codex"),
        compiled = plan("codex");
      if (!c.enabled || input.provider !== c.source) throw accessError("ccdx_client_source_mismatch", 409);
      if (c.source === "github" && String(env.CCDX_AUTO_REVIEW_MODEL || "").trim())
        throw accessError("ccdx_review_environment_override", 409);
      const follow = input.model === "";
      const record = follow ? compiled.routes.get(compiled.defaultModel) : [...compiled.routes.values()].find(
        record => record.source === input.provider && record.upstreamModel === input.model
      );
      if (!record) throw accessError("ccdx_api_model_unavailable");
      if (input.effort && !record.model.capability.values.reasoning_efforts?.includes(input.effort))
        throw accessError("ccdx_api_effort_unavailable");
      const next = editable();
      if(follow)delete next.clients.codex.auto_review_model;
      else next.clients.codex.auto_review_model = record.model.route_id;
      next.clients.codex.auto_review_effort = input.effort || null;
      save(next);
      return snapshot();
    }
    if (
      isManaged() &&
      input.action === "auto-review" &&
      input.provider &&
      input.provider !== (binding("codex").enabled ? binding("codex").source : null)
    )
      throw accessError("ccdx_client_source_mismatch", 409);
    if (
      isManaged() &&
      input.action === "auto-review" &&
      (!binding("codex").enabled || !binding("codex").source)
    )
      throw accessError("ccdx_client_source_disabled", 503);
    if (isManaged() && ["on", "off", "remove"].includes(input.action)) {
      if (input.action === "remove" && legacy.snapshot().m365.active_requests > 0)
        throw accessError("ccdx_source_busy", 409);
      const replacements = Object.fromEntries(
        CLIENT_IDS.filter(id => binding(id).source === "m365" && binding(id).enabled).map(id => [id, null])
      );
      await change({
        operation: "provider",
        id: "m365",
        enabled: input.action === "on",
        replacements,
      });
      if (input.action === "remove") legacy.removeM365SavedProfile();
      return snapshot();
    }
    if (isManaged() && input.action === "switch" && !binding("codex").enabled)
      throw accessError("ccdx_client_source_disabled", 503);
    const { history_isolation, ...clientInput } = binding("codex");
    if (input.action === "switch" && input.provider?.startsWith("api_")) {
      await change({
        operation: "client",
        id: "codex",
        ...clientInput,
        deployments: null,
        default_model: null,
        source: input.provider,
        model: input.model,
        auto_review_model: input.auto_review_model,
        auto_review_effort: input.auto_review_effort,
      });
      return snapshot();
    }
    if (input.action === "auto-review" && isManaged() && binding("codex").source !== "github") {
      await change({
        operation: "client",
        id: "codex",
        ...clientInput,
        auto_review_model: input.model,
        auto_review_effort: input.effort,
      });
      return snapshot();
    }
    if (input.action === "auto-review" && isManaged() && legacy.selection().codex !== "github")
      await legacy.action({ action: "switch", provider: "github" });
    if (isManaged() && input.action === "switch" && !enabled(input.provider))
      throw accessError("ccdx_client_source_disabled", 503);
    const result = await legacy.action(input);
    if (isManaged() && input.action === "switch") {
      const next = editable();
      if (next.clients.codex.source !== input.provider) next.clients.codex.history_isolation = true;
      next.clients.codex.allowed = [...new Set([...next.clients.codex.allowed, input.provider])];
      next.clients.codex.source = input.provider;
      next.clients.codex.deployments = null;
      next.clients.codex.default_model = null;
      for (const key of ["model", "auto_review_model", "auto_review_effort"])
        delete next.clients.codex[key];
      if (input.provider === "m365") Object.assign(next.clients.codex, legacy.selection().m365);
      save(next);
      await syncClients(["codex"]);
    }
    return result;
  }
}
