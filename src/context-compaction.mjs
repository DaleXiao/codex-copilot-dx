import { createHash, randomUUID } from "node:crypto";
import { planContextCompaction, compactionItems, compactionMessage } from "./context-compaction-plan.mjs";
import { CCDX_COMPACTION_PREFIX, CCDX_NATIVE_COMPACTION_PREFIX, sealContextCompaction, openContextCompaction, sealNativeCompaction, openNativeCompaction } from "./context-compaction-seal.mjs";
import {
  readSafeUpstreamReason,
  UPSTREAM_LIMIT_KIND,
  COMPACTION_404_NON_FALLBACK_CODES,
  COMPACTION_404_ROUTE_UNSUPPORTED_TEXT,
  COMPACTION_404_DEPLOYMENT_MISSING_TEXT,
  COMPACTION_404_MODEL_MISSING_TEXT,
  COMPACTION_404_EXPLICIT_AUTH_TEXT,
  COMPACTION_404_AUTH_TEXT,
  COMPACTION_404_PERMISSION_TEXT,
} from "./safe-upstream-error.mjs";
import { currentRequestContext, runWithRequestContext } from "./request-context.mjs";
import { recordUsage } from "./usage-store.mjs";
import { boundedDiagnosticText } from "./diagnostic-text.mjs";
import { cancelSourceReader, cancelSourceResponse, cloneSourceResponse, failSourceRead, observeSourceRead, releaseSourceReader, sourceResponseReader, whenSourceReleased } from "./source-response.mjs";

export const COMPACTION_USAGE_RECORDED = Symbol("ccdx-compaction-usage-recorded");
export const compactionScope = (provider, client, protocol) => JSON.stringify([client, provider.id, provider.profileId?.(protocol) || provider.id]);
const MAX_ACTIVE = 2, MAX_SUPPORT = 128, RECOVERY_MS = 5 * 60 * 1000;
const COMPACTION_404_MAX_BYTES = 64 * 1024, COMPACTION_404_TIMEOUT_MS = 200;
const COMPACTION_404_INSPECTABLE_CONTENT_TYPE = /^(?:(?:application|text)\/(?:[a-z0-9._-]+\+)?json|text\/plain)(?:$|[\s;])/;
const fail = (code, message, statusCode = 422) => Object.assign(new Error(message), { code, statusCode });
const cancel = response => { try { void cancelSourceResponse(response).catch(() => {}); } catch {} };
const inputFailure = reason => ["input_length_invalid", "context_length_exceeded", "context_window_exceeded"].includes(reason?.code);

function readCloneChunk(reader, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return;settled = true;signal.removeEventListener("abort", onAbort);fn(value); };
    const onAbort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let pending;
    try { pending = reader.read(); }
    catch (error) { failSourceRead(reader);finish(reject, error);return; }
    Promise.resolve(pending).then(
      value => { observeSourceRead(reader, value);finish(resolve, value); },
      error => { failSourceRead(reader);finish(reject, error); },
    );
    if (signal.aborted) onAbort();
  });
}

