import { createHash } from "node:crypto";
import { proveUpstreamNotSent, sourceTransport, upstreamProvenNotSent } from "../source-transport.mjs";
import { SOURCE_HTTP_CLIENT, sourceResponseFeedback, cancelSourceResponse, notifyUpstreamErrorHeaders } from "../source-response.mjs";
import { createRoutePlan } from "../route-plan.mjs";
import { accessError, supportsClientProtocols } from "../access-settings.mjs";
import { publicModelCatalog } from "../provider-metadata.mjs";
import { uniqueModelEntries } from "../model-catalog.mjs";
import { claudeModelEntries } from "../claude-models.mjs";
import { prepareResponsesPayload } from "../image-optimization.mjs";
import { enforceResponsesPayloadByteBudget } from "../responses-byte-budget.mjs";
import { MAX_UPSTREAM_MODEL_CATALOG_BYTES, MAX_UPSTREAM_ERROR_BODY_BYTES, readBoundedResponseText } from "../http-transport.mjs";
import { markUpstreamHeaders } from "../stream-performance.mjs";
import { createApiNetwork } from "./api-network.mjs";
import { checkedApiKey } from "../api-secrets.mjs";
import { transportErrorDetails } from "../operation-error.mjs";
import { readSafeUpstreamReason, UPSTREAM_LIMIT_KIND } from "../safe-upstream-error.mjs";
import { resolveModelCapabilities, deploymentRevision, constrainModelRequest } from "../model-capabilities.mjs";
import { apiModelMetadata } from "./api-model-metadata.mjs";
import { markRequestObservation } from "../stream-performance.mjs";
import { createAbortAwareSingleflight } from "../bounded-result-cache.mjs";
import { createApiTokenCounter } from "./api-token-count.mjs";
import { apiModelDisplay } from "../api-model-display.mjs";
import { adaptCallLessContext, CALL_LESS_TOOL_RETRIED, normalizeCallLessToolOutputs, regroupImageToolOutputs } from "../responses-tool-output.mjs";
import { adaptMessagesToolSchemas, hasRootToolSchema, MESSAGES_TOOL_GUARD } from "../messages-tool-schema.mjs";
import {
  adaptGeminiThinkingBudget,
  flattenGeminiToolTypeLists,
  hasGeminiThinkingBudget,
  hasToolSchemaTypeArray,
} from "../gemini-compat.mjs";
import { loadRuntimeConfig } from "../runtime-config.mjs";
import { currentRequestContext } from "../request-context.mjs";
import { redactDiagnosticText } from "../diagnostic-text.mjs";
import { createProviderCooldown, confirmedNetworkFailure } from "../provider-cooldown.mjs";
import { SOURCE_LIMIT_EVIDENCE, sourceLimitFeedback } from "../source-admission.mjs";
import { upstreamRetryAfter } from "../upstream-headers.mjs";
import { createClaudeHealthProbes } from "./claude-health-probes.mjs";
import { omitOptionalHostedSearch, omitToolChoiceWithoutTools, responsesBodyUsesCustomTools } from "../responses-bridge.mjs";
import { compactionInputWithoutTrigger } from "../responses-compaction.mjs";
import { applyLearnedSamplingPolicy, planSamplingRetry, samplingThinkingState } from "../sampling-compat.mjs";

