import { isProviderId } from "./provider-metadata.mjs";
import { claudeModelEntries, resolveClaudeModel } from "./claude-models.mjs";
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createRequestAbort, abortErrorStatusCode, readJsonBody, readBoundedResponseText, writeOrDrain, MAX_UPSTREAM_ERROR_BODY_BYTES } from "./http-transport.mjs";
import { createRequestAdmission } from "./request-admission.mjs";
import { loadRuntimeConfig } from "./runtime-config.mjs";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { runWithRequestContext, currentRequestContext, observeRequestedModel } from "./request-context.mjs";
import { upstreamErrorEvidence, requestOptionsEvidence } from "./response-failures.mjs";
import { createStreamPerformanceMetrics, isMessagesOutputDelta, markRequestObservation, markToolActivity } from "./stream-performance.mjs";
import { buildMessagesUsageRecord, recordUsage } from "./usage-store.mjs";
import { redactDiagnosticText } from "./diagnostic-text.mjs";
import { decodedBodyLimitPreference } from "./user-settings.mjs";
import { operationErrorDetails, transportErrorDetails } from "./operation-error.mjs";
import { observeSourceStreamFailure } from "./source-admission.mjs";
import { requestApplication } from "./request-application.mjs";
import { observeContextSession } from "./context-metrics.mjs";
import { catalogCapabilities } from "./model-capabilities.mjs";
import { createApiTokenCounter } from "./providers/api-token-count.mjs";
import { MESSAGES_TOOL_GUARD } from "./messages-tool-schema.mjs";
import { isCompactionRequest, compactionScope } from "./context-compaction.mjs";
import { compactionSummarizer } from "./context-compaction-wire.mjs";
import { requestPurpose } from "./request-context.mjs";
import { messagesWithEffortDefault } from "./client-effort.mjs";
import { isClaudeHealthProbe } from "./providers/claude-health-probes.mjs";

const invalidSystemPolicy = () => Object.assign(new Error("System instructions must contain text"), { code: "ccdx_messages_system_invalid", statusCode: 400 });
const systemTextBlocks = content => {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content) && content.every(block => block?.type === "text" && typeof block.text === "string")) return content;
  throw invalidSystemPolicy();
};

// Alias mapping never selects a content transformation. The resolved endpoint's
// protocol policy owns it; a model can explicitly override inline-role support.
export function applyMessagesSystemPolicy(body, mode = "passthrough") {
  if (mode === "passthrough") return body;
  if (!["native", "legacy"].includes(mode)) throw invalidSystemPolicy();
  const messages = [], instructions = [];
  let leading = true;
  for (const message of body.messages) {
    if (message?.role === "system" && (mode === "legacy" || leading)) instructions.push(...systemTextBlocks(message.content));
    else {
      messages.push(message);
      leading = false;
    }
  }
  return instructions.length ? { ...body, system: [...(body.system === undefined ? [] : systemTextBlocks(body.system)), ...instructions], messages } : body;
}
import { sourceResponseReader, observeSourceRead, failSourceRead, cancelSourceReader, releaseSourceReader, cancelSourceResponse, sourceResponseAccepted } from "./source-response.mjs";

function observeMessagesWindow(provider, model, capability, entry) {
  try {
    if (capability == null) {
      entry ||= resolveClaudeModel(provider.models("claude"), model);
      capability = entry?.protocol_capabilities?.messages ?? entry?.capability;
    }
    if (capability == null && !entry) return;
    const values = capability == null ? catalogCapabilities(entry) : capability.values;
    markRequestObservation({ context_window_tokens: values?.context_window });
  } catch { /* Optional catalog metadata must not change inference availability. */ }
}

function send(res, code, value) {
  if (res.destroyed || res.writableEnded) return;
  const context = currentRequestContext();
  if (code >= 400) context?.onHttpError?.({ code: value?.error?.code, origin: context.errorOrigin || "client_validation" });
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });res.end(JSON.stringify(value));
}
const apiError = (code, message) => ({ type: "error", error: { type: "api_error", code, message } });
const MAX_TERMINAL_DRAIN_BYTES = 64 * 1024;
const TERMINAL_DRAIN_TIMEOUT_MS = 1000;
async function drainAfterMessageStop(reader) {
  let bytes = 0, ended = false;
  const cancel = () => { try { void cancelSourceReader(reader).catch(() => {}); } catch {} };
  const timer = setTimeout(cancel, TERMINAL_DRAIN_TIMEOUT_MS);timer.unref?.();
  try {
    while (true) {
      let next;try { next = await reader.read(); } catch (error) { failSourceRead(reader);throw error; }
      observeSourceRead(reader, next);const { done, value } = next;
      if (done) { ended = true;break; }
      bytes += value.byteLength;
      if (bytes > MAX_TERMINAL_DRAIN_BYTES) break;
    }
  } catch { /* The response has already ended for the client. */ }
  finally {
    clearTimeout(timer);if (!ended) cancel();
    try { releaseSourceReader(reader); } catch {}
  }
}
const hasMessageState = block => Boolean(block && (block.id || block.signature || block.data
  || typeof block.text === "string" && block.text.length || typeof block.thinking === "string" && block.thinking.length));