async function readBounded404Text(response, { signal, timeoutMs = COMPACTION_404_TIMEOUT_MS, maxBytes = COMPACTION_404_MAX_BYTES } = {}) {
  if (signal?.aborted) signal.throwIfAborted();
  if (!response?.body || typeof response?.clone !== "function") return null;
  // Only clone/inspect 404 bodies that declare JSON (or text/plain); untyped/HTML 404 streams stay uncloned so fallback cancellation preserves source-admission ownership.
  const rawContentType = response.headers?.get?.("content-type") ?? response.headers?.["content-type"] ?? response.headers?.["Content-Type"];
  const contentType = typeof rawContentType === "string" ? rawContentType.trim().toLowerCase() : "";
  if (!contentType || !COMPACTION_404_INSPECTABLE_CONTENT_TYPE.test(contentType)) return null;
  const rawLength = response.headers?.get?.("content-length") ?? response.headers?.["content-length"] ?? response.headers?.["Content-Length"];
  const length = rawLength !== null && rawLength !== undefined && rawLength !== "" ? Number(rawLength) : NaN;
  if (Number.isFinite(length) && length > maxBytes) return null;
  let clone;
  try { clone = cloneSourceResponse(response); } catch { return null; }
  const controller = new AbortController();
  let timer = null, reader, finished = false;
  try {
    if (!clone?.body) return null;
    const deadline = performance.now() + timeoutMs;
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const readSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    reader = sourceResponseReader(clone);
    if (!reader) return null;
    const chunks = [];
    let bytes = 0, bomStage = 0, sawJsonStart = false;
    while (true) {
      if (performance.now() >= deadline) controller.abort();
      const { done, value } = await readCloneChunk(reader, readSignal);
      if (done) { finished = true;break; }
      if (value == null) continue;
      if (Number.isFinite(value.byteLength) && bytes + value.byteLength > maxBytes) return null;
      const chunk = Buffer.isBuffer(value) ? value
        : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(value);
      bytes += chunk.length;
      if (bytes > maxBytes) return null;
      if (!sawJsonStart) {
        for (let i = 0; i < chunk.length; i++) {
          const byte = chunk[i];
          if (bomStage === 0) {
            if (byte === 0xef) { bomStage = 1;continue; }
            bomStage = 3;
          } else if (bomStage === 1) {
            if (byte === 0xbb) { bomStage = 2;continue; }
            return null;
          } else if (bomStage === 2) {
            if (byte === 0xbf) { bomStage = 3;continue; }
            return null;
          }
          if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
          if (byte === 0x7b) { sawJsonStart = true;break; }
          return null;
        }
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes).toString("utf8");
  } catch {
    if (signal?.aborted) signal.throwIfAborted();
    return null;
  } finally {
    clearTimeout(timer);
    if (!finished) {
      try { void (reader ? cancelSourceReader(reader) : cancelSourceResponse(clone)).catch(() => {}); } catch {}
    }
    try { releaseSourceReader(reader); } catch {}
  }
}

function isResponsesCompaction404NonFallbackBody(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return false;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const error = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error) ? parsed.error : parsed;
  for (const field of [error.code, error.upstream_code, error.type]) {
    if (typeof field === "string" && COMPACTION_404_NON_FALLBACK_CODES.has(field.trim().toLowerCase())) return true;
  }
  if (typeof error.code === "string" && error.code.trim().toLowerCase() === "ccdx_api_http_404") return false;
  const message = typeof error.message === "string" ? error.message
    : typeof parsed.message === "string" ? parsed.message
      : typeof parsed.error === "string" ? parsed.error : "";
  if (!message) return false;
  if (COMPACTION_404_EXPLICIT_AUTH_TEXT.test(message)) return true;
  if (COMPACTION_404_ROUTE_UNSUPPORTED_TEXT.test(message)) return false;
  return COMPACTION_404_DEPLOYMENT_MISSING_TEXT.test(message)
    || COMPACTION_404_MODEL_MISSING_TEXT.test(message)
    || COMPACTION_404_AUTH_TEXT.test(message)
    || COMPACTION_404_PERMISSION_TEXT.test(message);
}

async function isResponsesCompaction404NonFallback(response, options) {
  const text = await readBounded404Text(response, options);
  return isResponsesCompaction404NonFallbackBody(text);
}

export function isCompactionRequest(protocol, body, headers = {}) {
  return protocol === "messages" ? headers["x-claude-code-request-class"] === "compaction"
    : protocol === "gemini" && ["summarization", "checkpoint"].includes(body?.requestType);
}

export function resolveGatewayCompactionItem(item, { key, scope, onMappings = () => {} } = {}) {
  if (item?.type !== "compaction" || typeof item.encrypted_content !== "string") return item;
  const value = item.encrypted_content;
  if (value.startsWith(CCDX_COMPACTION_PREFIX)) return compactionMessage("responses", openContextCompaction(value, { key: typeof key === "function" ? key() : key, scope }));
  if (value.startsWith(CCDX_NATIVE_COMPACTION_PREFIX)) {
    const restored = openNativeCompaction(value, { key: typeof key === "function" ? key() : key, scope });onMappings(restored.mappings);
    return { ...item, encrypted_content: restored.encrypted_content };
  }
  return item;
}

export function expandGatewayCompaction(body, options) {
  let changed = false;
  const input = body.input?.map(item => { const next = resolveGatewayCompactionItem(item, options);changed ||= item !== next;return next; });
  return changed ? { ...body, input } : body;
}

