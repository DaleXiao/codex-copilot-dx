import { imageModelCatalog } from "./image-models.mjs";
import http from "node:http";
import { codexRawBodyLimitPreference, inflightBodyLimitPreference, readUserSettings, upstreamBodyLimitPreference } from "./user-settings.mjs";
import { createNativeImagesHandler } from "./native-images.mjs";
import { defaultCopilotClient } from "./copilot.mjs";
import {
  ADAPTER_STATUS_PATH,
  classifyAdapterRoute,
  createRequestMetrics,
  runtimeStatusPayload,
} from "./observability.mjs";
import { createRequestId, runWithRequestContext, currentRequestContext, requestPurpose } from "./request-context.mjs";
import { hostedCodexAttribution, requestApplication } from "./request-application.mjs";
import { createStreamPerformanceMetrics } from "./stream-performance.mjs";
import { createLocalPrivacy } from "./local-privacy.mjs";
import { status } from "./status.mjs";
import { exportResponseHistory, importResponseHistory } from "./response-history.mjs";
import { createTerminalActivityIndicator } from "./terminal-activity.mjs";
import { runtimeStatusSummary } from "./status-summary.mjs";
import { ADAPTER_HEALTH_PATH, ADAPTER_PREDICTION_FIX_PATH, adapterHealthPayload } from "./running-adapter.mjs";
import { ACTIVITY_EVENTS_PATH, createActivityEvents } from "./activity-events.mjs";
import { runtimeUsageSnapshot } from "./usage-store.mjs";
import { createManagementHandler, isManagementRoute } from "./management-routes.mjs";
import { createOptionalRoutes, isOptionalRoute, isWellKnownDiscoveryRoute, DASHBOARD_PATHS, DASHBOARD_API_PATHS } from "./optional-routes.mjs";
import { createResponsesCompactHandler, createResponsesHandler } from "./responses-handler.mjs";
import { createResponsesImagePressureController } from "./responses-image-pressure.mjs";
import { createResponseFailureDiagnostics, createHttpFailureDiagnostics, buildHttpFailureDetails, isDiscoveryRequest } from "./response-failures.mjs";
import { createFailureHistory } from "./failure-history.mjs";
import { ADAPTER_CACHE_PATH } from "./cache-control.mjs";
import { loadRuntimeConfig, parsePositiveInteger, parseTimerMs } from "./runtime-config.mjs";
import { logRequestFailure, sendJsonError } from "./http-transport.mjs";
import { httpError } from "./http-errors.mjs";
import { createRequestAdmission } from "./request-admission.mjs";
import { PROVIDER_MANAGEMENT_PATH, handleProviderManagement } from "./provider-management.mjs";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import { readClientGatewayKeys } from "./client-gateway-keys.mjs";
import { CCUI_MCP_PATH } from "./ccui/protocol.mjs";

export {
  abortErrorStatusCode,
  createRequestAdmission,
  createRequestAbort,
  isAbortLikeError,
  readJsonBody,
  writeOrDrain,
} from "./http-transport.mjs";
export {
  clearResponseHistoryForTests,
  configureResponseHistoryForTests,
  responseHistoryStats,
} from "./response-history.mjs";
export { forwardToChat, responsesToChat } from "./responses-bridge.mjs";
export { openCopilotResponse } from "./copilot-responses-compat.mjs";
export {
  isEncryptedContentVerificationError,
  isImageNamespaceCollisionError,
  sanitizeImageNamespaceCollisionRequest,
} from "./copilot-responses-policy.mjs";
export {
  prepareResponsesRequest,
  rememberResponseHistory,
  sanitizeEncryptedReasoningRequest,
  stripInternalResponsesInputFields,
} from "./responses-request.mjs";

const ADAPTER_RUNTIME_CONFIG = loadRuntimeConfig();
const NON_TRACKED_PATHS = new Set([
  ADAPTER_HEALTH_PATH,
  ACTIVITY_EVENTS_PATH,
  ADAPTER_STATUS_PATH,
  ADAPTER_CACHE_PATH,
  ADAPTER_PREDICTION_FIX_PATH,
  PROVIDER_MANAGEMENT_PATH,
  CCUI_MCP_PATH,
]);
const ACTIVE_MODEL_ROUTES = ["responses", "responses_compact", "messages", "search", "antigravity"];
const TERMINAL_ACTIVITY_ROUTES = new Set([...ACTIVE_MODEL_ROUTES, "images", "image_mcp"]);
const KNOWN_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]);
const KNOWN_FAILURE_TARGETS = new Set([
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/models",
  "/v1/responses",
  "/v1/responses/compact",
  "/v1/alpha/search",
  "/anthropic/v1/messages",
  "/anthropic/v1/messages/count_tokens",
  "/anthropic/v1/models",
  "/mcp/image",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp/image",
]);
const HOST_GUARDED_PATHS = new Set(["/v1/responses", "/v1/responses/compact", "/v1/models", ADAPTER_HEALTH_PATH]);
const CODEX_PROVIDER_PATHS = new Set(["/v1/responses", "/v1/responses/compact", "/v1/models"]);
const INFERENCE_PATHS = new Set(["/v1/responses", "/v1/responses/compact"]);
const IMAGE_PATHS = new Set(["/v1/images/generations", "/v1/images/edits"]);

function isNativeLocalRequest(req) {
  return isLoopbackAddress(req.socket?.remoteAddress)
    && Boolean(req.headers?.host)
    && isLoopbackHostHeader(req.headers.host)
    && !Object.hasOwn(req.headers, "origin");
}

export function requestPath(reqUrl) {
  return new URL(reqUrl || "/", "http://localhost").pathname;
}

function sendRetiredClaudeSurface(res) {
  res.writeHead(410, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({
    type: "error",
    error: {
      type: "not_found_error",
      code: "ccdx_claude_retired",
      message: "The GitHub Claude endpoint was retired in ccdx 0.7.0. Microsoft 365 Claude uses the separate gateway; run ccdx source m365 status.",
    },
  }));
}

function readPrivacyStatus(privacy) {
  try { return privacy.snapshot(); }
  catch { return { state: "error", error: "ccdx_privacy_settings_invalid" }; }
}

function readGeminiStatus(antigravity, options) {
  try {
    if (antigravity) return antigravity.snapshot();
    const saved = readUserSettings({ env: options.env, home: options.dashboardOptions?.home });
    return {
      configured: Object.hasOwn(saved, "gemini_antigravity_enabled"),
      enabled: saved.gemini_antigravity_enabled === true,
      route_observed: false,
    };
  } catch {
    return { enabled: false, error: "ccdx_antigravity_settings_invalid" };
  }
}