function authenticated(headers, key) {
  const candidates = [headers["x-api-key"], typeof headers.authorization === "string" ? /^Bearer (.+)$/i.exec(headers.authorization)?.[1] : null];
  const expected = Buffer.from(key);
  return candidates.some(value => typeof value === "string" && Buffer.byteLength(value) === expected.length && timingSafeEqual(Buffer.from(value), expected));
}

const CLAUDE_SSE_WRITE_BATCH_BYTES = 64 * 1024;

async function writeFrameBatches(res, frames, signal) {
  if (!frames.length) return true;
  if (frames.length === 1) return writeOrDrain(res, frames[0], { signal });
  let batch = [];
  let batchBytes = 0;
  for (let i = 0; i < frames.length; i++) {
    const chunk = frames[i];
    if (batch.length > 0 && batchBytes + chunk.byteLength > CLAUDE_SSE_WRITE_BATCH_BYTES) {
      const merged = batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes);
      if (!await writeOrDrain(res, merged, { signal })) return false;
      batch = [];
      batchBytes = 0;
    }
    batch.push(chunk);
    batchBytes += chunk.byteLength;
  }
  if (batch.length > 0) {
    const merged = batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes);
    if (!await writeOrDrain(res, merged, { signal })) return false;
  }
  return true;
}