export function protectNativeCompactionResult(response, { key, scope, mappings } = {}) {
  const index = response.output?.findIndex(item => item?.type === "compaction" && typeof item.encrypted_content === "string"
    && item.encrypted_content.length > 0
    && !item.encrypted_content.startsWith(CCDX_COMPACTION_PREFIX) && !item.encrypted_content.startsWith(CCDX_NATIVE_COMPACTION_PREFIX));
  if (index === undefined || index < 0) return response;
  const entries = typeof mappings === "function" ? mappings() : mappings;if (!entries?.length) return response;
  return { ...response, output: response.output.map((item, position) => position === index ? { ...item,
    encrypted_content: sealNativeCompaction(item.encrypted_content, entries, { key: typeof key === "function" ? key() : key, scope }) } : item) };
}

export function createContextCompactionService({ enabled = () => true, now = Date.now, recordUsageFn = recordUsage } = {}) {
  const support = new Map(), stats = { native: 0, gateway: 0, failed: 0, active: 0, summary_calls: 0 };let last = null;
  const remember = (scope, value) => {
    support.delete(scope);support.set(scope, value);while (support.size > MAX_SUPPORT) support.delete(support.keys().next().value);
  };
  return {
    snapshot() { return { enabled: enabled() === true, native_attempts: stats.native, gateway_attempts: stats.gateway, failed_operations: stats.failed,
      active_recoveries: stats.active, summary_calls: stats.summary_calls, last: last ? { ...last } : null, sources: [...support.values()].map(value => ({ ...value })) }; },
    async run({ body, protocol, scope, source, model = body.model, client, key, native, summarize, options = {}, inputLimit,
      promptLimit, contextWindow, outputAllowance = 0, restoreText = value => value, onActivity = () => {}, nativeCompaction, nativeKind = "compact" } = {}) {
      const started = now(), owner = createHash("sha256").update(JSON.stringify([scope, model, protocol, nativeKind])).digest("hex"), cached = support.get(owner);
      const modelLabel = boundedDiagnosticText(model, { maxChars: 160, overflow: "unknown" });
      const allowFallback = enabled() === true;
      let nativeResponse, deferredError, calls = 0, usage = {}, failedUsage = false, missingCached = false, recovering = false;
      const deferredOptions = { ...options, onUpstreamErrorHeaders(status) { deferredError = status; } };
      const forwardError = () => { if (deferredError !== undefined) try { options.onUpstreamErrorHeaders?.(deferredError); } catch {} };
      try {
        const skipNative = protocol === "responses" && allowFallback && (nativeCompaction === false || !native || cached?.native === "unavailable" && now() >= cached.at && now() - cached.at < 60000);
        if (!skipNative) {
          if (!native) throw fail("ccdx_compaction_native_unavailable", "This connection has no native compression operation.");
          stats.native++;nativeResponse = await native(body, allowFallback ? deferredOptions : options);
          if (nativeResponse.ok) { remember(owner, { source, model: modelLabel, protocol, native: "http_accepted", at: now() });return nativeResponse; }
        }
        if (!allowFallback) { forwardError();return nativeResponse; }
        let unsupported = protocol === "responses" && (skipNative || [405, 501].includes(nativeResponse.status)
          || nativeResponse.status === 404 && !(await isResponsesCompaction404NonFallback(nativeResponse, { signal: options.signal })));
        const reason = !unsupported && [400, 413, 422].includes(nativeResponse?.status)
          ? await readSafeUpstreamReason(cloneSourceResponse(nativeResponse), { signal: options.signal, compactionFallback: protocol === "responses" }) : null;
        unsupported ||= protocol === "responses" && reason?.code === "compaction_unavailable";
        const inputRejected = protocol === "responses" && reason?.code === "ccdx_compaction_input_rejected";
        if (!unsupported && !inputRejected && !inputFailure(reason)) { stats.failed++;forwardError();return nativeResponse; }
        if (unsupported) remember(owner, { source, model: modelLabel, protocol, native: "unavailable", at: now() });
        if (stats.active >= MAX_ACTIVE) throw fail("ccdx_compaction_busy", "Compression is busy; the original conversation was kept.", 429);
        const positive = value => Number.isSafeInteger(value) && value > 0 ? value : null;
        const minPositive = (...values) => {
          const valid = values.map(positive).filter(value => value !== null);
          return valid.length ? Math.min(...valid) : undefined;
        };
        const basePrompt = positive(promptLimit);
        const baseContext = positive(contextWindow) ?? (basePrompt === null ? positive(inputLimit) : null);
        const reportedMaximum = positive(reason?.maximum);
        const reportedKind = nativeResponse?.[UPSTREAM_LIMIT_KIND] || reason?.[UPSTREAM_LIMIT_KIND]
          || (reason?.code === "input_length_invalid" ? "prompt" : undefined);
        const effectivePrompt = reportedKind === "prompt" ? minPositive(basePrompt, reportedMaximum) : (basePrompt ?? undefined);
        const effectiveContext = reportedKind === "prompt" ? (baseContext ?? undefined) : minPositive(baseContext, reportedMaximum);
        if (inputFailure(reason) && reason.maximum) remember(owner, { source, model: modelLabel, protocol, native: "input_limited", input_limit: reason.maximum, at: now() });
        const plan = planContextCompaction(body, { protocol, promptLimit: effectivePrompt, contextWindow: effectiveContext, outputAllowance });
        const sealKey = protocol === "responses" ? typeof key === "function" ? key() : key : null;
        if (protocol === "responses" && (typeof sealKey !== "string" || sealKey.length < 32)) throw fail("ccdx_compaction_key_unavailable", "A saved local client identity is required for resumable compression.");
        stats.active++;stats.gateway++;recovering = true;
        let timer = null;
        try {
          const controller = new AbortController();
          timer = setTimeout(() => controller.abort(fail("ccdx_compaction_timeout", "Compression exceeded its bounded recovery time; the original conversation was kept.")), RECOVERY_MS);
          timer.unref?.();
          const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
          const parent = currentRequestContext();
          const summary = async text => {
            signal.throwIfAborted();calls++;stats.summary_calls++;
            const requestId = randomUUID(), context = { ...parent, requestId, purpose: "compaction", provider: source };
            return runWithRequestContext(context, async () => {
              let counts;
              try {
                const result = await summarize(text, { ...deferredOptions, signal, requestId, onActivity, onUsage: value => { counts = value; } });
                counts = result?.usage || counts || {};signal.throwIfAborted();
                const hasNativeCompaction = protocol === "responses" && plan.chunks.length === 1
                  && result?.compactionItem?.type === "compaction"
                  && typeof result.compactionItem.encrypted_content === "string"
                  && result.compactionItem.encrypted_content.length > 0;
                if (!hasNativeCompaction && (!result?.text?.trim() || Buffer.byteLength(result.text) > 512 * 1024)) throw fail("ccdx_compaction_result_invalid", "The source returned no usable compression summary.");
                failedUsage ||= !Number.isSafeInteger(counts.input_tokens) || !Number.isSafeInteger(counts.output_tokens);
                for (const field of ["input_tokens", "output_tokens"]) if (Number.isSafeInteger(counts[field]) && counts[field] >= 0) usage[field] = (usage[field] || 0) + counts[field];
                const cachedTokens = counts.input_tokens_details?.cached_tokens;missingCached ||= !Number.isSafeInteger(cachedTokens);
                if (Number.isSafeInteger(cachedTokens) && cachedTokens >= 0) usage.cached_input_tokens = (usage.cached_input_tokens || 0) + cachedTokens;
                return hasNativeCompaction ? { compactionItem: result.compactionItem } : result.text;
              } finally {
                if (counts) {
                  const cachedTokens = counts.input_tokens_details?.cached_tokens;
                  const record = { ts: new Date(now()).toISOString(), surface: "context_compaction", mode: "internal", provider: source, model,
                    client, request_id: requestId, ...(parent?.requestId ? { parent_request_id: parent.requestId } : {}), purpose: "compaction", usage: {
                      ...(counts.input_tokens === undefined ? {} : { input_tokens: counts.input_tokens }), ...(counts.output_tokens === undefined ? {} : { output_tokens: counts.output_tokens }),
                      ...(cachedTokens === undefined ? {} : { cached_input_tokens: cachedTokens }),
                      ...(counts.output_tokens_details?.reasoning_tokens === undefined ? {} : { reasoning_output_tokens: counts.output_tokens_details.reasoning_tokens }),
                    } };
                  try { void Promise.resolve(recordUsageFn(record)).catch(() => {}); } catch {}
                }
              }
            });
          };
          cancel(nativeResponse);await whenSourceReleased(nativeResponse, { signal, timeoutMs: 30000 });
          const summaries = [];
          for (const [index, chunk] of plan.chunks.entries()) summaries.push(await summary(`Historical records, segment ${index + 1} of ${plan.chunks.length}:\n${chunk}`));
          let text = summaries[0];
          if (summaries.length > 1) text = await summary("Combine these continuation summaries. Preserve all distinct facts, constraints, failures and unresolved work:\n" + summaries.map((value, index) => `[Segment ${index + 1}]\n${value}`).join("\n\n"));
          signal.throwIfAborted();let result;
          if (protocol === "responses") {
            const replacementItem = typeof text === "object" && text?.compactionItem
              ? text.compactionItem
              : { type: "compaction", id: "cmp_ccdx_" + randomUUID(), encrypted_content: sealContextCompaction(restoreText(text), { key: sealKey, scope }) };
            const rewritten = plan.rewriteItem(replacementItem);
            const returnedUsage = failedUsage ? undefined : { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens,
              ...(missingCached ? {} : { input_tokens_details: { cached_tokens: usage.cached_input_tokens } }) };
            const output = compactionItems(rewritten, protocol).map(item => item && (item.type === "message" || item.type === undefined && item.role)
              ? { ...item, type: "message", content: typeof item.content === "string" ? [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.content }] : item.content } : item);
            const response = { id: "resp_ccdx_" + randomUUID(), object: body.stream === true ? "response" : "response.compaction", status: "completed", created_at: Math.floor(now() / 1000), model,
              output, ...(returnedUsage ? { usage: returnedUsage } : {}) };
            if (body.stream === true) {
              const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }];
              for (const [output_index, item] of output.entries()) events.push({ type: "response.output_item.added", output_index, item }, { type: "response.output_item.done", output_index, item });
              events.push({ type: "response.completed", response });
              const encoded = events.map((event, sequence_number) => "event: " + event.type + "\ndata: " + JSON.stringify({ ...event, sequence_number }) + "\n\n");
              if (encoded.some(frame => Buffer.byteLength(frame) > 8 * 1024 * 1024)) throw fail("ccdx_compaction_output_limit", "The preserved compression window exceeds the stream budget; the original conversation was kept.");
              result = new Response(encoded.join(""), { headers: { "content-type": "text/event-stream" } });
            } else result = Response.json(response);
            Object.defineProperty(result, COMPACTION_USAGE_RECORDED, { value: true });
          } else {
            signal.throwIfAborted();result = await native(plan.rewrite(text), { ...deferredOptions, signal });
            if (!result.ok) {
              if ([400, 413, 422].includes(result.status) && inputFailure(await readSafeUpstreamReason(cloneSourceResponse(result), { signal }))) {
                cancel(result);throw fail("ccdx_compaction_still_rejected", "The source still rejected the compressed request. The original conversation was kept.");
              }
              stats.failed++;forwardError();
            }
          }
          last = { source, model: modelLabel, protocol, client, result: result.ok ? protocol === "responses" ? "completed" : "response_started" : "source_rejected", summary_calls: calls,
            compressed_items: plan.selected_items, preserved_items: plan.preserved_items, historical_bytes: plan.bytes, elapsed_ms: now() - started, usage_state: failedUsage || missingCached ? "partial" : "reported" };
          return result;
        } finally { clearTimeout(timer);stats.active--; }
      } catch (error) {
        stats.failed++;cancel(nativeResponse);forwardError();last = { source, model: modelLabel, protocol, client, result: options.signal?.aborted ? "cancelled" : "failed", summary_calls: calls, elapsed_ms: now() - started,
          error: /^ccdx_compaction_[a-z_]+$/.test(error.code || "") ? error.code : "ccdx_compaction_failed" };
        if (options.signal?.aborted) throw options.signal.reason;
        if (!recovering) throw error;
        throw typeof error.code === "string" && error.code.startsWith("ccdx_compaction_") ? error : fail("ccdx_compaction_failed", "Compression could not complete; the original conversation was kept.");
      }
    },
  };
}