function buildActivitySnapshot({ options, requestMetrics, streamPerformanceMetrics, nativeImages, privacy, httpErrors, responseFailures }) {
  const requests = requestMetrics.snapshot(), image = nativeImages.stats();
  const active = ACTIVE_MODEL_ROUTES.reduce((sum, route) => sum + (requests.by_route[route]?.active || 0), image?.active || 0);
  const claude = options.providerRuntime?.claudePerformance?.activitySnapshot?.();
  return {
    ...adapterHealthPayload(),
    scope: "activity",
    uptime_ms: Math.round(process.uptime() * 1000),
    local_privacy: readPrivacyStatus(privacy),
    model_activity: { active },
    requests,
    runtime_usage: runtimeUsageSnapshot(),
    stream_performance: streamPerformanceMetrics.activitySnapshot(),
    ...(claude ? { providers: { claude: { requests: { performance: claude } } } } : {}),
    http_errors: httpErrors.snapshot(),
    response_failures: responseFailures.snapshot(),
  };
}

function buildActivityProbe({ options, requestMetrics, nativeImages, codexModelRegistry, getAntigravity }) {
  const routes = requestMetrics.snapshot().by_route;
  const image = nativeImages.stats();
  const active = ACTIVE_MODEL_ROUTES.reduce((sum, route) => sum + (routes[route]?.active || 0), image?.active || 0);
  const total = ["responses", "responses_compact", "messages", "antigravity", "search"]
    .reduce((sum, key) => sum + (routes[key]?.total || 0), image?.total || 0);
  const providers = options.providerRuntime?.snapshot?.();
  let refreshInFlight = codexModelRegistry?.refreshInFlight === true;
  if (providers?.codex_provider === "m365") {
    refreshInFlight = providers.m365?.refresh_in_flight === true;
  } else if (providers?.codex_provider?.startsWith("api_")) {
    refreshInFlight = false;
  }
  const antigravityInstance = getAntigravity();
  let enterpriseGatewayRunning = false;
  if (antigravityInstance) {
    try {
      enterpriseGatewayRunning = typeof antigravityInstance.enterpriseGatewayRunning === "function"
        ? antigravityInstance.enterpriseGatewayRunning() === true
        : antigravityInstance.snapshot()?.enterprise_gateway_running === true;
    }
    catch { enterpriseGatewayRunning = true; }
  }
  return {
    active,
    total,
    refresh_in_flight: refreshInFlight,
    antigravity_gateway_running: enterpriseGatewayRunning,
  };
}

function buildStatusSnapshot({
  options, requestMetrics, streamPerformanceMetrics, acquireRequest, imagePressure,
  responseFailures, nativeImages, codexModelRegistry, codexClient, codexModelCatalog,
  privacy, httpErrors, failureHistory, getAntigravity,
}) {
  const snapshot = runtimeStatusPayload({
    metrics: requestMetrics, streamPerformance: streamPerformanceMetrics, admission: acquireRequest,
    imagePressure, responseFailures, imageGeneration: nativeImages.stats(),
    modelRegistry: codexModelRegistry, codexClient, codexModelCatalog,
    clientIntegrations: options.clientIntegrationSnapshot?.(),
    env: options.env, home: options.dashboardOptions?.home,
  });
  const providers = options.providerRuntime?.snapshot();
  if (providers?.codex_provider === "m365") {
    snapshot.routing = { ...snapshot.routing, responses: "m365" };
    snapshot.models = {
      ...snapshot.models,
      models: providers.m365.models?.gpt || 0,
      source: providers.m365.models?.source || "unavailable",
      provider: "m365",
      refresh_in_flight: providers.m365.refresh_in_flight === true,
    };
  }
  if (providers?.codex_provider?.startsWith("api_")) {
    const source = providers.connections.providers.find(entry => entry.id === providers.codex_provider);
    snapshot.routing = { ...snapshot.routing, responses: providers.codex_provider };
    snapshot.models = {
      ...snapshot.models,
      provider: providers.codex_provider,
      source: "configured",
      models: source?.codex_model_count || 0,
      refresh_in_flight: false,
    };
  }
  snapshot.local_privacy = readPrivacyStatus(privacy);
  const gemini = readGeminiStatus(getAntigravity(), options);
  return {
    ...snapshot,
    gemini,
    http_errors: { ...httpErrors.snapshot(), history: failureHistory.snapshot() },
    ...(providers ? { providers } : {}),
  };
}

function applyCodexProviderContext(req, target, providerRuntime) {
  const context = currentRequestContext();
  if (!context) return;
  context.clientHeaders = {
    session_id: typeof req.headers.session_id === "string" ? req.headers.session_id : undefined,
    "session-id": typeof req.headers["session-id"] === "string" ? req.headers["session-id"] : undefined,
    "x-conversation-id": typeof req.headers["x-conversation-id"] === "string" ? req.headers["x-conversation-id"] : undefined,
  };
  if (!(req.method === "POST" && providerRuntime.hasModelBindings?.())) {
    context.provider = target.id;
    context.streamPerformance?.setProvider?.(target.id);
    context.finishProvider = providerRuntime.track?.(target);
    Object.assign(context, providerRuntime.historyContext?.(req.headers, target));
  }
}