// Observe bounded SSE frames. Alias clients rewrite only message_start.model;
// other frames retain their wire text. Client backpressure controls upstream reads.
export function createMessagesObserver(onEvent, maxBytes = 8 * 1024 * 1024, clientModel = null) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments = [], lineBytes = 0, data = [], frameBytes = 0, wire = [], wireBytes = 0, output = [];
  let pendingCR = false, bareCR = false, optionalLF = false;
  const frame = () => {
    let value;
    if (data.length) {
      const payload = data.length === 1 ? data[0] : data.join("\n");
      try { value = JSON.parse(payload); } catch { throw new Error("Invalid Claude stream event"); }
      onEvent(value);
    }
    if (wire.length) {
      if (clientModel && value?.type === "message_start" && value.message && typeof value.message === "object" && !Array.isArray(value.message)) {
        const replacement = JSON.stringify({ ...value, message: { ...value.message, model: clientModel } });
        let replaced = false;
        wire = wire.map(entry => {
          if (!entry.startsWith("data:")) return entry;
          if (replaced) return "";
          replaced = true;
          return `data: ${replacement}${entry.endsWith("\r\n") ? "\r\n" : entry.endsWith("\n") ? "\n" : entry.endsWith("\r") ? "\r" : ""}`;
        });
      }
      output.push(Buffer.from(wire.length === 1 ? wire[0] : wire.join("")));
      wire.length = 0;
      wireBytes = 0;
    }
    data.length = 0;
    frameBytes = 0;
  };
  const line = (value, newline = true, bytes) => {
    const rawBytes = bytes ?? Buffer.byteLength(value);
    wireBytes += rawBytes + (newline ? 1 : 0);
    if (wireBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
    wire.push(newline ? value + "\n" : value);
    let strippedBytes = rawBytes;
    if (value.endsWith("\r")) {
      value = value.slice(0, -1);
      strippedBytes -= 1;
    }
    if (!value) frame();
    else if (value.charCodeAt(0) === 123 /* { */) {
      let error; try { error = JSON.parse(value); } catch {}
      if (error?.type === "error" || error?.error && typeof error.error === "object") {
        onEvent({ ...error, type: "error" });
        throw new Error("Upstream returned a JSON error outside an SSE data frame");
      }
    } else if (value.startsWith("data:")) {
      const stripOffset = value.length > 5 && value.charCodeAt(5) === 32 ? 6 : 5;
      const part = value.slice(stripOffset);
      frameBytes += strippedBytes - stripOffset;
      if (frameBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
      data.push(part);
    }
  };
  const completeLine = ending => {
    const joined = fragments.length === 1 ? fragments[0] : fragments.join("");
    const hasCR = ending.startsWith("\r");
    line(hasCR ? joined + "\r" : joined, ending.endsWith("\n"), lineBytes + (hasCR ? 1 : 0));
    fragments.length = 0;
    lineBytes = 0;
  };
  function consume(text) {
    let start = 0;
    if (!bareCR && text.length) {
      const tailCR = fragments.length > 0 && fragments[fragments.length - 1].endsWith("\r");
      if (tailCR && text.charCodeAt(0) !== 10) {
        bareCR = true;
        fragments[fragments.length - 1] = fragments[fragments.length - 1].slice(0, -1);
        lineBytes--;
        completeLine("\r");
      }
    }
    if (!bareCR) {
      let nextCR = text.indexOf("\r", start);
      while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        const part = text.slice(start, end);
        if (nextCR >= 0 && nextCR < end - 1) { bareCR = true; break; }
        const partBytes = Buffer.byteLength(part);
        if (fragments.length === 0 && newline >= 0) {
          if (partBytes > maxBytes || wireBytes + partBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
          line(part, true, partBytes);
          start = newline + 1;
          if (nextCR >= 0 && nextCR === end - 1) nextCR = text.indexOf("\r", start);
          continue;
        }
        lineBytes += partBytes;
        if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
        fragments.push(part);
        if (newline < 0) break;
        line(fragments.length === 1 ? fragments[0] : fragments.join(""), true, lineBytes);
        fragments.length = 0;
        lineBytes = 0;
        start = newline + 1;
        if (nextCR >= 0 && nextCR === end - 1) nextCR = text.indexOf("\r", start);
      }
      if (!bareCR) return;
    }
    if (optionalLF) {
      optionalLF = false;
      if (text.startsWith("\n")) { output.push(Buffer.from("\n")); start = 1; }
    }
    if (pendingCR && start < text.length) {
      pendingCR = false;
      if (text.charCodeAt(start) === 10) { completeLine("\r\n"); start++; }
      else { bareCR = true; completeLine("\r"); }
    }
    while (start < text.length) {
      const lf = text.indexOf("\n", start), cr = text.indexOf("\r", start);
      const end = lf < 0 ? (cr < 0 ? text.length : cr) : cr < 0 ? lf : Math.min(lf, cr);
      const part = text.slice(start, end);
      lineBytes += Buffer.byteLength(part);
      if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
      fragments.push(part);
      if (end === text.length) break;
      if (text.charCodeAt(end) === 10) { completeLine("\n"); start = end + 1; continue; }
      if (end + 1 === text.length) {
        if (bareCR && lineBytes === 0) { completeLine("\r"); optionalLF = true; }
        else pendingCR = true;
        break;
      }
      if (text.charCodeAt(end + 1) === 10) { completeLine("\r\n"); start = end + 2; }
      else { bareCR = true; completeLine("\r"); start = end + 1; }
    }
  }
  return {
    write(chunk) { output = []; consume(decoder.decode(chunk, { stream: true })); return output; },
    finish() {
      output = [];
      consume(decoder.decode());
      if (pendingCR) { pendingCR = false; completeLine("\r"); }
      if (!bareCR && fragments.length > 0 && fragments[fragments.length - 1].endsWith("\r")) {
        fragments[fragments.length - 1] = fragments[fragments.length - 1].slice(0, -1);
        lineBytes--;
        completeLine("\r");
      }
      if (fragments.length) completeLine("");
      if (wire.length) wire.push("\n\n");
      frame();
      return output;
    },
  };
}

// Only schema-recovery responses need this extra frame pass. Keep the ordinary
// Messages parser unchanged so normal streams do not pay for tool validation.
function createGuardedMessagesObserver(onEvent, maxBytes, clientModel, guard, restore) {
  const pending = [], observer = createMessagesObserver(event => pending.push(event), maxBytes, clientModel);
  const filter = frames => {
    const output = [];
    for (const chunk of frames) {
      const parts = chunk.toString("utf8").split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""));
      if (parts.length && !pending.length) throw new Error("Missing Claude stream event");
      const event = parts.length ? pending.shift() : undefined;
      for (const result of guard.frame(event, chunk, parts.join("\n"), restore)) {
        if (result.event !== undefined) onEvent(result.event);
        output.push(result.chunk);
      }
    }
    if (pending.length) throw new Error("Missing Claude stream frame");
    return output;
  };
  const run = (method, chunk) => {
    try { return filter(method === "write" ? observer.write(chunk) : observer.finish()); }
    catch (error) {
      for (const event of pending.splice(0)) if (event?.type === "error") onEvent(event);
      throw error;
    }
  };
  return { write: chunk => run("write", chunk), finish: () => run("finish") };
}

function malformedTextBlock(body) {
  const invalidIndex = content => Array.isArray(content)
    ? content.findIndex(block => block?.type === "text" && typeof block.text !== "string") : -1;
  const system = invalidIndex(body.system);
  if (system >= 0) return `system[${system}].text`;
  for (const [index, message] of body.messages.entries()) {
    if (message?.role !== "user" && message?.role !== "system") continue;
    const block = invalidIndex(message.content);
    if (block >= 0) return `messages[${index}].content[${block}].text`;
  }
  return null;
}

