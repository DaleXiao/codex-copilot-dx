import { createHmac, randomBytes } from "node:crypto";
import { accessError } from "./access-settings.mjs";
import { abortError } from "./async-signal.mjs";
import { gatewayClient } from "./client-gateway-keys.mjs";
import { claudeAppContractKey } from "./claude-app-contract.mjs";
import { createClaudeGatewayHandler } from "./claude-gateway.mjs";
import { codexClientCatalog, codexSourceCatalog } from "./clients/codex-models.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { requestApplication } from "./request-application.mjs";
import { markUpstreamStarted } from "./stream-performance.mjs";

const EMPTY_CATALOG_REFRESH_COOLDOWN_MS = 30_000;

function waitForRecovery(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createConnectionRouting({ legacy, legacyClaudeAccess, isManaged, isClosed = () => false, now = Date.now, syncClients,
  getSettings, binding, plan, permitted, getSource, resolveDeployment, codexAccessMode, codexRequiresKey, requireCodexKey, identities,
  track, guardConversation, messagesTransfer, acquireClaudeRequest, privacy, env, log, lastClients, capabilitySupport, applicationEvidence }) {
  const handlers = new Map();
  const recoveryFlights = new Map();
  const recoveryCooldownUntil = new Map();
  const reviewSessions = new Map(), reviewSalt = randomBytes(32);
  function recoveryAction(sourceId) {
    if (sourceId === "github" && typeof legacy.refreshGithubCatalog === "function") return () => legacy.refreshGithubCatalog();
    if (sourceId === "m365") {
      const source = getSource(sourceId);
      if (typeof source?.refresh === "function") return () => source.refresh();
    }
    return null;
  }
  function noteRecoveryCooldown(key, until) {
    recoveryCooldownUntil.delete(key);
    recoveryCooldownUntil.set(key, until);
    while (recoveryCooldownUntil.size > 64) recoveryCooldownUntil.delete(recoveryCooldownUntil.keys().next().value);
  }
  async function recoverEmptyCodexCatalog(c, { signal } = {}) {
    if (isClosed()) return null;
    if (signal?.aborted) throw abortError(signal);
    const actions = new Map();
    for (const { source } of c.deployments) {
      if (actions.has(source) || !permitted("codex", source)) continue;
      const action = recoveryAction(source);
      if (action) actions.set(source, action);
    }
    const sources = [...actions.keys()];
    if (!sources.length) return null;
    const initialProfiles = new Map(sources.map(id => [id, getSource(id)?.profileId?.() || ""]));
    const flights = [];
    const currentTime = now();
    for (const sourceId of sources) {
      const profileId = initialProfiles.get(sourceId);
      const key = `${sourceId}:${profileId}`;
      let flight = recoveryFlights.get(key);
      if (!flight) {
        if (currentTime < (recoveryCooldownUntil.get(key) || 0)) continue;
        markUpstreamStarted(false);
        flight = Promise.resolve()
          .then(actions.get(sourceId))
          .catch(() => {})
          .then(() => {
            if (isClosed() || binding("codex") !== c) return;
            if ((getSource(sourceId)?.profileId?.() || "") !== profileId) return;
            if (plan("codex").models.length > 0) {
              recoveryCooldownUntil.delete(key);
              queueMicrotask(() => {
                if (!isClosed()) void syncClients?.(["codex"]).catch(() => {});
              });
            } else {
              noteRecoveryCooldown(key, now() + EMPTY_CATALOG_REFRESH_COOLDOWN_MS);
            }
          })
          .finally(() => {
            if (recoveryFlights.get(key) === flight) recoveryFlights.delete(key);
          });
        recoveryFlights.set(key, flight);
      }
      flights.push(flight);
    }
    if (!flights.length) return null;
    await waitForRecovery(Promise.all(flights), signal);
    if (isClosed() || binding("codex") !== c) return null;
    if (!sources.every(id => (getSource(id)?.profileId?.() || "") === initialProfiles.get(id))) return null;
    return plan("codex");
  }
  const reviewSession = (headers, app) => {
    const id = headers.session_id || headers["session-id"] || headers["x-conversation-id"];
    return typeof id === "string" && id.length > 0 && id.length <= 512 && !/[\x00-\x1f\x7f]/.test(id)
      ? createHmac("sha256", reviewSalt).update((app || "codex") + "\0" + id).digest("hex") : null;
  };
  function requireSource(clientId, id) {
    if (!permitted(clientId, id)) throw accessError("ccdx_client_source_disabled", 503);
    if (id === "m365" && legacy.snapshot().m365.account_change_in_flight)
      throw accessError("m365_account_busy", 409);
    const source = getSource(id);
    if (!source) throw accessError("ccdx_api_not_ready", 503);
    return source;
  }
  function validateConversation(body, headers, source, signal, client = "codex") {
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    if (
      isManaged() &&
      (binding(client).history_isolation || source?.id.startsWith("api_") || client === "claude_app")
    ) {
      const transfer =
        client === "claude_app"
          ? {
              profiles: [...new Set(plan(client).models.map(model => model.source_id))].map(id =>
                getSource(id).profileId("messages")
              ),
              prepare: input =>
                messagesTransfer.prepare({
                  ...input,
                  countTokens: currentRequestContext()?.route === "messages_count_tokens",
                }),
            }
          : undefined;
      return guardConversation(
        client,
        source.profileId(client === "codex" ? "responses" : "messages"),
        body,
        headers,
        identities()[client],
        transfer,
        signal
      );
    }
  }
  return { requireSource, methods: {
    current(req) {
      if (!isManaged()) return legacy.current();
      const mode = codexAccessMode();
      if (mode === "paused" || mode === "disabled") throw accessError("ccdx_client_source_disabled", 503);
      const c = binding("codex"),
        compiled = plan("codex");
      if (Array.isArray(c.deployments) && req?.method === "GET") {
        if (codexRequiresKey()) requireCodexKey(req);
        let activeCompiled = compiled;
        const catalogPayload = () => ({
          data: activeCompiled.models.map(model => ({ ...model, id: model.public_id })),
        });
        const target = {
          id: "connections",
          get catalogScope() { return activeCompiled; },
          registry: { models: catalogPayload() },
          client: {
            listModels: async ({ signal } = {}) => {
              if (!activeCompiled.models.length) {
                const refreshed = await recoverEmptyCodexCatalog(c, { signal });
                if (refreshed) {
                  activeCompiled = refreshed;
                  if (activeCompiled.models.length) {
                    target.codexCatalog = codexClientCatalog(activeCompiled, () => getSource("github")?.registry?.models);
                  }
                }
              }
              return { status: 200, body: JSON.stringify(catalogPayload()) };
            },
          },
          codexCatalog: codexClientCatalog(activeCompiled, () => getSource("github")?.registry?.models),
        };
        return target;
      }
      if (Array.isArray(c.deployments) && compiled.defaultUnavailable) {
        if (req && codexRequiresKey()) requireCodexKey(req);
        // Admission uses the common handler; resolveCodex must resolve the
        // explicitly requested model before any provider request is opened.
        return null;
      }
      const source = requireSource(
        "codex",
        Array.isArray(c.deployments) ? compiled.routes.get(compiled.defaultModel)?.source : c.source
      );
      if (source?.id.startsWith("api_") && req) requireCodexKey(req);
      return req?.method === "GET" && source?.configuredModels && source.id.startsWith("api_")
        ? { ...source, codexCatalog: codexSourceCatalog(source) }
        : source;
    },
    hasModelBindings(client = "codex") {
      return isManaged() && Array.isArray(binding(client).deployments);
    },
    resolveCodex(body, req) {
      if (!isManaged()) return null;
      const mode = codexAccessMode();
      if (mode === "paused" || mode === "disabled") throw accessError("ccdx_client_source_disabled", 503);
      const codex = binding("codex");
      if (!Array.isArray(codex.deployments)) return null;
      if (codexRequiresKey()) requireCodexKey(req);
      const context = currentRequestContext(), review = body.model === "codex-auto-review";
      const override = review && codex.source === "github" ? String(env.CCDX_AUTO_REVIEW_MODEL || "").trim() : "";
      const key = !override && !codex.auto_review_model && (review || context?.purpose === "conversation") ? reviewSession(req.headers, context?.application) : null;
      let requested = body.model;
      if (review) {
        const compiled = plan("codex"), remembered = key && reviewSessions.get(key);
        if (override) {
          const selected = [...compiled.routes.values()].find(record => record.source === "github"
            && (record.upstreamModel === override || record.model.route_id === override));
          if (!selected) throw accessError("ccdx_api_model_unavailable", 503);
          requested = selected.model.route_id;
        } else {
          const candidate = remembered && Date.now() - remembered.at <= 1800000 && compiled.routes.get(remembered.route);
          const sameProfile = candidate && typeof remembered.profile === "string" && candidate.provider.profileId?.("responses") === remembered.profile;
          requested = codex.auto_review_model || (sameProfile ? remembered.route : compiled.defaultModel);
        }
        delete body.service_tier;
      }
      const record = resolveDeployment("codex", requested);
      if (review) {
        const supports = record.model.capability.values.reasoning_efforts || [];
        const configured = !override || codex.auto_review_model === requested ? codex.auto_review_effort : undefined;
        const chosen = configured && supports.includes(configured) ? configured
          : body.reasoning?.effort === undefined && supports.includes("low") ? "low" : undefined;
        if (chosen) body.reasoning = { ...body.reasoning, effort: chosen };
      } else if (key && context) context.noteReviewModel = () => {
        reviewSessions.delete(key);
        reviewSessions.set(key, { route: record.model.route_id, profile: record.provider.profileId?.("responses"), at: Date.now() });
        if (reviewSessions.size > 256) reviewSessions.delete(reviewSessions.keys().next().value);
      };
      if (context) {
        context.finishProvider?.();
        context.finishProvider = track(record.provider);
        context.provider = record.provider.id;
        context.streamPerformance?.setProvider?.(record.provider.id);
        Object.assign(context, this.historyContext(req.headers, record.provider));
      }
      body.model = record.upstreamModel;
      return record.provider;
    },
    track,
    validateConversation,
    historyContext(headers, target) {
      if (target.id === "connections") return {};
      if (!target.id.startsWith("api_")) return legacy.historyContext(headers, target);
      // Opaque Responses state never transfers to another API/key/configuration.
      return { historyNamespace: target.profileId() };
    },
    async handleClaude(req, res) {
      const caller = currentRequestContext();
      if (caller && !caller.application) caller.application = requestApplication(req.headers, "claude");
      const catalogRequest = req.method === "GET" && /^\/v1\/models(?:\?|$)/.test(req.url);
      if (!isManaged()) {
        if (catalogRequest) applicationEvidence?.notice(req, res, "claude_app", "catalog");
        if (!legacyClaudeAccess) throw accessError("ccdx_client_source_disabled", 503);
        return legacy.handleClaude(req, res);
      }
      if (!getSettings().claude_private_keys) {
        if (catalogRequest) applicationEvidence?.notice(req, res, "claude_app", "catalog");
        if (["claude_app", "claude_code"].every(id => permitted(id, "m365") && binding(id).source === "m365"))
          return legacy.handleClaude(req, res);
        throw accessError("ccdx_client_source_disabled", 503);
      }
      const id = gatewayClient(req.headers, identities());
      if (!id || id === "codex") throw accessError("ccdx_client_credential_required", 401);
      if (caller) {
        caller.verifiedApplication = id;
        caller.application = id;
      }
      if (id === "claude_app" && catalogRequest) applicationEvidence?.notice(req, res, id, "catalog");
      const compiled = plan(id);
      if (!binding(id).enabled || !compiled.models.length)
        throw accessError("ccdx_client_source_disabled", 503);
      // A request resolves once after its bounded body read. Its source and
      // capability snapshot stay pinned while catalogs/configuration change.
      const catalog = { id: "connections", configuredModels: true, models: () => compiled.models };
      const appContract = id === "claude_app" ? capabilitySupport?.app_contract : undefined;
      const contractKey = claudeAppContractKey(appContract);
      let cached = handlers.get(id);
      if (cached?.compiled !== compiled || cached?.contractKey !== contractKey) {
        const handler = createClaudeGatewayHandler({
          provider: catalog,
          acquireRequest: acquireClaudeRequest,
          apiKey: identities()[id],
          privacy,
          compaction: legacy.compaction,
          privacyClient: id,
          env,
          log,
          performance: legacy.claudePerformance,
          desktopAliases: id === "claude_app",
          appContract,
          messagesSystemMode: id === "claude_app" ? "legacy" : "passthrough",
          resolveRequest(body) {
            const record = resolveDeployment(id, body.model),
              finish = track(record.provider);
            return {
              provider: record.provider,
              model: record.upstreamModel,
              capability: record.model.capability,
              effortDefault: record.effortDefault,
              finish,
            };
          },
          validateConversation: (body, headers, source, signal) => validateConversation(body, headers, source, signal, id),
          onRequest(_event, req) {
            lastClients[id] = new Date().toISOString();
            if (id === "claude_app") applicationEvidence?.accept(req, id, "inference");
          },
        });
        cached = { compiled, contractKey, handler };
        handlers.set(id, cached);
      }
      const headers = req.headers;
      req.headers = { ...headers, "x-ccdx-client": id === "claude_app" ? "claude-app" : "claude-code" };
      try {
        return await cached.handler(req, res);
      } finally {
        req.headers = headers;
      }
    },
  } };
}