const paths = { messages: "/v1/messages", responses: "/v1/responses", chat: "/v1/chat/completions", gemini: "/v1beta/models:generateContent" };
const geminiModelId = id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,139}$/.test(id) && !id.includes("..");
export function apiCatalog(config, env = process.env) {
  const revision = deploymentRevision(config, env);
  return config.models.map(model => { const protocol_capabilities = Object.fromEntries(model.protocols.map(protocol => [protocol, resolveModelCapabilities(model, { revision, protocol })]));
    const capability = protocol_capabilities[model.protocols.includes("messages") ? "messages" : model.protocols[0]];return ({ id: model.id, name: model.id,
    supported_endpoints: model.protocols.map(api => paths[api]), model_picker_enabled: true, policy: { state: "enabled" },
    capability, protocol_capabilities }); });
}
export function createApiProvider({ config, secrets, env = process.env, platform = process.platform, networkFactory = createApiNetwork, modelDisplay = () => ({}), now = Date.now, errorCapture } = {}) {
  const cooldowns = Object.fromEntries(Object.keys(paths).map(protocol => [protocol, createProviderCooldown({ now })]));
  const catalog = apiCatalog(config, env);
  const fingerprint = config.key_env ? createHash("sha256").update(env[config.key_env] || "").digest("hex") : "";
  const generation = parseInt(createHash("sha256").update(JSON.stringify(config) + fingerprint).digest("hex").slice(0, 8), 16);
  const profiles = Object.fromEntries(Object.keys(paths).map(protocol => [protocol, `api:${config.id}:${createHash("sha256").update(JSON.stringify({
    endpoint: config.endpoints[protocol] ? new URL(config.endpoints[protocol]).href : null, key: config.secret_ref || fingerprint, auth: protocol === "messages" ? config.auth_header : protocol === "gemini" ? "x-goog-api-key" : "bearer",
  })).digest("hex").slice(0, 24)}`]));
  const profile = config.endpoints.responses ? profiles.responses : config.endpoints.chat ? profiles.chat : profiles.responses;
  const admissionAccount = `api:${config.id}:${config.secret_ref || fingerprint}`;
  const admissionRevision = createHash("sha256").update(JSON.stringify(profiles)).digest("hex");
  const normalizedBaseUrl = config.base_url.replace(/\/+$/, "");
  const parsedBaseUrl = new URL(config.base_url);
  const modelsUrl = normalizedBaseUrl + "/models", geminiModelsUrl = config.endpoints.gemini && new URL(config.endpoints.gemini).href;
  const fallbackModelsCandidate = /\/v\d+(?:alpha|beta)?$/i.test(parsedBaseUrl.pathname.replace(/\/+$/, "")) ? null : normalizedBaseUrl + "/v1/models";
  const fallbackModelsUrl = fallbackModelsCandidate
    && new URL(fallbackModelsCandidate).origin === parsedBaseUrl.origin
    && new URL(fallbackModelsCandidate).protocol === "https:"
    && new URL(fallbackModelsCandidate).href !== new URL(modelsUrl).href
    ? fallbackModelsCandidate : null;
  const responsesUrl = config.endpoints.responses && new URL(config.endpoints.responses);
  const kimiResponses = responsesUrl?.origin === "https://api.kimi.com" && responsesUrl.pathname === "/coding/v1/responses";
  const targets = [...Object.values(config.endpoints), modelsUrl];
  if (fallbackModelsUrl && !targets.includes(fallbackModelsUrl)) targets.push(fallbackModelsUrl);
  if (config.endpoints.messages) targets.push(config.endpoints.messages.replace(/\/+$/, "") + "/count_tokens");
  if (config.endpoints.responses) targets.push(config.endpoints.responses.replace(/\/+$/, "") + "/compact");
  let network, closed = false;
  const initialization = createAbortAwareSingleflight(), lifetime = new AbortController();
  const healthProbes = createClaudeHealthProbes();
  const retiring = new Set();
  const budgetRefusedModels = new Set();
  const typeListRefusedModels = new Set();
  const samplingOverrides = new Map();
  const rememberBounded = (set, key) => {
    if (!key) return;
    if (set.size >= 128 && !set.has(key)) set.delete(set.values().next().value);
    set.add(key);
  };
  const rememberSamplingOverride = (scopeKey, field, rule) => {
    if (!scopeKey || !field || !rule) return;
    const existing = samplingOverrides.get(scopeKey);
    if (existing) {
      samplingOverrides.delete(scopeKey);
      samplingOverrides.set(scopeKey, { ...existing, [field]: rule });
      return;
    }
    if (samplingOverrides.size >= 128) samplingOverrides.delete(samplingOverrides.keys().next().value);
    samplingOverrides.set(scopeKey, { [field]: rule });
  };
  const forgetSamplingOverrides = (scopeKey, fields) => {
    const existing = samplingOverrides.get(scopeKey);
    if (!existing) return;
    const next = { ...existing };
    for (const field of fields) delete next[field];
    if (Object.keys(next).length) samplingOverrides.set(scopeKey, next);
    else samplingOverrides.delete(scopeKey);
  };
  const codexProtocol = model => model?.protocol_capabilities.responses ? "responses" : model?.protocol_capabilities.chat ? "chat" : null;
  const registry = { models: { data: catalog.filter(codexProtocol) }, source: "configured", generation };
  const getNetwork = async signal => {
    if (closed) throw accessError("ccdx_api_closed", 503);
    if (network && (network.healthy?.() ?? true)) return network;
    const previous = network;network = null;
    if (previous?.retire) {
      retiring.add(previous);
      void Promise.resolve(previous.retire()).then(() => retiring.delete(previous), () => { previous.close();retiring.delete(previous); });
    } else previous?.close();
    return initialization.run("network", sharedSignal => networkFactory({ targets, geminiModelsUrl, env, platform, signal: AbortSignal.any([sharedSignal, lifetime.signal]) })
      .then(value => { if (closed || sharedSignal.aborted) { value.close();throw accessError("ccdx_api_closed", 503); }network = value;return value; }), { signal });
  };
  let messageAliases;
  const selected = (id, api) => {
    if (api === "messages" && !messageAliases) messageAliases = new Map(claudeModelEntries(catalog).map((entry, index) => [entry.name, catalog[index]]));
    const model = api === "messages" && messageAliases.get(id) || catalog.find(model => model.id === id);
    if (!model?.supported_endpoints.includes(paths[api])) throw accessError("ccdx_api_model_unavailable");return model;
  };
  async function request(url, body, options = {}, api = "responses") {
    if (closed) throw accessError("ccdx_api_closed", 503);
    if (config.key_env && !env[config.key_env]) throw accessError("ccdx_api_environment_key_missing", 503);
    const key = config.key_env ? checkedApiKey(env[config.key_env]) : await initialization.run("credential", () => secrets.get(config.secret_ref),
      { signal: options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal });
    const stream = api === "gemini" ? options.geminiStream === true : body?.stream === true;
    const requestModel = api === "gemini" ? options.geminiModel : body?.model;
    const headers = { "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" };
    if (api === "gemini") headers["x-goog-api-key"] = key;
    else if (api === "messages" && config.auth_header === "x-api-key") headers["x-api-key"] = key;
    else headers.Authorization = `Bearer ${key}`;
    if (api === "messages") {
      headers["anthropic-version"] = "2023-06-01";
      for (const name of ["anthropic-version", "anthropic-beta"]) { const value = options.headers?.[name];if (typeof value === "string" && value.length < 8192 && !/[\r\n]/.test(value)) headers[name] = value; }
    }
    let samplingScopeKey = null;
    let appliedSamplingFields = [];
    if (body && !options.countTokens) {
      const capability = catalog.find(model => model.id === requestModel)?.protocol_capabilities[api];
      if (typeListRefusedModels.has(`${api}\0${requestModel || ""}`)) {
        const flattened = flattenGeminiToolTypeLists(body);
        if (flattened !== body) { body = flattened;options = { ...options, bodyText: undefined }; }
      }
      const constrained = api === "gemini" ? { body, applied: [] } : constrainModelRequest(body, capability, api);
      if (constrained.body !== body) { body = constrained.body;options = { ...options, bodyText: undefined }; }
      if (api === "responses" || api === "chat") {
        const sanitized = omitToolChoiceWithoutTools(body, { dropNone: api === "chat" });
        if (sanitized !== body) { body = sanitized;options = { ...options, bodyText: undefined }; }
      }
      const samplingOperation = options.samplingOperation || "generate";
      samplingScopeKey = `${api}:${samplingOperation}\0${requestModel || ""}\0${samplingThinkingState(api, body)}`;
      const learnedSampling = samplingOverrides.get(samplingScopeKey);
      if (learnedSampling) {
        const adaptedSampling = applyLearnedSamplingPolicy(body, api, learnedSampling);
        if (adaptedSampling.body !== body) {
          body = adaptedSampling.body;
          appliedSamplingFields = adaptedSampling.appliedFields;
          options = { ...options, bodyText: undefined };
        }
      }
      markRequestObservation({ capability_revision: capability?.revision, capability_constraints: constrained.applied.join(",") || "none" });
      markRequestObservation({ context_window_tokens: capability?.values.context_window });
    }
    const serialized = body ? options.bodyText ?? JSON.stringify(body) : undefined;
    if (serialized !== undefined) headers["Content-Length"] = String(Buffer.byteLength(serialized));
    const wire = { key, stream, requestModel, headers, serialized, samplingScopeKey, appliedSamplingFields };
    if (api === "messages" && options.onClaudeHealthProbe && !options.countTokens && !stream) {
      return healthProbes.run({ url, headers, bodyText: serialized, signal: options.signal, record: options.onClaudeHealthProbe,
        maxResponseBytes: loadRuntimeConfig(env).maxUpstreamResponsesResponseBytes, errorBodyTimeoutMs: options.errorBodyTimeoutMs }, signal => sendRequest(url, body, {
        ...options, signal: AbortSignal.any([signal, lifetime.signal]),
        onUpstreamStart() { if (!options.signal?.aborted) options.onUpstreamStart?.(); },
        onUpstreamErrorHeaders(status) { if (!options.signal?.aborted) options.onUpstreamErrorHeaders?.(status); },
      }, api, wire));
    }
    return sendRequest(url, body, options, api, wire);
  }
  async function sendRequest(url, body, options, api, { key, stream, requestModel, headers, serialized, samplingScopeKey, appliedSamplingFields = [] }) {
    const cooldown = body && !options.countTokens ? cooldowns[api] : null;
    const recovery = cooldown?.enter();let observed = false, retryRequest = null;
    try {
      let prepared;
      try { prepared = !closed && network && (network.healthy?.() ?? true) ? network : await getNetwork(options.signal); }
      catch (error) { throw proveUpstreamNotSent(error); }
      const generation = api === "gemini" ? body?.generationConfig : undefined;
      const thinkingLevel = generation?.thinkingConfig?.thinkingLevel;
      const dispatchFetch = async (targetUrl, init) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          let transport = attempt === 0 ? prepared : null;
          if (!transport || closed || !(transport.healthy?.() ?? true)) {
            try { transport = !closed && network && (network.healthy?.() ?? true) ? network : await getNetwork(options.signal); }
            catch (error) { throw proveUpstreamNotSent(error); }
          }
          if (!(transport.healthy?.() ?? true) && attempt === 0) continue;
          return transport.fetch(targetUrl, init);
        }
      };
      const result = await sourceTransport(options, { send: dispatchFetch, args: [url, { method: body ? "POST" : "GET", headers, body: serialized, signal: options.signal }],
        model: requestModel, bodyText: serialized, stream, observe: Boolean(body && options.observeUpstream !== false),
        evidence: body && !options.countTokens ? { max_output_tokens_sent: api === "messages" ? body.max_tokens : api === "chat" ? body.max_completion_tokens :
          api === "gemini" ? generation?.maxOutputTokens : body.max_output_tokens,
          reasoning_effort_sent: api === "messages" ? body.output_config?.effort : api === "chat" ? body.reasoning_effort :
            api === "gemini" ? typeof thinkingLevel === "string" ? thinkingLevel.toLowerCase() : undefined : body.reasoning?.effort } : undefined });
      const temporary = result.status === 502 || result.status === 503 || result.status === 504;
      let retryAfterMs = 0;
      if (temporary) { const retry = result.headers.get("retry-after");retryAfterMs = /^\d{1,8}$/.test(retry || "") ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - now()); }
      cooldown?.complete(recovery, temporary, false, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);observed = true;
      if (result.status >= 300 && result.status < 400) { await cancelSourceResponse(result).catch(() => {});throw accessError("ccdx_api_redirect_refused", 502); }
      if (!result.ok) {
        const adapted = api === "responses" && [400, 422].includes(result.status) && !options.compatibilityRetried && !options.skipCallLessRetry
          ? normalizeCallLessToolOutputs(body) : null;
        const schemaCandidate = api === "messages" && !options.countTokens && [400, 422].includes(result.status)
          && !options.compatibilityRetried && hasRootToolSchema(body);
        const adaptiveThinkingCandidate = api === "messages" && !options.countTokens && [400, 422].includes(result.status)
          && !options.compatibilityRetried && body?.thinking?.type === "disabled";
        const budgetCandidate = api === "gemini" && !options.countTokens && [400, 422].includes(result.status)
          && !options.compatibilityRetried && hasGeminiThinkingBudget(body);
        const typeListCandidate = !options.countTokens && [400, 422].includes(result.status)
          && !options.compatibilityRetried && hasToolSchemaTypeArray(body);
        const samplingCandidate = Boolean(body) && !options.countTokens && [400, 422].includes(result.status)
          && !options.compatibilityRetried;
        const hasRetryCandidate = Boolean(adapted || schemaCandidate || adaptiveThinkingCandidate || budgetCandidate || typeListCandidate || samplingCandidate);
        if (!hasRetryCandidate) notifyUpstreamErrorHeaders(result, options.onUpstreamErrorHeaders);
        const context = currentRequestContext();
        const finishCapture = options.countTokens ? null : errorCapture?.claim(config.id, requestModel, api, result.status, context?.requestId);
        let reason, sourceLimit;
        try {
          reason = await readSafeUpstreamReason(result, { signal: options.signal, missingCallId: Boolean(adapted), rootToolSchema: schemaCandidate,
            adaptiveThinking: adaptiveThinkingCandidate,
            geminiThinkingBudget: budgetCandidate, geminiTypeList: typeListCandidate,
            samplingRefusal: samplingCandidate,
            onSourceLimit: value => { sourceLimit = sourceLimitFeedback(result.status, result.headers, value, now());sourceResponseFeedback(result, value); },
            ...(finishCapture ? { diagnosticRedact: text => text.replaceAll(key, "[redacted]") } : {}) });
        } finally {
          const retained = finishCapture?.(reason?.diagnostic_message);
          if (retained && reason?.diagnostic_message) context?.onHttpError?.({ diagnostic_message: reason.diagnostic_message });
        }
        if (adapted && reason?.code === "ccdx_missing_call_id") {
          retryRequest = { body: adapted, marker: CALL_LESS_TOOL_RETRIED, value: true };
        } else if (schemaCandidate && reason?.code === "ccdx_tool_schema_root_unsupported") {
          const compatibility = await adaptMessagesToolSchemas(body, { maxBytes: loadRuntimeConfig(env).maxSseBufferBytes });
          options.signal?.throwIfAborted();
          if (compatibility) {
            retryRequest = { body: compatibility.body, marker: MESSAGES_TOOL_GUARD, value: compatibility.guard };
          }
        } else if (adaptiveThinkingCandidate && reason?.code === "ccdx_thinking_disabled_unsupported") {
          const { thinking: _omitted, ...withoutThinking } = body;
          retryRequest = { body: withoutThinking };
        } else if (budgetCandidate && reason?.code === "ccdx_gemini_thinking_budget_unsupported") {
          rememberBounded(budgetRefusedModels, requestModel);
          const efforts = catalog.find(model => model.id === requestModel)?.protocol_capabilities?.gemini?.values?.reasoning_efforts;
          const adaptedBudget = adaptGeminiThinkingBudget(body, { modelId: requestModel, advertisedEfforts: efforts, force: true });
          if (adaptedBudget !== body) retryRequest = { body: adaptedBudget };
        } else if (typeListCandidate && reason?.code === "ccdx_gemini_type_list_unsupported") {
          const flattened = flattenGeminiToolTypeLists(body);
          if (flattened !== body && !hasToolSchemaTypeArray(flattened)) {
            rememberBounded(typeListRefusedModels, `${api}\0${requestModel || ""}`);
            retryRequest = { body: flattened };
          } else {
            reason = {
              ...reason,
              message: "The source requires a single type per tool schema node, and one or more tool schema type lists could not be losslessly converted without dropping constraints.",
            };
          }
        } else if (samplingCandidate && reason?.code === "ccdx_sampling_parameter_refused" && reason.sampling_refusal) {
          const planned = planSamplingRetry(body, api, reason.sampling_refusal);
          if (planned && samplingScopeKey) {
            rememberSamplingOverride(samplingScopeKey, reason.sampling_refusal.field, planned.rule);
            retryRequest = { body: planned.body, learnedSampling: { scopeKey: samplingScopeKey, field: reason.sampling_refusal.field } };
          }
        }
        if (!retryRequest && [400, 422].includes(result.status)) {
          if (options.learnedSampling) {
            forgetSamplingOverrides(options.learnedSampling.scopeKey, [options.learnedSampling.field]);
          } else if (samplingScopeKey && appliedSamplingFields.length) {
            forgetSamplingOverrides(samplingScopeKey, appliedSamplingFields);
          }
        }
        if (!retryRequest) {
          if (hasRetryCandidate) notifyUpstreamErrorHeaders(result, options.onUpstreamErrorHeaders);
          const code = `ccdx_api_http_${result.status}`;
          const messagesRateLimit = api === "messages" && result.status === 429;
          const safeHeaders = { "Content-Type": "application/json" };
          const retry = messagesRateLimit ? upstreamRetryAfter(result.headers) : result.headers.get("retry-after");
          for (const name of ["x-request-id", "x-correlation-id", "request-id"]) {
            const value = result.headers.get(name);
            if (value && /^[a-z\d_.:-]{1,80}$/i.test(value) && redactDiagnosticText(value) === value) { safeHeaders["X-Request-Id"] = value;break; }
          }
          if (/^\d{1,8}$/.test(retry || "")) safeHeaders["Retry-After"] = retry;
          else if (retry && Number.isFinite(Date.parse(retry))) safeHeaders["Retry-After"] = new Date(retry).toUTCString();
          if (result.headers.get("x-should-retry")?.trim().toLowerCase() === "false"
            || reason?.code === "content_policy_violation"
            || reason?.code === "thinking_binding_mismatch") {
            safeHeaders["X-Should-Retry"] = "false";
          }
          const requestId=currentRequestContext()?.requestId;
          const contextOverflow = api === "messages" && ["context_length_exceeded", "context_window_exceeded"].includes(reason?.code);
          const message=(contextOverflow ? "prompt is too long. " : "")+(reason?.message||"The source rejected the request (HTTP "+result.status+"); no recognised technical reason was returned.")+" Source: "+redactDiagnosticText(config.name||config.id)+". Model: "+redactDiagnosticText(requestModel||"unknown")+". API: "+api+"."+(requestId?" Request: "+requestId+".":"");
          const errorType = messagesRateLimit ? "rate_limit_error"
            : api === "messages" && (["input_length_invalid", "context_length_exceeded", "context_window_exceeded", "thinking_binding_mismatch"].includes(reason?.code)
              || (reason?.code === "content_policy_violation" && [400, 422].includes(result.status))) ? "invalid_request_error" : "api_error";
          const failure = new Response(JSON.stringify({ type: "error", error: { type: errorType, code, message,
            ...(reason ? { upstream_code: reason.code, ...(reason.parameter ? { param: reason.parameter } : {}), ...(reason.maximum ? { maximum: reason.maximum } : {}) } : {}) } }), { status: result.status, headers: safeHeaders });
          if (sourceLimit) Object.defineProperty(failure, SOURCE_LIMIT_EVIDENCE, { value: sourceLimit });
          if (reason?.[UPSTREAM_LIMIT_KIND]) Object.defineProperty(failure, UPSTREAM_LIMIT_KIND, { value: reason[UPSTREAM_LIMIT_KIND] });
          return failure;
        }
      }
      if (!retryRequest) return result;
    } catch (error) {
      const localAdmission = error.sourceQueue || error.origin === "source_admission";
      if (!observed) cooldown?.complete(recovery, localAdmission ? false : confirmedNetworkFailure(error), options.signal?.aborted === true || localAdmission);
      if (localAdmission) throw error;
      if (options.signal?.aborted) throw error;
      if (error.code === "ccdx_api_redirect_refused" || api === "gemini" && error.code === "ccdx_conversation_source_changed") throw error;
      const failure = accessError("ccdx_api_network_unavailable", 502);
      Object.defineProperty(failure, "cause", { value: error });
      failure.transport = transportErrorDetails(error);failure.jsonBody.error.diagnostic = failure.transport;
      if (api === "gemini" && upstreamProvenNotSent(error)) proveUpstreamNotSent(failure);
      throw failure;
    }
    const recovered = await request(url, retryRequest.body, {
      ...options,
      bodyText: undefined,
      compatibilityRetried: true,
      ...(retryRequest.learnedSampling ? { learnedSampling: retryRequest.learnedSampling } : {}),
    }, api);
    if (recovered.ok && retryRequest.marker) Object.defineProperty(recovered, retryRequest.marker, { value: retryRequest.value });
    return recovered;
  }
  async function discoverGemini({ signal }) {
    const models = new Map(), cursors = new Set(), checked_at = new Date().toISOString();
    const deployment = deploymentRevision(config, env);
    let url = geminiModelsUrl, bytes = 0, entries = 0;
    for (let page = 0; page < 25; page++) {
      const response = await request(url, undefined, { signal }, "gemini");
      if (!response.ok) {
        await cancelSourceResponse(response).catch(() => {});
        throw accessError(`ccdx_api_catalog_http_${response.status}`, response.status === 401 || response.status === 403 ? response.status : 502);
      }
      const text = await readBoundedResponseText(response, { maxBytes: MAX_UPSTREAM_MODEL_CATALOG_BYTES - bytes, label: "Gemini model catalog", signal });
      bytes += Buffer.byteLength(text);
      let value;try { value = JSON.parse(text); } catch { throw accessError("ccdx_api_catalog_invalid", 502); }
      if (!Array.isArray(value?.models) || (entries += value.models.length) > 500) throw accessError("ccdx_api_catalog_invalid", 502);
      for (const model of value.models) {
        const id = typeof model?.name === "string" && model.name.startsWith("models/") ? model.name.slice(7) : null;
        if (!geminiModelId(id) || !Array.isArray(model.supportedGenerationMethods)) throw accessError("ccdx_api_catalog_invalid", 502);
        if (!model.supportedGenerationMethods.includes("generateContent") || models.has(id)) continue;
        const capabilities = {};
        if (Number.isSafeInteger(model.inputTokenLimit) && model.inputTokenLimit > 0) capabilities.context_window = model.inputTokenLimit;
        if (Number.isSafeInteger(model.outputTokenLimit) && model.outputTokenLimit > 0) capabilities.max_output_tokens = model.outputTokenLimit;
        models.set(id, { id, display: apiModelDisplay({ ...model, id, display_name: model.displayName }), protocols: ["gemini"],
          metadata: { values: {}, protocols: { gemini: capabilities }, state: "reported", checked_at, deployment } });
      }
      const token = value.nextPageToken;
      if (token === undefined || token === "") return [...models.values()];
      if (typeof token !== "string" || !/^[\w.%~+/=-]{1,2048}$/.test(token) || cursors.has(token) || bytes >= MAX_UPSTREAM_MODEL_CATALOG_BYTES) throw accessError("ccdx_api_catalog_invalid", 502);
      cursors.add(token);
      const next = new URL(geminiModelsUrl);next.searchParams.set("pageToken", token);url = next.href;
    }
    throw accessError("ccdx_api_catalog_limit", 502);
  }
  const counter = createApiTokenCounter({ request: (body, options) => request(config.endpoints.messages.replace(/\/+$/, "") + "/count_tokens", body, options, "messages") });
  const client = {
    [SOURCE_HTTP_CLIENT]: true,
    listModels: async () => ({ status: 200, body: JSON.stringify(registry.models) }),
    getCachedModelEndpoints: id => catalog.find(model => model.id === id)?.supported_endpoints || null,
    async responses(body, options = {}) {
      selected(body.model, "responses");
      if (kimiResponses) body = regroupImageToolOutputs(body, { viewImageOnly: true });
      const prepared = await prepareResponsesPayload(body, { ...options.payloadOptions, assertActive: options.assertActive,
        currentInputStart: options.currentInputStart || 0, signal: options.signal, profiles: options.payloadPrepared ? [] : options.payloadOptions?.profiles,
        skipInitialOptimization: options.payloadPrepared || options.payloadOptions?.skipInitialOptimization });
      const final = enforceResponsesPayloadByteBudget(body, prepared, { assertActive: options.assertActive });
      return request(config.endpoints.responses, body, { ...options, bodyText: final.bodyText });
    },
    responsesCompact(body, options = {}) {
      selected(body.model, "responses");
      const { stream: _stream, ...rest } = body;
      const outgoing = Array.isArray(rest.input) ? { ...rest, input: compactionInputWithoutTrigger(rest.input) } : rest;
      return request(config.endpoints.responses.replace(/\/+$/, "") + "/compact", outgoing, { ...options, bodyText: undefined, skipCallLessRetry: true, samplingOperation: "compact" });
    },
    chatCompletions(body, options = {}) { selected(body.model, "chat");return request(config.endpoints.chat, body, options, "chat"); },
    messages(body, options = {}) {
      const model = selected(body.model, "messages");
      const outgoing = model.id === body.model ? body : { ...body, model: model.id };
      return options.countTokens ? counter.count(outgoing, options) : request(config.endpoints.messages, outgoing, options, "messages");
    },
    gemini(body, options = {}) {
      const model = selected(body.model, "gemini");
      if (!geminiModelId(model.id)) throw accessError("ccdx_api_model_unavailable");
      const operation = options.countTokens ? "countTokens" : options.stream ? "streamGenerateContent" : "generateContent";
      const url = `${geminiModelsUrl}/${model.id}:${operation}${operation === "streamGenerateContent" ? "?alt=sse" : ""}`;
      if (!Array.isArray(body.request?.contents)) throw accessError("ccdx_api_config_invalid");
      const requestFields = ["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "safetySettings", "cachedContent"];
      let nativeRequest = Object.fromEntries(requestFields.filter(key => Object.hasOwn(body.request, key)).map(key => [key, body.request[key]]));
      if (!options.countTokens) {
        const efforts = model.protocol_capabilities?.gemini?.values?.reasoning_efforts;
        nativeRequest = adaptGeminiThinkingBudget(nativeRequest, {
          modelId: model.id,
          advertisedEfforts: efforts,
          force: budgetRefusedModels.has(model.id),
        });
      }
      nativeRequest = flattenGeminiToolTypeLists(nativeRequest);
      const payload = options.countTokens ? { generateContentRequest: { ...nativeRequest, model: "models/" + model.id } } : nativeRequest;
      return request(url, payload, { ...options, geminiModel: model.id, geminiStream: operation === "streamGenerateContent" }, "gemini");
    },
  };
  return {
    id: config.id, name: config.name, client, registry, configuredModels: true, defaultReviewEffort: null,
    admissionAccount, admissionRevision, profileId: protocol => profiles[protocol] || profile,
    models: family => catalog.flatMap(model => {
      const protocol = family === "claude" ? "messages" : family === "gemini" ? "gemini" : codexProtocol(model);
      const capability = model.protocol_capabilities[protocol];
      return capability ? [{ ...model, ...modelDisplay(model.id), capability }] : [];
    }),
    catalog: () => catalog,
    health: () => Object.fromEntries(Object.entries(cooldowns).filter(([protocol]) => config.endpoints[protocol]).map(([protocol, cooldown]) => [protocol, cooldown.snapshot()])),
    publicCatalog(allowed = []) { return { source: "configured", checkedAt: config.checked_at || null, upstreamHost: new URL(config.base_url).hostname,
      advertised: catalog.length, models: publicModelCatalog(catalog.map(model => ({ ...model, ...modelDisplay(model.id) })), { maker: model => model.publisher || model.vendor || null,
        selectable: model => allowed.some(id => supportsClientProtocols(Object.keys(model.protocol_capabilities), id)),
        clients: model => allowed.filter(id => supportsClientProtocols(Object.keys(model.protocol_capabilities), id)) }).map(model => {
          const entry = catalog.find(entry => entry.id === model.id);
          return { ...model, capability: entry?.capability,
            auto_review_efforts: [...(entry?.protocol_capabilities[codexProtocol(entry)]?.values.reasoning_efforts || [])] };
        }) }; },
    async discover({ signal } = {}) {
      const gemini = geminiModelsUrl ? await discoverGemini({ signal }) : [];
      if (geminiModelsUrl && !config.endpoints.responses && !config.endpoints.messages && !config.endpoints.chat) return gemini;
      const models = [], cursors = new Set(), checked_at = new Date().toISOString();
      let activeModelsUrl = modelsUrl, url = modelsUrl, bytes = 0;
      const catalogProtocol = config.endpoints.responses ? "responses" : config.endpoints.chat ? "chat" : "messages";
      for (let page = 0; page < 25; page++) {
      let response = await request(url, undefined, { signal }, catalogProtocol);
      if (response.status === 404 && page === 0 && fallbackModelsUrl && activeModelsUrl === modelsUrl) {
        await cancelSourceResponse(response).catch(() => {});
        signal?.throwIfAborted?.();
        activeModelsUrl = fallbackModelsUrl;
        url = fallbackModelsUrl;
        response = await request(url, undefined, { signal }, catalogProtocol);
      }
      if (!response.ok) {
        await cancelSourceResponse(response).catch(() => {});const error = accessError(`ccdx_api_catalog_http_${response.status}`, response.status === 401 || response.status === 403 ? response.status : 502);
        const retry = response.headers.get("retry-after"), delay = /^\d{1,8}$/.test(retry || "") ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        if (Number.isFinite(delay) && delay > 0) error.retryAfterMs = Math.min(delay, 86400000);throw error;
      }
      const text = await readBoundedResponseText(response, { maxBytes: MAX_UPSTREAM_MODEL_CATALOG_BYTES - bytes, label: "API model catalog", signal });bytes += Buffer.byteLength(text);
      let value;try { value = JSON.parse(text); } catch { throw accessError("ccdx_api_catalog_invalid", 502); }
      if (!Array.isArray(value.data) || models.length + value.data.length > 500) throw accessError("ccdx_api_catalog_invalid", 502);
      for (const model of value.data) { if (!model || typeof model.id !== "string" || !/^[\w][\w./:@+-]{0,159}$/.test(model.id) || model.id.includes("..") || model.id.includes("//")) throw accessError("ccdx_api_catalog_invalid", 502); }
      // A catalog listing is not evidence that every model supports every API.
      models.push(...value.data);
      if (value.has_more !== true) {
        const byId = new Map(uniqueModelEntries(models).map(model => [model.id, { id: model.id, display: apiModelDisplay(model),
          metadata: apiModelMetadata(model, { checked_at, deployment: deploymentRevision(config, env) }), protocols: Array.isArray(model.supported_endpoints)
            ? Object.entries(paths).filter(([, endpoint]) => model.supported_endpoints.includes(endpoint) || model.supported_endpoints.includes(endpoint.slice(3))).map(([api]) => api).filter(api => config.endpoints[api]) : [] }]));
        for (const model of gemini) {
          const previous = byId.get(model.id);
          if (!previous) byId.set(model.id, model);
          else {
            previous.protocols = [...new Set([...previous.protocols, ...model.protocols])];
            previous.metadata.protocols = { ...previous.metadata.protocols, ...model.metadata.protocols };
          }
        }
        if (byId.size > 500) throw accessError("ccdx_api_catalog_limit", 502);
        return [...byId.values()];
      }
      // Follow only the native cursor on the configured origin, never an
      // upstream next-page URL that could disclose this source's credential.
      if (!value.data.length || value.last_id !== value.data.at(-1).id || cursors.has(value.last_id) || bytes >= MAX_UPSTREAM_MODEL_CATALOG_BYTES) throw accessError("ccdx_api_catalog_invalid", 502);
      cursors.add(value.last_id);
      const next = new URL(activeModelsUrl);next.searchParams.set("after_id", value.last_id);url = next.href;
      }
      throw accessError("ccdx_api_catalog_limit", 502);
    },
    selectModel(_body, { upstreamModel }) {
      const protocol = codexProtocol(catalog.find(model => model.id === upstreamModel));
      if (!protocol) throw accessError("ccdx_api_model_unavailable");
      return { upstreamModel, forceResponses: protocol === "responses" };
    },
    route(body, { upstreamModel, surface, forceResponses }) {
      const chat = codexProtocol(catalog.find(model => model.id === upstreamModel)) === "chat";
      if (chat && !forceResponses && surface === "responses" && (responsesBodyUsesCustomTools(body) || body?.tool_choice?.type === "allowed_tools"))
        throw accessError("ccdx_custom_tools_require_responses");
      const protocol = chat && !forceResponses && surface === "responses" ? "openai-chat-completions" : "openai-responses";
      return createRoutePlan({ disposition: "relay", origin: config.id, profile: profiles[chat ? "chat" : "responses"], protocol, model: upstreamModel, surface });
    },
    applyRequestPolicies(body) {
      const selectedModel = catalog.find(model => model.id === body.model);
      const protocol = codexProtocol(selectedModel);
      const search = selectedModel?.protocol_capabilities[protocol]?.values.web_search;
      if (!Array.isArray(search) || search.includes(protocol) || !Array.isArray(body.tools)) return;
      omitOptionalHostedSearch(body, { mutate: true, onRequired: () => accessError("ccdx_api_web_search_unavailable") });
    },
    compatibility: { hasRetry: () => false, selectRetry: async () => null,
      async openResponse(context, upstream, options) {
        let headersObserved = false;
        const resp = await upstream(context.body, { sourceBodyManaged: true, assertActive: options.assertPrepareActive, signal: options.signal, currentInputStart: context.currentInputStart, onUpstreamStart: options.onUpstreamStart,
          onUpstreamErrorHeaders(status) { headersObserved = true;markUpstreamHeaders(status);options.releaseRequest?.(context); } });
        if (!headersObserved) markUpstreamHeaders(resp.status);
        if (resp[CALL_LESS_TOOL_RETRIED]) context = adaptCallLessContext(context) || context;
        // request() already discarded the vendor body and projected a safe error.
        if (!resp.ok) {
          const errorText = await readBoundedResponseText(resp, { maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES, signal: options.signal, label: "API error response" });
          return { resp, reqContext: context, errorText, usedRetryPolicies: new Set() };
        }
        return { resp, reqContext: context, errorText: undefined, usedRetryPolicies: new Set() };
      } },
    close() { closed = true;lifetime.abort();healthProbes.clear();network?.close();for (const previous of retiring) previous.close();retiring.clear(); },
  };
}