export function createClaudeGatewayHandler({ provider, apiKey, desktopAliases = false, appContract, messagesSystemMode = "passthrough", log = () => {}, onRequest = () => {}, env = process.env, performance: sharedPerformance, validateConversation,
  resolveRequest, privacy, compaction, privacyClient = "claude", record = recordUsage, acquireRequest = createRequestAdmission({ maxBytes: 16 * 1024 * 1024, maxQueued: 8 }) } = {}) {
  if (!provider || !isProviderId(provider.id) || typeof apiKey !== "string" || apiKey.length < 32) throw new Error("Claude gateway requires a provider and private local key");
  const config = loadRuntimeConfig(env), performance = sharedPerformance || createStreamPerformanceMetrics({ routeNames: ["messages"] });
  const decodedLimit = decodedBodyLimitPreference({ env }).bytes;
  const stats = { total: 0, active: 0, completed: 0, incomplete: 0, failed: 0, cancelled: 0, last_request_at: null, last_model: null };
  const countCoordinators = new WeakMap();
  async function dispatch(req, res) {
    let selectedProvider = provider, finishProvider = () => {};
    if (!isLoopbackAddress(req.socket?.remoteAddress) || req.headers.host === undefined || !isLoopbackHostHeader(req.headers.host)
      || Object.hasOwn(req.headers, "origin")) { send(res, 403, apiError("ccdx_local_only", "The Claude gateway accepts native local clients only"));return; }
    if (!authenticated(req.headers, apiKey)) { send(res, 401, apiError("ccdx_gateway_auth", "Invalid local gateway credential"));return; }
    let pathname;try { pathname = new URL(req.url, "http://localhost").pathname; } catch { send(res, 400, apiError("ccdx_invalid_path", "Invalid request path"));return; }
    if (req.method === "GET" && pathname === "/v1/models") {
      try {
        const entries = provider.models("claude");
        const models = claudeModelEntries(entries, { desktopAliases, appContract }).map((entry, index) => ({ id: entry.name, type: "model", ...(entry.supports1m ? { supports_1m: true } : {}),
          ...(entry.behavesAs ? { behaves_as: entry.behavesAs, max_effort_level: entry.maxEffort } : {}),
          display_name: entry.labelOverride || typeof entries[index].name === "string" && entries[index].name || entry.name }));
        send(res, 200, { data: models, has_more: false, first_id: models[0]?.id || null, last_id: models.at(-1)?.id || null });
      } catch (error) { send(res, 503, apiError(error.code || "ccdx_catalog_unavailable", "Claude model discovery is unavailable; refresh the provider catalog.")); }
      return;
    }
    if (!["/v1/messages", "/v1/messages/count_tokens"].includes(pathname)) { send(res, 404, apiError("ccdx_not_found", "Not found"));return; }
    if (req.method !== "POST") { send(res, 405, apiError("ccdx_method", "Use POST"));return; }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) { send(res, 415, apiError("ccdx_media_type", "Expected application/json"));return; }
    const parent = currentRequestContext();
    if (parent) parent.provider = provider.id;
    const countTokens = pathname.endsWith("/count_tokens"), requestId = parent?.requestId || randomUUID();
    const compacting = !countTokens && isCompactionRequest("messages", null, req.headers);
    const purpose = requestPurpose(req.headers["x-ccdx-purpose"], compacting ? "compaction" : "conversation");
    const tracker = countTokens ? parent?.streamPerformance : performance.begin("messages", { requestId, purpose, application: requestApplication(req.headers, "claude") });
    if (!resolveRequest) tracker?.setProvider(provider.id);
    const abort = createRequestAbort(req, res);
    let release = () => {}, conversation, outcome = "failed", model = null, configuredModel = null, clientModel = null, responseId = null, usage = null, stopReason = null, streamed = false, sawStop = false, failedEvent = false, deliveryCancelled = false;
    let selectedModel, selectedCapability, selectedEffortDefault;
    let terminalOrigin = "client_validation", failureStatus = null, countDeadline = null, rejectionReason;
    if (!countTokens) { stats.total++;stats.active++;stats.last_request_at = new Date().toISOString(); }
    const context = parent || { requestId, purpose: req.headers["x-ccdx-purpose"] };
    if (!countTokens) context.purpose = purpose;
    context.provider = selectedProvider.id;context.application = requestApplication(req.headers, "claude");
    context.streamPerformance = tracker;context.route = countTokens ? "messages_count_tokens" : "messages";
    if (context.verifiedApplication) tracker?.observeContext({ verified_application: context.verifiedApplication });
    await runWithRequestContext(context, async () => {
      try {
        release = await acquireRequest(req, { signal: abort.signal, streamingBody: true });
        abort.setTimeout(config.requestBodyTimeoutMs, "request_body_timeout");
        let body = await readJsonBody(req, { admission: release, signal: abort.signal, maxBodyBytes: config.maxBodyBytes, maxDecodedBodyBytes: decodedLimit });
        abort.setTimeout(config.upstreamTimeoutMs, "messages_prepare_timeout");
        observeRequestedModel(body);
        if (compacting) markRequestObservation({ compaction: 1 });
        context.requestOptions = requestOptionsEvidence(body);
        if (context.requestOptions.client_tool_errors_received) markRequestObservation({ client_tool_errors_received: context.requestOptions.client_tool_errors_received });
        if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
          send(res, 400, apiError("ccdx_messages_invalid", "Expected a model and messages array"));return;
        }
        const invalidText = malformedTextBlock(body);
        if (invalidText) {
          failureStatus = 400;
          send(res, failureStatus, { type: "error", error: { type: "invalid_request_error",
            code: "ccdx_messages_text_invalid", param: invalidText, message: `${invalidText} must be a string.` } });
          return;
        }
        const apiVersion = req.headers["anthropic-version"];
        if (typeof apiVersion === "string" && apiVersion.trim() === "2026-10-21") {
          const parameter = ["temperature", "top_p", "top_k"].find(name => Object.hasOwn(body, name));
          if (parameter) {
            failureStatus = 400;
            send(res, failureStatus, { type: "error", error: { type: "invalid_request_error",
              code: "ccdx_messages_sampling_removed", param: parameter,
              message: `${parameter} is unsupported in Anthropic API version 2026-10-21. Remove this parameter before retrying.` } });
            return;
          }
        }
        const healthProbe = Boolean(resolveRequest && privacyClient === "claude_app" && !countTokens
          && !compacting && isClaudeHealthProbe(body, req.headers));
        if (healthProbe) {
          context.purpose = "diagnostic";
          tracker?.setPurpose("diagnostic");
          markRequestObservation({ health_probe_state: "recognized" });
        }
        if (resolveRequest) {
          const resolved = await resolveRequest(body, req);
          selectedProvider = resolved.provider;finishProvider = resolved.finish || finishProvider;
          configuredModel = resolved.model;clientModel = body.model === configuredModel ? null : body.model;
          selectedCapability = resolved.capability;
          selectedEffortDefault = resolved.effortDefault;
          body = { ...body, model: configuredModel };tracker?.setProvider(selectedProvider.id);
          const context = currentRequestContext();if (context) context.provider = selectedProvider.id;
        }
        const inlineSystem = selectedCapability?.values?.mid_conversation_system;
        body = applyMessagesSystemPolicy(body, inlineSystem === true ? "native" : inlineSystem === false ? "legacy" : selectedProvider.messagesSystemMode ?? messagesSystemMode);
        model = body.model;streamed = !countTokens && body.stream === true;
        if (!resolveRequest && (provider.configuredModels || desktopAliases)) {
          selectedModel = resolveClaudeModel(provider.models("claude"), model, { desktopAliases });
          configuredModel = selectedModel?.id;
        }
        if (desktopAliases && !configuredModel) throw Object.assign(new Error("The selected model is unavailable"), { code: "ccdx_api_model_unavailable", statusCode: 400 });
        if (desktopAliases && configuredModel !== model) { clientModel = model;model = configuredModel;body = { ...body, model }; }
        const requestedEffort = body.output_config?.effort;
        if (!countTokens && !healthProbe) body = messagesWithEffortDefault(body, selectedEffortDefault, selectedCapability);
        stats.last_model = model;
        context.model = configuredModel || model;
        if (!countTokens) {
          markRequestObservation({ max_output_tokens_requested: body.max_tokens, reasoning_effort_requested: requestedEffort });
          observeMessagesWindow(selectedProvider, configuredModel || model, selectedCapability, selectedModel);
        }
        tracker?.setModel(configuredModel || model, { configured: Boolean(configuredModel) });
        conversation = await validateConversation?.(body, req.headers, selectedProvider, abort.signal);
        if (!countTokens) observeContextSession(body, req.headers, selectedProvider, "messages");
        terminalOrigin = "transport";
        const sourceCall = compacting && compaction ? (value, options) => {
          let limits = selectedCapability?.values;
          if (!limits) try { const entry = selectedModel || resolveClaudeModel(selectedProvider.models("claude"), value.model);limits = entry?.protocol_capabilities?.messages?.values || entry?.capability?.values || catalogCapabilities(entry || {}); } catch { limits = {}; }
          return compaction.run({ body: value, protocol: "messages", scope: compactionScope(selectedProvider, privacyClient, "messages"), source: selectedProvider.id,
            client: privacyClient, inputLimit: limits.max_input_tokens || limits.context_window, outputAllowance: value.max_tokens || 0,
            native: selectedProvider.client.messages, options, summarize: compactionSummarizer(value, "messages", selectedProvider.client.messages),
            onActivity: () => abort.setTimeout(config.streamIdleTimeoutMs, "compaction_idle_timeout") });
        } : selectedProvider.client.messages;
        const call = privacy?.wrap(sourceCall, { res, protocol: "messages", client: privacyClient }) || sourceCall;
        let upstreamHeadersObserved = false;
        const callOptions = { headers: req.headers, countTokens, signal: abort.signal, sourceBodyManaged: true,
          ...(healthProbe ? { onClaudeHealthProbe(result) {
            context.claudeHealthProbe = result;
            markRequestObservation({ health_probe_state: result.state, health_probe_shape: result.shape,
              health_probe_group: result.group, ...(result.reused ? { health_probe_reused: 1 } : {}) });
          } } : {}),
          onUpstreamErrorHeaders(status) { upstreamHeadersObserved = true;tracker?.upstreamHeaders(status);body = null;release();release = () => {}; },
          onCountObservation(value) {
            context.countObservation = { ...context.countObservation, ...value };
            if (value.upstream) { context.upstreamAttempts = (context.upstreamAttempts || 0) + 1;tracker?.upstreamStarted(false); }
          },
          onUpstreamStart() {
            if (abort.signal.aborted) throw abort.signal.reason;
            const timeout = streamed ? config.streamHandshakeTimeoutMs : config.upstreamTimeoutMs;
            if (countTokens) countDeadline ??= Date.now() + timeout;
            abort.setTimeout(countTokens ? Math.max(1, countDeadline - Date.now()) : timeout, "upstream_timeout");
          } };
        let upstream;
        if (countTokens && selectedProvider.coordinateMessagesCounts) {
          let counter = countCoordinators.get(selectedProvider);
          if (!counter) {
            counter = createApiTokenCounter({ request: (value, options) => options.perform(value, options) });
            countCoordinators.set(selectedProvider, counter);
          }
          upstream = await counter.count(body, { ...callOptions, perform: call });
        } else upstream = await call(body, callOptions);
        const toolGuard = upstream[MESSAGES_TOOL_GUARD];
        const restoreToolInput = toolGuard && (privacy?.restoreToolValue || privacy?.restoreResponse)
          ? value => (privacy.restoreToolValue ? privacy.restoreToolValue(res, value) : privacy.restoreResponse(res, value))
          : null;
        body = null;
        terminalOrigin = upstream.ok ? "upstream_response" : "upstream_http";
        if (!upstreamHeadersObserved) tracker?.upstreamHeaders(upstream.status);
        release();release = () => {};
        try { onRequest({ client: req.headers["x-ccdx-client"] === "claude-app" ? "claude_app" : req.headers["x-ccdx-client"] === "claude-code" ? "claude_code" : "claude" }, req); } catch {}
        const headers = safeUpstreamResponseHeaders(upstream.headers);
        for (const [name, value] of upstream.headers) if (/^anthropic-ratelimit-[a-z0-9-]+$/.test(name)) headers[name] = value;
        if (!upstream.ok || !streamed) {
          const raw = await readBoundedResponseText(upstream, { maxBytes: upstream.ok ? config.maxUpstreamResponsesResponseBytes : MAX_UPSTREAM_ERROR_BODY_BYTES,
            label: "Claude gateway response", signal: abort.signal });
          let value;
          if (toolGuard && upstream.ok && !countTokens) value = toolGuard.validateMessage(raw, restoreToolInput);
          else try { value = JSON.parse(raw); } catch {}
          const modelFailure = upstream.ok && (!value?.type || value.type === "error") && value?.error && typeof value.error === "object" && !Array.isArray(value.error)
            && ["code", "type", "message"].some(key => typeof value.error[key] === "string" && value.error[key].trim())
            && !["content", "output", "choices", "candidates"].some(key => Array.isArray(value[key]) && value[key].length);
          if (modelFailure) {
            observeSourceStreamFailure(upstream, value.error);
            const evidence = upstreamErrorEvidence(raw);
            context.onHttpError?.({ ...evidence, code: evidence.code || evidence.error_type || "upstream_error", model_error: true, origin: "upstream_response", headers: upstream.headers });
          }
          if (!upstream.ok) context.onHttpError?.({ ...upstreamErrorEvidence(raw, { status: upstream.status }),
            origin: context.countObservation?.cached ? "capability_cache" : "upstream_http", headers: upstream.headers });
          if (!countTokens && upstream.ok && value?.type === "message" && Array.isArray(value.content)) {
            markToolActivity(value, "messages");
            if (value.content.some(hasMessageState)) await conversation?.commit?.({ tool: value.content.some(block => block?.type === "tool_use") });
            abort.signal.throwIfAborted();
            model = value.model || model;responseId = value.id;usage = value.usage;stopReason = value.stop_reason;
            sawStop = typeof stopReason === "string";outcome = stopReason === "max_tokens" ? "incomplete" : sawStop ? "completed" : "failed";
          } else if (countTokens && upstream.ok && !modelFailure) outcome = "completed";
          const outgoing = clientModel && !countTokens && upstream.ok && value?.type === "message" ? JSON.stringify({ ...value, model: clientModel }) : raw;
          if (!res.destroyed && !res.writableEnded) { res.writeHead(upstream.status, headers);res.end(outgoing); }
        } else {
          if (!/^text\/event-stream(?:\s*;|$)/i.test(upstream.headers.get("content-type") || "")) { await cancelSourceResponse(upstream).catch(() => {});throw new Error("Expected a Claude event stream"); }
          abort.setTimeout(config.streamIdleTimeoutMs, "stream_idle_timeout");
          res.writeHead(upstream.status, { ...headers, "Cache-Control": "no-cache" });
          let commitState = null, conversationCommitted = false;
          const commitOutput = async () => {
            if (commitState && !conversationCommitted && conversation?.commit) {
              conversationCommitted = await conversation.commit(commitState) === true;
              abort.signal.throwIfAborted();
            }
            commitState = null;
          };
          const observe = event => {
            if (event.type === "error") {
              observeSourceStreamFailure(upstream, event.error);
              failedEvent = true;outcome = "failed";
              const evidence = upstreamErrorEvidence(JSON.stringify(event));
              context.onHttpError?.({ ...evidence, code: evidence.code || evidence.error_type || "upstream_error", model_error: true, origin: "upstream_event", headers: upstream.headers });return;
            }
            if (sawStop || failedEvent) return;
            if (event.type === "content_block_start") markToolActivity(event, "messages");
            if (event.type === "content_block_start" && hasMessageState(event.content_block)
              || event.type === "content_block_delta" && (isMessagesOutputDelta(event.delta) || event.delta?.type === "signature_delta" && event.delta.signature)) {
              if (!conversationCommitted) commitState = { tool: commitState?.tool === true || event.content_block?.type === "tool_use" };
            }
            if (event.type === "message_start") { responseId = event.message?.id;model = event.message?.model || model;usage = event.message?.usage || {}; }
            if (event.type === "content_block_delta" && isMessagesOutputDelta(event.delta)) tracker?.firstOutput();
            if (event.type === "message_delta") {
              usage = { ...usage, ...Object.fromEntries(Object.entries(event.usage || {}).filter(([, value]) => value != null)) };
              stopReason = event.delta?.stop_reason || stopReason;
            }
            if (event.type === "message_stop") { sawStop = true;sourceResponseAccepted(upstream);outcome = stopReason === "max_tokens" ? "incomplete" : "completed"; }
          };
          const observer = toolGuard
            ? createGuardedMessagesObserver(observe, config.maxSseBufferBytes, clientModel, toolGuard, restoreToolInput)
            : createMessagesObserver(observe, config.maxSseBufferBytes, clientModel);
          const reader = sourceResponseReader(upstream);
          let draining = false, downstreamClosed = false;
          try {
            while (true) {
              let next;try { next = await reader.read(); } catch (error) { failSourceRead(reader);throw error; }
              observeSourceRead(reader, next);const { value, done } = next;if (done) { abort.signal.throwIfAborted();break; }
              tracker?.upstreamActivity();abort.setTimeout(config.streamIdleTimeoutMs, "stream_idle_timeout");
              const frames = observer.write(value);
              if (commitState) await commitOutput();
              if (!await writeFrameBatches(res, frames, abort.signal)) { downstreamClosed = true;break; }
              if (sawStop || failedEvent) break;
            }
            if (!downstreamClosed && !sawStop && !failedEvent) {
              const tail = observer.finish();
              if (commitState) await commitOutput();
              if (!await writeFrameBatches(res, tail, abort.signal)) downstreamClosed = true;
            }
            if (downstreamClosed) {
              if (!sawStop && !failedEvent) {
                deliveryCancelled = true;
                outcome = "cancelled";
                terminalOrigin = "client_disconnect";
                markRequestObservation({ delivery_cancelled: 1 });
              }
              return;
            }
            if (!sawStop && !failedEvent) throw new Error("Claude stream ended before message_stop");
            if (!res.writableEnded) res.end();
            if (sawStop && !failedEvent && !abort.signal.aborted && !res.destroyed) {
              draining = true;void drainAfterMessageStop(reader);
            }
          } finally {
            if (!draining) { await cancelSourceReader(reader).catch(() => {});releaseSourceReader(reader); }
          }
        }
      } catch (error) {
        rejectionReason = error.jsonBody?.error?.reason || (error.code === "ccdx_client_source_disabled" ? error.code : undefined);
        const detail = operationErrorDetails(error, { reason: abort.reason });
        deliveryCancelled = detail.source === "cancelled";
        if (deliveryCancelled) markRequestObservation({ delivery_cancelled: 1 });
        if (!deliveryCancelled || !sawStop || failedEvent) outcome = deliveryCancelled ? "cancelled" : "failed";
        const statusCode = detail.status || (abort.reason ? abortErrorStatusCode(abort.reason) : 502);
        failureStatus = statusCode;terminalOrigin = outcome === "cancelled" ? "client_disconnect" : ["privacy", "source_admission"].includes(error.origin) ? error.origin : statusCode < 500 && statusCode !== 429 ? "client_validation" : "transport";
        context.errorOrigin = terminalOrigin;
        const message = redactDiagnosticText(error.message).split(apiKey).join("[redacted]").slice(0, 240);
        const diagnostic = error.code === "ccdx_api_network_unavailable" ? transportErrorDetails(error) : null;
        log(outcome === "cancelled" ? "info" : "warn", `Claude request ${requestId}: ${detail.code}${diagnostic ? ` (${diagnostic.code}, ${diagnostic.phase})` : ""}`);
        tracker?.setErrorOrigin(terminalOrigin);
        context.onHttpError?.({ code: detail.code, origin: terminalOrigin, ...(rejectionReason ? { reason: rejectionReason } : {}), ...(diagnostic ? { transport: diagnostic } : {}) });
        if (deliveryCancelled) return;
        if (!res.headersSent) {
          if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) res.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
          if (typeof error.code === "string" && error.code.startsWith("ccdx_compaction_")) res.setHeader("x-should-retry", "false");
          if (error.origin === "privacy" && Number.isInteger(error.retryAfter) && error.retryAfter > 0) res.setHeader("Retry-After", String(error.retryAfter));
          const value = apiError(abort.reason || error.code || "ccdx_gateway_error", message);
          if (rejectionReason) value.error.reason = rejectionReason;
          if (diagnostic) value.error.diagnostic = diagnostic;
          send(res, statusCode, value);
        }
        else if (!res.destroyed && !res.writableEnded) res.end(`event: error\ndata: ${JSON.stringify(apiError("ccdx_gateway_error", message))}\n\n`);
      } finally {
        conversation?.release?.();release();abort.cleanup();finishProvider();
        if (!countTokens) {
          stats.active--;stats[outcome]++;
          const usageRecord = buildMessagesUsageRecord({ model: configuredModel || model, responseId, usage, mode: streamed ? "stream" : "json",
            client: req.headers["x-ccdx-client"] === "claude-app" ? "claude_app" : req.headers["x-ccdx-client"] === "claude-code" ? "claude_code" : "claude", provider: selectedProvider.id });
          markRequestObservation({ input_tokens: usageRecord?.usage?.input_tokens, output_tokens: usageRecord?.usage?.output_tokens,
            cached_input_tokens: usageRecord?.usage?.cached_input_tokens });
          tracker?.setModel(configuredModel || model, { configured: Boolean(configuredModel) });tracker?.setOutputTokens(usage?.output_tokens);
          tracker?.terminal(outcome, { origin: failedEvent ? "upstream_event" : terminalOrigin, stopReason, reason: stopReason === "max_tokens" ? "max_output_tokens" : undefined });
          tracker?.finish({ failed: outcome === "failed" || outcome === "cancelled" || deliveryCancelled, aborted: deliveryCancelled, statusCode: failureStatus || res.statusCode, rejectionReason });
          if (!context.claudeHealthProbe || usageRecord && context.claudeHealthProbe.claimUsage()) {
            try { void Promise.resolve(record(usageRecord)).catch(() => {}); } catch {}
          }
        }
      }
    });
  }
  const handler = (req, res) => dispatch(req, res).catch(() => send(res, 500, apiError("ccdx_gateway_error", "Claude gateway request failed")));
  handler.snapshot = () => ({ ...stats, admission: acquireRequest.stats(), performance: performance.snapshot() });
  return handler;
}

// Mounted by the main dispatcher. Own only Claude responses, never the shared listener.
export function createClaudeGateway(options = {}) {
  const handler = createClaudeGatewayHandler(options), responses = new Set();
  let closed = false;
  return { port: options.port, snapshot: handler.snapshot,
    handle(req, res) {
      if (closed) { send(res, 503, apiError("ccdx_gateway_closed", "Claude is stopping"));return; }
      responses.add(res);
      return Promise.resolve(handler(req, res)).finally(() => responses.delete(res));
    },
    async close() { closed = true;for (const res of responses) res.destroy?.();responses.clear(); },
  };
}

export async function startClaudeGateway(options = {}) {
  const handler = createClaudeGatewayHandler(options), server = http.createServer(handler);
  server.headersTimeout = 15000;server.requestTimeout = 120000;
  await new Promise((resolve, reject) => { server.once("error", reject);server.listen(options.port ?? 2027, "127.0.0.1", () => { server.off("error", reject);resolve(); }); });
  server.on("error", () => options.log?.("warn", "Claude gateway listener error"));
  return { port: server.address().port, snapshot: handler.snapshot,
    close: () => new Promise(resolve => { server.closeAllConnections();server.close(resolve); }) };
}