function createRequestLifecycle(req, res, pathname, requestId, options, { requestMetrics, streamPerformanceMetrics, httpErrors }) {
  const routeName = classifyAdapterRoute(req.method, pathname);
  const trackRequest = routeName !== "antigravity_control"
    && !NON_TRACKED_PATHS.has(pathname)
    && !DASHBOARD_API_PATHS.has(pathname)
    && !((req.method === "GET" || req.method === "HEAD") && DASHBOARD_PATHS.has(pathname))
    && !isWellKnownDiscoveryRoute(req.method, pathname);
  const complete = trackRequest ? requestMetrics.begin(routeName) : () => {};
  const purpose = requestPurpose(req.headers["x-ccdx-purpose"]);
  const attribution = routeName === "responses" || routeName === "responses_compact" ? hostedCodexAttribution(req.headers) : undefined;
  const streamPerformance = trackRequest && !isDiscoveryRequest(req.method, pathname)
    ? streamPerformanceMetrics.begin(routeName, {
      requestId, purpose,
      application: attribution?.execution_engine || requestApplication(req.headers, routeName === "antigravity" ? "gemini_app" : "api"),
      attribution,
    })
    : null;
  let finishTerminalActivity = () => {};
  if (trackRequest && !isDiscoveryRequest(req.method, pathname) && TERMINAL_ACTIVITY_ROUTES.has(routeName)) {
    try {
      const finish = options.terminalActivity?.beginRequest?.();
      if (typeof finish === "function") finishTerminalActivity = finish;
    } catch {}
  }
  const applicationEvidenceScope = req.method === "GET" && pathname === "/v1/models" ? "catalog"
    : req.method === "POST" && (pathname === "/v1/responses" || pathname === "/v1/responses/compact") ? "inference" : null;
  const applicationEvidenceAt = applicationEvidenceScope ? Date.now() : 0;
  let requestFinished = false;
  let httpEvidence = {};
  let trackedResponse = res;
  let detachTrackedResponse = () => {};
  let context;
  const finishRequest = ({ statusCode = 0, aborted = false } = {}) => {
    if (requestFinished) return;
    requestFinished = true;
    detachTrackedResponse();
    if (trackRequest && !context?.suppressHttpErrorRecord && (statusCode >= 400 || httpEvidence.model_error === true)) {
      try {
        const requestPerformance = context?.streamPerformance || streamPerformance;
        httpErrors.record(buildHttpFailureDetails({
          ...httpEvidence, statusCode, route: routeName, requestId, model: context?.model || context?.requestedModel,
          method: KNOWN_HTTP_METHODS.has(req.method) ? req.method : "OTHER",
          target: routeName === "antigravity" || KNOWN_FAILURE_TARGETS.has(pathname) ? pathname : "unrecognized_path",
          request_options: context?.requestOptions, upstream_attempts: requestPerformance?.attemptCount?.() ?? context?.upstreamAttempts ?? 0,
          attempt_timings: requestPerformance?.attemptTimings?.(),
          requested_model: context?.requestedModel, provider: context?.provider, application: context?.application || context?.verifiedApplication || requestApplication(req.headers, pathname),
          verified_application: context?.verifiedApplication,
          capability_cached: context?.countObservation?.cached, shared_upstream: context?.countObservation?.shared || context?.claudeHealthProbe?.reused,
        }));
      } catch {}
    }
    const modelError = httpEvidence.model_error === true;
    try { complete({ statusCode, aborted, modelError }); } catch {}
    try {
      streamPerformance?.finish({
        failed: (statusCode >= 400 && statusCode !== 499) || modelError, aborted, statusCode,
        rejectionReason: httpEvidence.reason || (httpEvidence.code === "ccdx_client_source_disabled" ? httpEvidence.code : undefined),
      });
    } catch {}
    try { finishTerminalActivity(); } catch {}
    try { context?.finishProvider?.(); } catch {}
    if (applicationEvidenceScope && !aborted && statusCode >= 200 && statusCode < 300) {
      options.providerRuntime?.applicationEvidence?.accept(req, "codex", applicationEvidenceScope, applicationEvidenceAt);
      if (context?.noteReviewModel && !httpEvidence.model_error) {
        try { context.noteReviewModel(); } catch { /* Optional model observation must not affect request completion. */ }
      }
    }
  };
  const containUnexpectedError = (error) => {
    try { finishRequest({ statusCode: res.statusCode >= 400 ? res.statusCode : 500 }); } catch {}
    const safeCause = error instanceof Error ? error : new Error("Unexpected adapter failure");
    try { logRequestFailure("Adapter", safeCause); } catch {}
    try {
      const safeError = httpError("Internal adapter error", 500);
      safeError.jsonBody = { error: { message: safeError.message, type: "server_error", code: "ccdx_internal_error" } };
      sendJsonError(res, safeError, 500);
    } catch {
      try { res.destroy?.(); } catch {}
    }
  };
  const trackResponse = (target) => {
    if (requestFinished) return;
    detachTrackedResponse();
    trackedResponse = target;
    if (!trackRequest || typeof target?.once !== "function") {
      detachTrackedResponse = () => {};
      return;
    }
    const onFinish = () => finishRequest({ statusCode: target.statusCode });
    const onClose = () => {
      if (target !== res && target.statusCode === undefined) return;
      const aborted = !target.writableFinished && !target.writableEnded;
      finishRequest({ statusCode: aborted && target.headersSent === false ? 0 : target.statusCode, aborted });
    };
    target.once("finish", onFinish);
    target.once("close", onClose);
    detachTrackedResponse = () => {
      target.off?.("finish", onFinish);
      target.off?.("close", onClose);
    };
  };
  trackResponse(res);
  context = {
    requestId, attribution, purpose, pathname, route: routeName,
    showRequestId: options.showRequestId === true,
    includeHttpErrorDetails: options.includeHttpErrorDetails === true || process.env.CCDX_HTTP_ERROR_DETAILS === "1",
    streamPerformance, upstreamAttempts: 0,
    provider: undefined, finishProvider: undefined, historyNamespace: undefined,
    historyTransferNamespace: undefined, onHistoryStored: undefined, clientHeaders: undefined,
    trackResponse,
    finishDetachedResponse: ({ statusCode = 0, aborted = true } = {}) => {
      if (trackedResponse !== res && trackedResponse.statusCode === undefined) finishRequest({ statusCode, aborted });
    },
    onHttpError: evidence => { httpEvidence = { ...httpEvidence, ...evidence }; },
  };
  return {
    context,
    containUnexpectedError,
    finishIfDetachedPending() {
      if (trackedResponse !== res && !requestFinished && trackedResponse.statusCode === undefined) {
        finishRequest({ statusCode: 0, aborted: true });
      }
    },
  };
}

