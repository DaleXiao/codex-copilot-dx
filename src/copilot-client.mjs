import { createCopilotTokenSession } from "./copilot-token-session.mjs";
import { codexCatalogAvailability, codexCatalogDegradation, normalizeModelList, uniqueModelEntries } from "./model-catalog.mjs";
import { MAX_UPSTREAM_MODEL_CATALOG_BYTES, readBoundedResponseText } from "./http-transport.mjs";
import { prepareResponsesPayload, summarizeReqBody } from "./image-optimization.mjs";
import { debugLog } from "./log.mjs";
import { enforceResponsesPayloadByteBudget } from "./responses-byte-budget.mjs";
import { status } from "./status.mjs";
import { splitGeminiToolCallContent, withChatStreamUsage } from "./stream-contract.mjs";
import { markRequestObservation, markUpstreamHeaders, measureRequestStage } from "./stream-performance.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { requestOptionsEvidence } from "./response-failures.mjs";
import { proveUpstreamNotSent, sourceTransport, upstreamProvenNotSent } from "./source-transport.mjs";
import { transportErrorDetails } from "./operation-error.mjs";
import { SOURCE_HTTP_CLIENT } from "./source-response.mjs";
import { abortError, waitForSingleflight } from "./async-signal.mjs";

const TOKEN_REFRESH_ERROR = Symbol("copilot token refresh error");
const LARGE_WIRE_BODY_CHARS = 65536;