// Shared request handler. Keeping this separate from the listener makes the
// complete HTTP routing layer testable without opening a local port.
export function createAdapterHandler(options = {}) {
  const codexClient = options.codexClient || options.providerRuntime?.source?.("github")?.client || defaultCopilotClient;
  // Keep the established injection names because Responses may still use the
  // internal Chat Completions compatibility path for upstream models that need it.
  const chatCompletionsFn = options.codexChatCompletionsFn || options.chatCompletionsFn || codexClient.chatCompletions;
  const responsesFn = options.responsesFn || codexClient.responses;
  const responsesCompactFn = options.responsesCompactFn || codexClient.responsesCompact;
  const listModelsFn = options.listModelsFn || codexClient.listModels;
  const codexModelCatalog = options.codexModelCatalog;
  const getCachedModelEndpointsFn = options.getCachedModelEndpointsFn || codexClient.getCachedModelEndpoints;
  const codexModelRegistry = options.codexModelRegistry || options.modelRegistry;
  const openAIModelEnv = options.openAIModelEnv || process.env;
  const runtimeConfig = options.env ? loadRuntimeConfig(options.env) : ADAPTER_RUNTIME_CONFIG;
  const upstreamTimeoutMs = parsePositiveInteger(options.upstreamTimeoutMs, runtimeConfig.upstreamTimeoutMs);
  const streamHandshakeTimeoutMs = parsePositiveInteger(options.streamHandshakeTimeoutMs, runtimeConfig.streamHandshakeTimeoutMs);
  const streamIdleTimeoutMs = parsePositiveInteger(options.streamIdleTimeoutMs, runtimeConfig.streamIdleTimeoutMs);
  const requestBodyTimeoutMs = parsePositiveInteger(options.requestBodyTimeoutMs, runtimeConfig.requestBodyTimeoutMs);
  const acquireRequest = options.acquireRequest || createRequestAdmission({
    maxBytes: inflightBodyLimitPreference({ env: options.env, home: options.dashboardOptions?.home }).bytes,
    maxSupplementalBytes: runtimeConfig.maxInflightBodyBytes,
  });
  upstreamBodyLimitPreference({ env: options.env, home: options.dashboardOptions?.home });
  codexRawBodyLimitPreference({ env: options.env, home: options.dashboardOptions?.home });
  const requestMetrics = options.requestMetrics || createRequestMetrics();
  const streamPerformanceMetrics = options.streamPerformanceMetrics || createStreamPerformanceMetrics({ routeNames: ["responses", "responses_compact", "antigravity"] });
  const imagePressure = options.imagePressure || createResponsesImagePressureController();
  const responseFailures = options.responseFailures || createResponseFailureDiagnostics();
  const privacy = options.privacy || options.providerRuntime?.privacy || createLocalPrivacy({ env: options.env, home: options.dashboardOptions?.home });
  let carbonSearch = null, carbonSearchLoading = null, copilotWeb = null;
  let antigravity = null, antigravityLoading = null, disposed = false;
  let compactionService = null, compactionLoading = null;
  const compactionEnabled = () => {
    try { return readUserSettings({ env: options.env, home: options.dashboardOptions?.home, strict: true }).context_compaction_enabled !== false; }
    catch { return false; }
  };
  const loadCompactionService = async () => {
    if (disposed) throw httpError("Adapter has been closed", 503);
    if (compactionService) return compactionService;
    if (!compactionLoading) compactionLoading = (async () => {
      const { createContextCompactionService } = await import("./context-compaction.mjs");
      if (disposed) throw httpError("Adapter has been closed", 503);
      compactionService = createContextCompactionService({ enabled: compactionEnabled });
      return compactionService;
    })().catch((error) => {
      compactionLoading = null;
      throw error;
    });
    return compactionLoading;
  };
  const compaction = options.compaction || options.providerRuntime?.compaction || {
    snapshot() {
      if (compactionService) return compactionService.snapshot();
      return {
        enabled: compactionEnabled() === true,
        native_attempts: 0,
        gateway_attempts: 0,
        failed_operations: 0,
        active_recoveries: 0,
        summary_calls: 0,
        last: null,
        sources: [],
      };
    },
    async run(input) {
      return (await loadCompactionService()).run(input);
    },
  };
  const compactionOptions = {
    compaction,
    compactionKey: options.compactionKey || (() => readClientGatewayKeys({ env: options.env, home: options.dashboardOptions?.home, create: false }).codex),
  };
  const geminiRuntime = async () => {
    if (!antigravityLoading) antigravityLoading = (async () => {
      const { createAntigravityRuntime } = await import("./antigravity-runtime.mjs");
      const created = createAntigravityRuntime({
        client: codexClient, models: () => codexModelRegistry?.models || [], privacy, compaction, acquireRequest,
        handleGatewayRequest: (req, res) => handler(req, res),
        applicationControl: options.dashboardOptions?.serviceControl?.applicationControl,
        sourceAdmission: options.providerRuntime?.sourceAdmission,
        nativeSources: () => options.providerRuntime?.antigravitySources?.() || [],
        getSource: id => options.providerRuntime?.source?.(id),
        applicationEvidence: options.providerRuntime?.applicationEvidence,
        ...(options.providerRuntime?.dashboardCatalog ? {
          refreshModels: async () => {
            const result = await options.providerRuntime.dashboardCatalog({ provider: "github" });
            if (!result) throw httpError("GitHub model catalog refresh is unavailable", 503);
          },
        } : {}),
        env: options.env, home: options.dashboardOptions?.home, requestBodyTimeoutMs, upstreamTimeoutMs, streamIdleTimeoutMs,
        streamIdleTimeoutConfigured: parseTimerMs((options.env || process.env).CCDX_STREAM_IDLE_TIMEOUT_MS, 0) > 0,
        copilotTimeoutMs: runtimeConfig.antigravityCopilotTimeoutMs,
        ...options.antigravityOptions,
      });
      if (disposed) { created.close?.(); throw httpError("Adapter has been closed", 503); }
      antigravity = created;
      return created;
    })().catch((error) => {
      antigravityLoading = null;
      throw error;
    });
    return antigravityLoading;
  };
  const carbonSearchHandler = async () => {
    if (carbonSearch) return carbonSearch;
    if (!carbonSearchLoading) carbonSearchLoading = (async () => {
      const { createCarbonSearchHandler } = await import("./carbon-search.mjs");
      let createdWeb = null;
      if (!options.carbonSearchFn) {
        const { createCopilotWeb } = await import("./copilot-web.mjs");
        createdWeb = createCopilotWeb({ client: codexClient });
      }
      if (disposed) { createdWeb?.close?.(); throw httpError("Adapter has been closed", 503); }
      copilotWeb = createdWeb;
      carbonSearch = createCarbonSearchHandler({
        acquireRequest, privacy, requestBodyTimeoutMs, upstreamTimeoutMs,
        searchFn: options.carbonSearchFn || copilotWeb.search,
        resolveProvider: options.providerRuntime
          ? (body, request) => options.providerRuntime.resolveCodex?.(body, request) || options.providerRuntime.current(request)
          : undefined,
      });
      return carbonSearch;
    })().catch((error) => {
      carbonSearchLoading = null;
      throw error;
    });
    return carbonSearchLoading;
  };
  const failureHistory = createFailureHistory({ file: options.failureHistoryFile });
  const httpErrors = createHttpFailureDiagnostics({ history: failureHistory });
  const nativeImages = createNativeImagesHandler({
    client: codexClient, acquireRequest, privacy, env: options.env, home: options.dashboardOptions?.home,
    models: options.imageModels || (() => options.providerRuntime?.imageModels?.().models || imageModelCatalog(codexModelRegistry?.models)),
    selection: options.imageSelection || (options.providerRuntime?.imageModels ? () => options.providerRuntime.imageModels().selected_model : undefined),
    requestBodyTimeoutMs, timeoutMs: options.imageTimeoutMs, enabled: options.imagesEnabled, allowed: options.imagesAllowed,
  });
  const optionalRoutes = createOptionalRoutes({
    ...options,
    dashboardOptions: {
      ...options.dashboardOptions,
      annualReportModel: options.dashboardOptions?.annualReportModel || (() => options.providerRuntime?.annualReportTarget?.()),
      geminiFn: async (input, baseUrl) => (await geminiRuntime()).action(input, baseUrl),
      privacy,
      contextSnapshotFn: () => {
        const snapshots = [streamPerformanceMetrics.contextSnapshot?.(), options.providerRuntime?.claudePerformance?.contextSnapshot?.()];
        const combine = name => snapshots.flatMap((data, index) => (data?.[name] || []).map(entry => ({ ...entry, id: `${index}-${entry.id}` })));
        return { source: "run_context", sessions: combine("sessions"), unassigned: combine("unassigned") };
      },
      credentialsChanged: options.dashboardOptions?.credentialsChanged || (() => codexClient.invalidateCredentials?.()),
      ...(options.providerRuntime ? {
        providerCatalogFn: input => options.providerRuntime.dashboardCatalog(input),
        providerStateFn: () => options.providerRuntime.dashboardProviders(),
        providerAccountsFn: () => options.providerRuntime.action({ action: "accounts" }),
        connectionsFn: input => options.providerRuntime.manageConnections(input),
      } : {}),
    },
  });
  const activityEvents = createActivityEvents({
    sources: [requestMetrics, streamPerformanceMetrics, options.providerRuntime?.claudePerformance, privacy],
    snapshot: () => buildActivitySnapshot({ options, requestMetrics, streamPerformanceMetrics, nativeImages, privacy, httpErrors, responseFailures }),
  });
  const activityProbe = () => buildActivityProbe({
    options, requestMetrics, nativeImages, codexModelRegistry, getAntigravity: () => antigravity,
  });
  const statusSnapshot = () => buildStatusSnapshot({
    options, requestMetrics, streamPerformanceMetrics, acquireRequest, imagePressure,
    responseFailures, nativeImages, codexModelRegistry, codexClient, codexModelCatalog,
    privacy, httpErrors, failureHistory, getAntigravity: () => antigravity,
  });
  const managementHandler = createManagementHandler({
    activityEvents,
    summarySnapshot: () => runtimeStatusSummary(requestMetrics.snapshot(), nativeImages.stats().active),
    nativePredictionPac: options.nativePredictionPac,
    fixPrediction: options.fixPrediction,
    requestBodyTimeoutMs,
    statusSnapshot,
  });
  const responsesPayloadOptions = (options.env !== undefined || options.dashboardOptions?.home !== undefined || options.responsesPayloadOptions)
    ? {
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.dashboardOptions?.home === undefined ? {} : { home: options.dashboardOptions.home }),
      ...options.responsesPayloadOptions,
    }
    : undefined;
  const codexVisualizeEnabled = options.dashboardOptions?.serviceControl?.codexVisualizeEnabled
    || (() => (options.env || process.env).CCDX_CODEX_VISUALIZE === "1");
  const codexCcuiEnabled = options.dashboardOptions?.serviceControl?.codexCcuiEnabled || (() => false);
  let ccui = options.ccuiPanels || null, ccuiLoading = null, ccuiExtractContinuation = null;
  let ccuiMcp = null, ccuiMcpLoading = null;
  const ensureCcuiPanels = async () => {
    if (disposed) throw httpError("Adapter has been closed", 503);
    if (ccui && ccuiExtractContinuation) return { panels: ccui, extractContinuation: ccuiExtractContinuation };
    if (!ccuiLoading) ccuiLoading = (async () => {
      const [{ createCcuiAssetStore }, { createCcuiPanels, extractCcuiRequestContinuation }] = await Promise.all([
        import("./ccui/assets.mjs"),
        import("./ccui/panels.mjs"),
      ]);
      if (disposed) throw httpError("Adapter has been closed", 503);
      ccuiExtractContinuation = extractCcuiRequestContinuation;
      if (!ccui) {
        const assetStore = options.ccuiAssetStore || createCcuiAssetStore({ home: options.dashboardOptions?.home, env: options.env });
        ccui = createCcuiPanels(undefined, { assetStore });
      }
      return { panels: ccui, extractContinuation: ccuiExtractContinuation };
    })().catch((error) => {
      ccuiLoading = null;
      throw error;
    });
    return ccuiLoading;
  };
  const ensureCcuiMcp = async () => {
    if (disposed) throw httpError("Adapter has been closed", 503);
    if (ccuiMcp) return ccuiMcp;
    if (!ccuiMcpLoading) ccuiMcpLoading = (async () => {
      const [{ panels }, { createCcuiMcpHandler }] = await Promise.all([
        ensureCcuiPanels(),
        import("./ccui/mcp.mjs"),
      ]);
      if (disposed) throw httpError("Adapter has been closed", 503);
      ccuiMcp = createCcuiMcpHandler(panels, codexCcuiEnabled);
      return ccuiMcp;
    })().catch((error) => {
      ccuiMcpLoading = null;
      throw error;
    });
    return ccuiMcpLoading;
  };
  const sharedResponsesOptions = {
    ...compactionOptions,
    privacy,
    prepareCcui: async (req) => {
      if (!isNativeLocalRequest(req)) return null;
      if (!ccui && !ccuiLoading && !codexCcuiEnabled()) return null;
      const { panels, extractContinuation } = await ensureCcuiPanels();
      return {
        extractContinuation,
        projection: continuation => panels.projection(continuation),
        observeResponse: (continuation, response) => panels.observeResponse(continuation, response),
      };
    },
    codexVisualizeEnabled,
    codexCcuiEnabled,
    validateConversation: (body, headers, source, signal) => options.providerRuntime?.validateConversation?.(body, headers, source, signal),
    resolveProvider: (body, req) => options.providerRuntime?.resolveCodex?.(body, req),
    providerPreference: id => options.providerRuntime?.providerPreference?.(id),
    acquireRequest,
    imagePressure,
    keepaliveIntervalMs: options.keepaliveIntervalMs,
    now: options.now,
    responsesPayloadOptions,
    responseFailures,
    requestBodyTimeoutMs,
    streamHandshakeTimeoutMs,
    streamIdleTimeoutMs,
    upstreamTimeoutMs,
  };
  const createResponsesHandlerPair = (overrides) => {
    const config = { ...sharedResponsesOptions, ...overrides };
    return { responses: createResponsesHandler(config), compact: createResponsesCompactHandler(config) };
  };
  const githubHandlers = createResponsesHandlerPair({
    provider: options.provider || options.providerRuntime?.github,
    autoReviewModelResolver: options.autoReviewModelResolver,
    chatCompletionsFn,
    getCachedModelEndpointsFn,
    modelRegistry: codexModelRegistry,
    openAIModelEnv,
    responsesFn,
    responsesCompactFn,
  });
  const providerHandlers = new WeakMap();
  function handlersFor(provider) {
    if (!provider || provider.id === "github") return githubHandlers;
    if (!providerHandlers.has(provider)) {
      providerHandlers.set(provider, createResponsesHandlerPair({
        provider,
        modelRegistry: provider.registry,
        openAIModelEnv: { ...openAIModelEnv, CCDX_AUTO_REVIEW_MODEL: "" },
        autoReviewModelResolver: () => {
          const preference = options.providerRuntime.providerPreference?.(provider.id) || options.providerRuntime.selection().m365;
          return {
            model: preference?.auto_review_model,
            reasoningEffort: preference?.auto_review_effort === undefined
              ? (Object.hasOwn(provider, "defaultReviewEffort") ? provider.defaultReviewEffort : "low")
              : preference.auto_review_effort,
          };
        },
        responsesFn: provider.client.responses,
        responsesCompactFn: provider.client.responsesCompact,
        chatCompletionsFn: provider.client.chatCompletions,
        getCachedModelEndpointsFn: provider.client.getCachedModelEndpoints,
      }));
    }
    return providerHandlers.get(provider);
  }
  const dispatch = async (req, res, pathname) => {
    if (options.isDraining?.() && pathname !== ADAPTER_STATUS_PATH && pathname !== ADAPTER_HEALTH_PATH) {
      res.setHeader("Retry-After", "1");
      sendJsonError(res, httpError("CCDX is switching versions; retry shortly", 503));
      return;
    }
    if (pathname === CCUI_MCP_PATH) {
      if (!isNativeLocalRequest(req)) return sendJsonError(res, httpError("CCUI requires a native loopback client", 403));
      let mcp;
      try { mcp = await ensureCcuiMcp(); }
      catch (error) { if (error?.statusCode === 503) return sendJsonError(res, error, 503); throw error; }
      return mcp(req, res);
    }
    if (pathname === "/v1/alpha/search") {
      if (req.method !== "POST") { res.setHeader?.("Allow", "POST"); sendJsonError(res, httpError("Search requires POST", 405)); return; }
      if (!isNativeLocalRequest(req)) { sendJsonError(res, httpError("Search requires native local clients", 403)); return; }
      return (await carbonSearchHandler())(req, res);
    }
    if (pathname.startsWith("/anthropic/")) {
      const anthropicErrorTypeForStatus = statusCode => {
        if (statusCode === 429) return "rate_limit_error";
        if (statusCode === 503 || statusCode === 529) return "overloaded_error";
        if (statusCode === 401) return "authentication_error";
        if (statusCode === 403) return "permission_error";
        if (statusCode === 404) return "not_found_error";
        if (statusCode === 413) return "request_too_large";
        if (statusCode >= 400 && statusCode < 500) return "invalid_request_error";
        return "api_error";
      };
      const sendAnthropicError = (err, fallbackStatus = 502) => {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) { res.end(); return; }
        const statusCode = err?.statusCode || fallbackStatus;
        const source = err?.jsonBody?.error && typeof err.jsonBody.error === "object" ? err.jsonBody.error : null;
        const code = err?.code || source?.code;
        const reason = source?.reason;
        const message = typeof source?.message === "string" && source.message
          ? source.message
          : err?.message || "Request failed";
        const activeContext = currentRequestContext();
        activeContext?.onHttpError?.({
          code,
          ...(typeof reason === "string" && reason ? { reason } : {}),
          origin: activeContext.errorOrigin || (statusCode < 500 ? "client_validation" : "local_transport"),
          ...(typeof err?.reconnectRequestId === "string" ? { reconnect_request_id: err.reconnectRequestId } : {}),
        });
        const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
        if (Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0) headers["Retry-After"] = String(Math.ceil(err.retryAfterMs / 1000));
        if (err?.origin === "privacy" && Number.isInteger(err.retryAfter) && err.retryAfter > 0) headers["Retry-After"] = String(err.retryAfter);
        if (statusCode === 408 || statusCode === 413) headers.Connection = "close";
        res.writeHead(statusCode, headers);
        res.end(JSON.stringify({
          type: "error",
          error: {
            type: anthropicErrorTypeForStatus(statusCode),
            ...(typeof code === "string" && code ? { code } : {}),
            ...(typeof reason === "string" && reason ? { reason } : {}),
            message,
          },
        }));
      };
      if (!isNativeLocalRequest(req)) {
        sendAnthropicError(Object.assign(httpError("Claude requires native local clients", 403), { code: "ccdx_local_only" }), 403);
        return;
      }
      if (!options.providerRuntime?.handleClaude) {
        sendAnthropicError(Object.assign(httpError("Claude is not configured", 503), { code: "ccdx_client_source_disabled" }), 503);
        return;
      }
      const original = req.url;
      req.url = pathname.slice("/anthropic".length) + new URL(req.url, "http://localhost").search;
      try { return await options.providerRuntime.handleClaude(req, res); }
      catch (error) { return sendAnthropicError(error, error?.statusCode || 502); }
      finally { req.url = original; }
    }
    if (HOST_GUARDED_PATHS.has(pathname)
      && isLoopbackAddress(req.socket?.remoteAddress) && !isLoopbackHostHeader(req.headers?.host)) {
      sendJsonError(res, httpError("Invalid local gateway host", 403), 403);
      return;
    }
    if (req.method === "POST" && INFERENCE_PATHS.has(pathname) && Object.hasOwn(req.headers || {}, "origin")) {
      const error = httpError("Browser origins are not allowed for inference", 403);
      error.jsonBody = { error: { message: error.message, type: "invalid_request_error", code: "ccdx_browser_origin_forbidden" } };
      sendJsonError(res, error, 403);
      return;
    }
    if (IMAGE_PATHS.has(pathname)) {
      if (req.method !== "POST") { res.setHeader?.("Allow", "POST"); sendJsonError(res, httpError("Images require POST", 405)); return; }
      return nativeImages(req, res, pathname.split("/").at(-1));
    }
    if (isOptionalRoute(req.method, pathname)) return optionalRoutes.handle(req, res, pathname);
    if (isManagementRoute(req.method, pathname)) return managementHandler(req, res, pathname);
    if (pathname === PROVIDER_MANAGEMENT_PATH) return handleProviderManagement(req, res, options.providerRuntime);

    let target;
    if (CODEX_PROVIDER_PATHS.has(pathname) && options.providerRuntime) {
      try { target = options.providerRuntime.current(req); }
      catch (error) { sendJsonError(res, error, 503); return; }
      applyCodexProviderContext(req, target, options.providerRuntime);
    }

    if (req.method === "POST" && pathname === "/v1/responses") return handlersFor(target).responses(req, res);
    if (req.method === "POST" && pathname === "/v1/responses/compact") return handlersFor(target).compact(req, res);
    if (req.method === "GET" && pathname === "/v1/models") {
      const { serveAdapterModels } = await import("./adapter-models-route.mjs");
      return serveAdapterModels(req, res, {
        target, currentTarget: options.providerRuntime && (() => options.providerRuntime.current(req)),
        codexModelRegistry, codexModelCatalog, listModelsFn, upstreamTimeoutMs,
        managedBindings: options.providerRuntime?.hasModelBindings?.(), cachedModelsTimeoutMs: options.cachedModelsTimeoutMs,
      });
    }
    if (req.method === "POST" && (pathname === "/v1/messages/count_tokens" || pathname === "/v1/messages")) {
      return sendRetiredClaudeSurface(res);
    }
    if (pathname.startsWith("/antigravity/")) return (await geminiRuntime()).handle(req, res);
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  };
  const dispatchRequest = typeof options.dispatchRequestForTests === "function" ? options.dispatchRequestForTests : dispatch;

  const handler = (req, res) => {
    const requestId = createRequestId();
    if (typeof res.setHeader === "function") res.setHeader("X-Request-Id", requestId);
    else if (res.headers && typeof res.headers === "object") res.headers["X-Request-Id"] = requestId;
    let pathname;
    try {
      pathname = requestPath(req.url);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ error: "Invalid request target" }));
      return;
    }
    const lifecycle = createRequestLifecycle(req, res, pathname, requestId, options, {
      requestMetrics, streamPerformanceMetrics, httpErrors,
    });
    try {
      const result = runWithRequestContext(lifecycle.context, () => dispatchRequest(req, res, pathname));
      if (result && typeof result.then === "function") {
        return result.catch(lifecycle.containUnexpectedError).finally(lifecycle.finishIfDetachedPending);
      }
      return result;
    } catch (error) {
      lifecycle.containUnexpectedError(error);
    }
  };
  handler.snapshot = statusSnapshot;
  handler.activityProbe = activityProbe;
  handler.subscribeActivity = activityEvents.subscribe;
  handler.closeActivity = activityEvents.close;
  handler.disconnectActivityStreams = activityEvents.disconnectStreams;
  handler.busy = () => {
    let antigravityBusy = false;
    if (antigravity) {
      try { antigravityBusy = typeof antigravity.busy === "function" ? antigravity.busy() : (antigravity.snapshot().activity.active || 0) > 0; }
      catch { antigravityBusy = true; }
    }
    const routes = requestMetrics.snapshot().by_route;
    const activeRequests = ACTIVE_MODEL_ROUTES.some(route => (routes[route]?.active || 0) > 0);
    return optionalRoutes.busy() || options.providerRuntime?.busy?.() === true || nativeImages.stats().active > 0 || activeRequests || antigravityBusy;
  };
  handler.exportState = () => {
    const antigravityGateway = antigravity?.exportGatewayState?.() || null;
    return {
      version: 1,
      history: exportResponseHistory(),
      optional: optionalRoutes.exportState(),
      ...(antigravityGateway ? { antigravityGateway } : {}),
    };
  };
  handler.importState = async state => {
    if (state?.version !== 1) throw new Error("Unsupported service-state version");
    importResponseHistory(state.history);
    await optionalRoutes.importState(state.optional);
    if (state.antigravityGateway) {
      const runtime = await geminiRuntime();
      runtime.importGatewayState(state.antigravityGateway);
    }
  };
  handler.gatewayBusy = () => antigravity?.gatewayBusy?.() === true;
  handler.releaseGateway = async () => { await antigravity?.releaseGateway?.(); };
  handler.resumeGateway = async () => { await antigravity?.resumeGateway?.(); };
  handler.promoteGateway = async () => { await antigravity?.promoteGateway?.(); };
  handler.commitGateway = () => { antigravity?.commitGateway?.(); };
  handler.flushFailureHistory = options => failureHistory.flush(options);
  handler.cleanup = () => {
    disposed = true;
    activityEvents.close();
    optionalRoutes.dispose();
    options.dashboardOptions?.serviceControl?.closeNotifications?.();
    copilotWeb?.close?.();
    antigravity?.close?.();
    if (!options.providerRuntime?.privacy) privacy.close();
  };
  return handler;
}

// Public server entry point.

const UNSUPPORTED_UPGRADE_HEADERS = Object.freeze({
  Upgrade: "HTTP/1.1",
  Connection: "Upgrade, close",
  "Content-Length": "0",
});

const UNSUPPORTED_UPGRADE_RESPONSE =
  "HTTP/1.1 426 Upgrade Required\r\n" +
  "Upgrade: HTTP/1.1\r\n" +
  "Connection: Upgrade, close\r\n" +
  "Content-Length: 0\r\n" +
  "\r\n";

const WEBSOCKET_UPGRADE_TOKEN_RE = /^[Ww][Ee][Bb][Ss][Oo][Cc][Kk][Ee][Tt]$/;
const CONNECTION_UPGRADE_TOKEN_RE = /^[Uu][Pp][Gg][Rr][Aa][Dd][Ee]$/;

function headerContainsToken(headerValue, tokenRe) {
  const values = Array.isArray(headerValue)
    ? headerValue
    : typeof headerValue === "string"
      ? [headerValue]
      : [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const token of value.split(",")) {
      if (tokenRe.test(token.trim())) return true;
    }
  }
  return false;
}

function hasConnectionUpgrade(req) {
  return headerContainsToken(req?.headers?.connection, CONNECTION_UPGRADE_TOKEN_RE);
}