export function createCopilotClientRuntime({
  profile = "codex",
  defaultApiBase,
  parseApiBase,
  fetchCopilotUpstream,
  buildHeaders,
  getVSCodeVersion,
  computeInitiator,
  computeVision,
  responsesEndpointPath,
  ...sessionOptions
} = {}) {
  const tokenSession = createCopilotTokenSession({
    ...sessionOptions,
    profile,
    defaultApiBase,
    parseApiBase,
    fetchCopilotUpstream,
  });
  let modelEndpointCache = new Map();
  let endpointAvailability = null;
  const modelListFlights = new Map();

  function cacheModelEndpoints(models) {
    const data = Array.isArray(models) ? models : models?.data;
    if (!Array.isArray(data)) return false;
    const next = new Map();
    for (const model of uniqueModelEntries(data)) {
      const id = String(model?.id || "").trim();
      if (id && Array.isArray(model?.supported_endpoints)) next.set(id, [...model.supported_endpoints]);
    }
    if (!next.size) return false;
    const availability = profile === "codex" ? codexCatalogAvailability(data) : null;
    if (endpointAvailability && codexCatalogDegradation(endpointAvailability, availability)) return false;
    modelEndpointCache = next;
    endpointAvailability = availability;
    return true;
  }

  function getCachedModelEndpoints(modelId) {
    return modelEndpointCache.get(String(modelId || "").trim()) || null;
  }

  function clearModelEndpointCache() {
    modelEndpointCache.clear();
    endpointAvailability = null;
  }

  function prepareFreshAuthorization(headers, args, endpointPath, signal) {
    return () => tokenSession.getToken({ signal }).then(freshToken => {
      headers.Authorization = `Bearer ${freshToken}`;
      args[0] = `${tokenSession.getApiBase()}${endpointPath}`;
    }, error => {
      if (error && typeof error === "object") error[TOKEN_REFRESH_ERROR] = true;
      throw error;
    });
  }

  async function chatCompletions(chatReq, {
    signal,
    fetchImpl,
    retryOptions,
    bodyText,
    interactionId,
    observeBodyWrite,
    onBodySent,
    onUpstreamStart,
    ...sourceOptions
  } = {}) {
    const token = await tokenSession.getToken({ signal });
    const withUsage = chatReq.stream === true ? withChatStreamUsage(chatReq) : chatReq;
    const upstreamReq = splitGeminiToolCallContent(withUsage);
    const messages = upstreamReq.messages || [];
    const serializedBody = typeof bodyText === "string" && upstreamReq === chatReq
      ? bodyText
      : measureRequestStage("serialization", () => JSON.stringify(upstreamReq));
    const headers = buildHeaders({
      token,
      version: getVSCodeVersion(),
      initiator: computeInitiator(messages),
      vision: computeVision(messages),
      interactionId,
    });
    const wireBody = serializedBody.length >= LARGE_WIRE_BODY_CHARS
      ? Buffer.from(serializedBody, "utf8")
      : serializedBody;
    const bodyBytes = typeof wireBody === "string" ? Buffer.byteLength(wireBody) : wireBody.byteLength;
    headers["Content-Length"] = String(bodyBytes);
    const args = [`${tokenSession.getApiBase()}/chat/completions`, {
      method: "POST",
      headers,
      body: wireBody,
      signal,
    }, { fetchImpl, ...retryOptions, observeBodyWrite, onBodySent, observeStream: upstreamReq.stream === true }];
    return sourceTransport({ ...sourceOptions, signal, onUpstreamStart }, { send: fetchCopilotUpstream, model: upstreamReq.model, bodyBytes, stream: upstreamReq.stream === true, observe: true,
      evidence: { payload_bytes: bodyBytes }, prepare: prepareFreshAuthorization(headers, args, "/chat/completions", signal), args });
  }

  async function fetchModels({ signal, fetchImpl, retryOptions }) {
    const token = await tokenSession.getToken({ signal });
    const headers = buildHeaders({ token, version: getVSCodeVersion(), initiator: "user", vision: false });
    const response = await fetchCopilotUpstream(`${tokenSession.getApiBase()}/models`, {
      headers,
      signal,
    }, { fetchImpl, ...retryOptions });
    let body = await readBoundedResponseText(response, {
      maxBytes: MAX_UPSTREAM_MODEL_CATALOG_BYTES,
      label: "Copilot model catalog",
      signal,
    });
    if (response.ok && !signal.aborted) {
      try {
        const parsed = JSON.parse(body), models = normalizeModelList(parsed);
        cacheModelEndpoints(models);
        if (models !== parsed) body = JSON.stringify(models);
      } catch {}
    }
    return { status: response.status, body };
  }

  function listModels({ signal, fetchImpl = fetch, retryOptions } = {}) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    let flight = modelListFlights.get(fetchImpl);
    if (flight?.controller.signal.aborted) {
      modelListFlights.delete(fetchImpl);
      flight = null;
    }
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, waiters: 0, settled: false, promise: null };
      flight.promise = fetchModels({ signal: controller.signal, fetchImpl, retryOptions })
        .finally(() => {
          flight.settled = true;
          if (modelListFlights.get(fetchImpl) === flight) modelListFlights.delete(fetchImpl);
        });
      modelListFlights.set(fetchImpl, flight);
    }
    return waitForSingleflight(flight, signal);
  }

  function cancelModelListFlights() {
    for (const flight of modelListFlights.values()) flight.controller.abort();
    modelListFlights.clear();
  }

  function invalidateCredentials() {
    tokenSession.invalidateCredentials();
    cancelModelListFlights();
    clearModelEndpointCache();
  }

  async function responses(reqBody, {
    assertActive,
    signal,
    fetchImpl,
    retryOptions,
    currentInputStart = 0,
    interactionId,
    onUpstreamStart,
    payloadPrepared = false,
    payloadOptions = {},
    ...sourceOptions
  } = {}) {
    const token = await tokenSession.getToken({ signal });
    const preparedPayload = await prepareResponsesPayload(reqBody, {
      assertActive,
      ...payloadOptions,
      useSavedLimit: true,
      currentInputStart,
      profiles: payloadPrepared ? [] : payloadOptions.profiles,
      skipInitialOptimization: payloadPrepared || payloadOptions.skipInitialOptimization,
      signal,
    });
    const finalizedPayload = enforceResponsesPayloadByteBudget(reqBody, preparedPayload, { assertActive });
    const { bodyText, bodyBytes, stage, adapted } = finalizedPayload;
    const summary = finalizedPayload.stage === preparedPayload.stage
      ? preparedPayload.summary
      : summarizeReqBody(reqBody);
    console.log(status("info", `responses payload bytes=${bodyBytes} input_items=${summary.items} images=${summary.images}`));
    markRequestObservation({ payload_bytes: bodyBytes, images: summary.images });
    if (adapted) debugLog(`responses payload adapted stage=${stage} bytes=${bodyBytes}/${preparedPayload.targetBytes}`);
    const headers = buildHeaders({ token, version: getVSCodeVersion(), initiator: "user", vision: false, interactionId });
    headers["Content-Type"] = "application/json; charset=utf-8";
    headers["Content-Length"] = String(bodyBytes);
    headers.Accept = reqBody.stream ? "text/event-stream" : "application/json";
    try {
      const context = currentRequestContext();
      if (context) context.requestOptions = requestOptionsEvidence(reqBody);
      const endpointPath = responsesEndpointPath();
      const wireBody = bodyText.length >= LARGE_WIRE_BODY_CHARS
        ? Buffer.from(bodyText, "utf8")
        : bodyText;
      const args = [`${tokenSession.getApiBase()}${endpointPath}`, {
        method: "POST",
        headers,
        body: wireBody,
        signal,
      }, { fetchImpl, ...retryOptions, observeBodyWrite: true, observeStream: reqBody.stream === true }];
      return await sourceTransport({ ...sourceOptions, signal, onUpstreamStart }, { send: fetchCopilotUpstream, model: reqBody.model, bodyBytes, stream: reqBody.stream === true, observe: true,
        prepare: prepareFreshAuthorization(headers, args, endpointPath, signal), args });
    } catch (error) {
      if (error.sourceQueue || error.origin === "source_admission" || error[TOKEN_REFRESH_ERROR]) throw error;
      if (signal?.aborted) throw abortError(signal);
      const cause = error?.cause;
      const causeText = cause ? ` (${[cause.code, cause.message].filter(Boolean).join(": ")})` : "";
      const wrapped = new Error(`Copilot responses fetch failed: ${error.message}${causeText}`, { cause: error });
      wrapped.code = typeof error?.code === "string" && error.code ? error.code : "ccdx_api_network_unavailable";
      wrapped.statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 502;
      wrapped.transport = error?.transport || transportErrorDetails(error);
      if (upstreamProvenNotSent(error)) proveUpstreamNotSent(wrapped);
      throw wrapped;
    }
  }

  async function images(operation, body, { signal, fetchImpl, ...sourceOptions } = {}) {
    if (!["generations", "edits"].includes(operation)) throw new Error("Unsupported image operation");
    const token = await tokenSession.getToken({ signal });
    const headers = buildHeaders({ token, version: getVSCodeVersion(), initiator: "user", vision: operation === "edits" });
    const bodyText = JSON.stringify(body);
    markRequestObservation({ payload_bytes: Buffer.byteLength(bodyText), images: body.images?.length || 0 });
    const endpointPath = `/v1/images/${operation}`;
    const args = [`${tokenSession.getApiBase()}${endpointPath}`, {
      method: "POST", headers, body: bodyText, signal, redirect: "error",
    }, { fetchImpl, retries: 0 }];
    const response = await sourceTransport({ ...sourceOptions, signal }, { send: fetchCopilotUpstream, model: body.model, bodyText, stream: false, observe: true,
      prepare: prepareFreshAuthorization(headers, args, endpointPath, signal), args });
    markUpstreamHeaders(response.status);
    return response;
  }

  function responsesCompact(reqBody, options = {}) {
    return responses(reqBody, options);
  }

  function runtimeStatus(now = Date.now()) {
    return {
      ...tokenSession.runtimeStatus(now),
      model_endpoint_cache_entries: modelEndpointCache.size,
      model_list_flights: modelListFlights.size,
    };
  }

  function resetForTests() {
    tokenSession.resetForTests();
    clearModelEndpointCache();
    cancelModelListFlights();
  }

  return Object.freeze({
    [SOURCE_HTTP_CLIENT]: true,
    profile,
    cacheModelEndpoints,
    getCachedModelEndpoints,
    resetModelEndpointCacheForTests: clearModelEndpointCache,
    getApiBase: tokenSession.getApiBase,
    runtimeStatus,
    getCopilotToken: tokenSession.getToken,
    reuseVerifiedAuth: tokenSession.reuseVerifiedAuth,
    invalidateCredentials,
    resetTokenForTests: tokenSession.resetForTests,
    chatCompletions,
    listModels,
    resetModelListSingleflightForTests: cancelModelListFlights,
    responses,
    responsesCompact,
    images,
    resetForTests,
  });
}