// RFC 6455 §4.2.1 restricts WebSocket upgrades to GET requests carrying an
// ASCII case-insensitive `websocket` token in `Upgrade`. Other upgrade offers
// (such as `Upgrade: h2c` from Java/Ktor/JetBrains/curl clients or non-GET
// requests) fall through to Node's HTTP/1.1 request pipeline per RFC 9110 §7.8
// and RFC 9113 §3.2 across all supported Node versions (>= 22.15.0).
export function shouldHandleAdapterUpgrade(req) {
  if (typeof req?.method !== "string" || req.method.toUpperCase() !== "GET") return false;
  return headerContainsToken(req?.headers?.upgrade, WEBSOCKET_UPGRADE_TOKEN_RE);
}

function scheduleSocketDestroy(socket, destroyTimeoutMs = 1000) {
  if (!socket || socket.destroyed) return () => {};
  const timeoutMs = Number.isFinite(destroyTimeoutMs) && destroyTimeoutMs > 0 ? destroyTimeoutMs : 1000;
  let timer = setTimeout(() => {
    timer = null;
    if (!socket.destroyed) socket.destroy?.();
  }, timeoutMs);
  timer.unref?.();
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  socket.once?.("close", clearTimer);
  return clearTimer;
}

export function refuseUnsupportedUpgrade(socket, { destroyTimeoutMs = 1000 } = {}) {
  if (!socket) return;
  socket.on?.("error", () => {});
  if (socket.destroyed || !socket.writable) {
    socket.destroy?.();
    return;
  }
  const clearTimer = scheduleSocketDestroy(socket, destroyTimeoutMs);
  try {
    socket.setNoDelay?.(true);
    socket.resume?.();
    socket.end(UNSUPPORTED_UPGRADE_RESPONSE);
  } catch {
    clearTimer();
    socket.destroy?.();
  }
}

function refuseUnsupportedUpgradeResponse(res, { destroyTimeoutMs = 1000 } = {}) {
  const socket = res?.socket;
  if (!socket || socket.destroyed || !socket.writable || res.destroyed || res.writableEnded) {
    socket?.destroy?.();
    return;
  }
  const clearTimer = scheduleSocketDestroy(socket, destroyTimeoutMs);
  try {
    socket.setNoDelay?.(true);
    res.sendDate = false;
    res.writeHead(426, UNSUPPORTED_UPGRADE_HEADERS);
    res.end();
  } catch {
    clearTimer();
    socket.destroy?.();
  }
}

export async function startAdapter(port = 2026, host = "127.0.0.1", options = {}) {
  const handoffState = options.handoffState;
  options = { ...options };
  delete options.handoffState;
  const ownsTerminalActivity = !Object.hasOwn(options, "terminalActivity");
  const terminalActivity = ownsTerminalActivity
    ? createTerminalActivityIndicator({ theme: options.terminalAnimationTheme })
    : options.terminalActivity;
  const handler = createAdapterHandler({ ...options, terminalActivity });
  // Refuse unsupported WebSocket upgrades directly at the HTTP request entry
  // without attaching a server "upgrade" listener. Leaving listenerCount("upgrade")
  // at 0 makes Node's HTTP/1.1 parser route non-WebSocket upgrade offers (e.g.
  // `Upgrade: h2c` and non-GET requests) to the normal request handler across
  // all supported Node versions (>= 22.15.0), including runtimes that predate
  // `http.createServer({ shouldUpgradeCallback })`.
  const requestListener = (req, res) => {
    if (hasConnectionUpgrade(req) && shouldHandleAdapterUpgrade(req)) {
      refuseUnsupportedUpgradeResponse(res);
      return;
    }
    return handler(req, res);
  };
  const server = http.createServer(requestListener);
  server.ccdxSnapshot = handler.snapshot;
  server.ccdxActivityProbe = handler.activityProbe;
  server.ccdxSubscribeActivity = handler.subscribeActivity;
  server.ccdxCloseActivity = handler.closeActivity;
  server.ccdxDisconnectActivityStreams = handler.disconnectActivityStreams;
  server.ccdxDrainBackground = () => options.dashboardOptions?.serviceControl?.closeNotifications?.();
  server.ccdxBusy = handler.busy;
  server.ccdxExportState = handler.exportState;
  server.ccdxImportState = handler.importState;
  server.ccdxGatewayBusy = handler.gatewayBusy;
  server.ccdxReleaseGateway = handler.releaseGateway;
  server.ccdxResumeGateway = handler.resumeGateway;
  server.ccdxPromoteGateway = handler.promoteGateway;
  server.ccdxCommitGateway = handler.commitGateway;
  server.ccdxFlushFailureHistory = handler.flushFailureHistory;
  if (handoffState) await handler.importState(handoffState);
  const cleanupTerminalActivity = () => {
    if (ownsTerminalActivity) terminalActivity?.cleanup?.();
    handler.cleanup?.();
  };
  if (options.rebindable) server.ccdxCleanup = cleanupTerminalActivity;
  else server.on("close", cleanupTerminalActivity);

  return new Promise((resolve, reject) => {
    const onListenError = (e) => {
      cleanupTerminalActivity();
      if (e?.code === "EADDRINUSE") {
        reject(new Error(`Adapter address http://${host}:${port} is already in use. Stop the existing ccdx process or set ADAPTER_PORT to another port.`));
        return;
      }
      reject(e);
    };

    server.once("error", onListenError);
    server.listen(port, host, () => {
      server.off("error", onListenError);
      const actualPort = server.address()?.port || port;
      (options.log || console.log)(status("ok", `Adapter listening on http://${host}:${actualPort}`));
      resolve(server);
    });
  });
}
