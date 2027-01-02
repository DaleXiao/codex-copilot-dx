import { markToolActivity } from "./stream-performance.mjs";
import { defaultReasoningIncludedCache, explicitReasoningIncludedHeader, responseReasoningContext } from "./reasoning-included.mjs";
import { sourceResponseReader, observeSourceRead, failSourceRead, cancelSourceReader, releaseSourceReader } from "./source-response.mjs";
import { responses as copilotResponses } from "./copilot.mjs";
import {
  abortErrorStatusCode,
  isAbortLikeError,
  logRequestFailure,
  MAX_UPSTREAM_ERROR_BODY_BYTES,
  MAX_UPSTREAM_RESPONSES_SUCCESS_BODY_BYTES,
  readBoundedResponseText,
  sendJsonError,
  writeOrDrain,
} from "./http-transport.mjs";
import {
  normalizeResponsesContextOverflowError,
  sendResponsesUpstreamError,
} from "./responses-errors.mjs";
import { httpError } from "./http-errors.mjs";
import {
  hasCopilotResponseRetryPolicy,
  openCopilotResponse,
  selectCopilotResponseRetryWithHistory,
} from "./copilot-responses-compat.mjs";
import {
  dropMaterializedResponseHistory,
  hasEncryptedResponseState,
  rememberResponseHistory,
  restoreMaterializedResponseHistoryForRetry,
} from "./responses-request.mjs";
import {
  formatResponseFailureLog,
  responseFailureDetails,
  responseFailureText,
} from "./response-failures.mjs";
import {
  compactionInputWithoutTrigger,
  parseResponsesCompactionResult,
} from "./responses-compaction.mjs";
import { createResponseSseTransformer } from "./responses-sse.mjs";
import { endStreamWithError } from "./stream-errors.mjs";
import { createSseKeepalive } from "./sse-keepalive.mjs";
import {
  incompleteUpstreamStream,
  requireUpstreamEventStream,
  ToolArgumentDeltaGuard,
} from "./stream-contract.mjs";
import {
  markResponseErrorOrigin,
  markResponseTerminal,
  markStreamFailure,
  markUpstreamActivity,
} from "./stream-performance.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";
import { recordResponsesUsage } from "./usage-store.mjs";
import { COMPACTION_USAGE_RECORDED } from "./context-compaction-seal.mjs";
import { ccuiResponseOutcome } from "./ccui/protocol.mjs";
import { status } from "./status.mjs";

const SSE_WRITE_BATCH_BYTES = 64 * 1024;
const STREAM_RETRY_PRELUDE_MAX_BYTES = 256 * 1024;
function invalidResponsesResponse(message) {
  const error = httpError(message, 502);
  error.code = "ccdx_invalid_responses_response";
  error.jsonBody = {
    error: {
      message,
      type: "upstream_error",
      code: error.code,
    },
  };
  return error;
}

function parseSuccessfulResponsesResult(text) {
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    throw invalidResponsesResponse("Copilot Responses returned invalid JSON");
  }
  if (!response
    || typeof response !== "object"
    || Array.isArray(response)
    || typeof response.id !== "string"
    || response.id.length === 0
    || !Array.isArray(response.output)) {
    throw invalidResponsesResponse("Copilot Responses returned an invalid response envelope");
  }
  return response;
}

function storeCompletedResponse(reqContext, completed, requestModel = reqContext.body?.model) {
  if (!completed) return;
  rememberResponseHistory(reqContext, reqContext.privacyRestore?.(completed.response) || completed.response);
  if (!reqContext.compactionUsageRecorded) recordResponsesUsage({
    surface: reqContext.surface,
    mode: "stream",
    model: requestModel,
    response: completed.response,
    event: completed.event,
  });
}

function releaseStreamingRequestPayload(reqContext) {
  if (!reqContext || typeof reqContext !== "object") return;
  dropMaterializedResponseHistory(reqContext);
  reqContext.body = null;
  reqContext.historyRouteMetadata = null;
  if (Array.isArray(reqContext.historyInputItems)) {
    reqContext.inputItems = null;
  }
}

function streamHeaders(resp, reasoningIncluded = false) {
  return {
    ...safeUpstreamResponseHeaders(resp.headers, {
      defaultContentType: "text/event-stream",
      allowReasoningIncluded: resp.ok,
      reasoningIncluded,
    }),
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  };
}

async function selectStreamFailureRetry(reqContext, failure, usedRetryPolicies, options) {
  if (!failure) return null;
  const errorText = responseFailureText(failure.event, failure.eventType);
  if (!(options.compatibility?.hasRetry || hasCopilotResponseRetryPolicy)(400, errorText, usedRetryPolicies)) return null;
  const preparation = await options.acquireRetryPreparation?.(reqContext);
  let keepReservation = false;
  try {
    const restored = restoreMaterializedResponseHistoryForRetry(reqContext, {
      assertActive: options.assertPrepareActive,
      historySnapshot: preparation?.historySnapshot,
      resolveCompaction: options.resolveCompaction,
    });
    await options.importCompactionMappings?.();
    const retry = await (options.compatibility?.selectRetry || selectCopilotResponseRetryWithHistory)(restored, 400, errorText, usedRetryPolicies, {
      ...options, reserveHistory: preparation?.reserveHistory || options.reserveHistory,
    });
    options.assertPrepareActive?.();
    keepReservation = Boolean(retry);
    return {
      retry: retry ? { ...retry, releasePreparation: () => { retry.releasePreparation?.();preparation?.release(); } } : null,
      retrySkipped: null,
    };
  } catch (error) {
    options.assertPrepareActive?.();
    if (error.code === "ccdx_history_rebuild_required") throw error;
    return { retry: null, retrySkipped: "history_unavailable" };
  } finally {
    if (!keepReservation) preparation?.release();
  }
}

function recordResponseFailure(options, reqContext, resp, failure, {
  model = reqContext.body?.model,
  retry,
  retrySkipped,
  recovery,
} = {}) {
  if (!failure) return;
  const details = responseFailureDetails(failure.event, failure.eventType, {
    model,
    headers: resp.headers,
    retried: Boolean(retry),
    retryPolicy: retry?.policyId,
    retrySkipped,
  });
  if (retry?.recovery) details.recovery = retry.recovery;
  else if (recovery) details.recovery = recovery;
  options.responseFailures?.record?.(details);
  console.warn(status("warn", formatResponseFailureLog(details)));
}

async function proxyStreamingResponses(opened, res, upstream, options, initialCcui = null) {
  let activeCcui = initialCcui;
  let retrying = false;
  try { while (true) {
    let {
      resp,
      errorText,
      reqContext,
      streamRetryEligible = false,
      usedRetryPolicies = new Set(),
    } = opened;
    opened = null;
    if (errorText !== undefined) {
      markResponseErrorOrigin("upstream_http");
      sendResponsesUpstreamError(res, resp, errorText, {
        stream: true,
        model: reqContext.body?.model,
      });
      return { successful: false, compacted: false, upstreamStatus: resp.status };
    }
    await requireUpstreamEventStream(resp);
    options.onStreamStart?.();
    const now = typeof options.now === "function" ? options.now : Date.now;
    const idleTimeoutMs = Number.isFinite(options.streamIdleTimeoutMs) && options.streamIdleTimeoutMs > 0
      ? options.streamIdleTimeoutMs
      : 0;
    let holdPrelude = streamRetryEligible;
    const preludeDeadline = holdPrelude && idleTimeoutMs > 0 ? now() + idleTimeoutMs : Number.POSITIVE_INFINITY;
    options.abort?.setTimeout(idleTimeoutMs, "stream_idle_timeout");
    const requestModel = reqContext.body?.model;
    const reasoningCache = options.reasoningIncludedCache || defaultReasoningIncludedCache;
    const reasoningScope = options.reasoningIncluded || null;
    const inheritedReasoning = Boolean(reasoningScope) && reasoningCache.shouldInfer({
      scope: reasoningScope.scope,
      sessionToken: reasoningScope.sessionToken,
      parentId: reqContext.historyParentId,
      bodyContext: "",
    });
    let headersSent = false;
    const writeHeaders = () => {
      if (headersSent || res.headersSent || res.destroyed || res.writableEnded) return;
      headersSent = true;
      const inferredReasoning = Boolean(reasoningScope) && !streamState.failure && (
        streamState.reasoningContext
          ? streamState.reasoningContext === "all_turns"
          : inheritedReasoning
      );
      res.writeHead(resp.status, streamHeaders(resp, inferredReasoning));
    };
    const reader = sourceResponseReader(resp);
    let readerClosed = false;
    const closeReader = async () => {
      if (readerClosed) return;
      readerClosed = true;
      await cancelSourceReader(reader).catch(() => {});
      releaseSourceReader(reader);
    };
    if (retrying) {
      activeCcui?.finish("retry");
      activeCcui = null;
      retrying = false;
    }
    activeCcui ||= options.ccuiProjection?.() || null;
    const streamState = {
      sourceResponse: resp,
      completed: null,
      incomplete: null,
      failure: null,
      sawTerminal: false,
      sawOutput: false,
      response: {},
      model: requestModel,
      lastSequence: -1,
      forwardedSequence: -1,
      toolArgumentGuard: new ToolArgumentDeltaGuard(),
      messageIds: new Map(),
      previousResponseId: reqContext.historyParentId ?? null,
      protectCompactionResult: reqContext.protectCompactionResult,
      ccui: activeCcui,
    };
    const transformer = createResponseSseTransformer(streamState);
    let ccuiObserved = false;
    const observeCompletedResponse = () => {
      if (ccuiObserved || !streamState.completed?.response) return;
      ccuiObserved = true;
      const completed = streamState.completed.response;
      options.ccuiObserveResponse?.(reqContext.privacyRestore?.(completed) || completed);
    };
    let retryDisabledReason = holdPrelude ? null : "request_not_eligible";
    if (!holdPrelude) releaseStreamingRequestPayload(reqContext);
    const prelude = [];
    let preludeBytes = 0;
    let preludeHasTerminal = false;
    let writtenSequence = -1, terminalWritten = false;
    const keepalive = createSseKeepalive({ res, signal: options.signal,
      intervalMs: options.keepaliveIntervalMs,
      canWrite: () => !holdPrelude && !streamState.sawTerminal });
    const writeFrames = async (frame, { terminal = streamState.sawTerminal } = {}) => {
      if (streamState.completed) observeCompletedResponse();
      const written = await writeOrDrain(res, frame, { signal: options.signal });
      if (written) {
        writtenSequence = streamState.forwardedSequence ?? streamState.lastSequence;
        terminalWritten ||= terminal;
      }
      return written;
    };
    const flushPrelude = async () => {
      if (!preludeBytes) return true;
      writeHeaders();
      const body = prelude.length === 1 ? prelude[0] : Buffer.concat(prelude, preludeBytes);
      const hasTerminal = preludeHasTerminal;
      prelude.length = 0;
      preludeBytes = 0;
      preludeHasTerminal = false;
      keepalive.activity();
      return writeFrames(body, { terminal: hasTerminal });
    };
    const abortIdleTimeout = () => {
      options.abort?.abort?.("stream_idle_timeout");
      (options.signal || options.abort?.signal)?.throwIfAborted?.();
      throw new DOMException("This operation was aborted", "AbortError");
    };
    const ensurePreludeWithinDeadline = () => {
      if (holdPrelude && idleTimeoutMs > 0 && now() >= preludeDeadline) abortIdleTimeout();
    };
    const updatePreludeTimeout = () => {
      if (!(idleTimeoutMs > 0)) return;
      const remaining = preludeDeadline - now();
      if (remaining <= 0) abortIdleTimeout();
      options.abort?.setTimeout(Math.max(1, remaining), "stream_idle_timeout");
    };
    const releasePrelude = () => {
      if (!holdPrelude) return;
      retryDisabledReason = streamState.sawOutput ? "output_started" : "prelude_limit";
      holdPrelude = false;
      if (idleTimeoutMs > 0) options.abort?.setTimeout(idleTimeoutMs, "stream_idle_timeout");
      releaseStreamingRequestPayload(reqContext);
    };
    const forwardFrame = async (frame, { terminal = streamState.sawTerminal } = {}) => {
      if (!frame) {
        if (holdPrelude && streamState.sawOutput) {
          releasePrelude();
          return flushPrelude();
        }
        return true;
      }
      if (!holdPrelude) {
        writeHeaders();
        keepalive.activity();
        return writeFrames(frame, { terminal });
      }
      prelude.push(frame);
      preludeBytes += frame.byteLength;
      if (terminal) preludeHasTerminal = true;
      if (!streamState.sawOutput && preludeBytes <= STREAM_RETRY_PRELUDE_MAX_BYTES) return true;
      releasePrelude();
      return flushPrelude();
    };

    try {
      while (true) {
        let next;
        try { next = await reader.read(); } catch (error) { failSourceRead(reader);throw error; }
        observeSourceRead(reader, next);
        const { done, value } = next;
        if (done) {
          (options.signal || options.abort?.signal)?.throwIfAborted?.();
          ensurePreludeWithinDeadline();
          const finalFrame = transformer.finish();
          ensurePreludeWithinDeadline();
          if (!await forwardFrame(finalFrame)) return { successful: false, compacted: false };
          if (!streamState.sawTerminal) throw incompleteUpstreamStream("a terminal Responses event");
          break;
        }
        (options.signal || options.abort?.signal)?.throwIfAborted?.();
        ensurePreludeWithinDeadline();
        markUpstreamActivity();
        if (!holdPrelude && idleTimeoutMs > 0) {
          options.abort?.setTimeout(idleTimeoutMs, "stream_idle_timeout");
        }
        for (let offset = 0; offset < value.byteLength; offset += SSE_WRITE_BATCH_BYTES) {
          ensurePreludeWithinDeadline();
          let frame;
          try {
            frame = transformer.push(value.subarray(offset, offset + SSE_WRITE_BATCH_BYTES));
          } catch (error) {
            if (error?.partialFrame) {
              ensurePreludeWithinDeadline();
              if (!await forwardFrame(error.partialFrame, { terminal: false })) return { successful: false, compacted: false };
            }
            throw error;
          }
          ensurePreludeWithinDeadline();
          if (!await forwardFrame(frame)) return { successful: false, compacted: false };
          if (streamState.sawTerminal) break;
        }
        if (streamState.sawTerminal) break;
        if (holdPrelude) updatePreludeTimeout();
      }

      let retry = null;
      if (streamState.failure && holdPrelude && !streamState.sawOutput) {
        let selected;
        try {
          selected = await selectStreamFailureRetry(reqContext, streamState.failure, usedRetryPolicies, options);
        } catch (error) {
          recordResponseFailure(options, reqContext, resp, streamState.failure, {
            model: requestModel,
            retrySkipped: error.code === "ccdx_history_rebuild_required" ? error.code : "retry_preparation_failed",
            recovery: error.jsonBody?.error?.recovery,
          });
          throw error;
        }
        retry = selected?.retry || null;
        if (!retry) retryDisabledReason = selected?.retrySkipped || "not_applicable";
      }
      if (streamState.failure) {
        recordResponseFailure(options, reqContext, resp, streamState.failure, {
          model: requestModel,
          retry,
          retrySkipped: retry ? null : retryDisabledReason,
        });
      }
      if (retry) {
        prelude.length = 0;
        preludeBytes = 0;
        preludeHasTerminal = false;
        holdPrelude = false;
        console.warn(status("warn", retry.warning));
        try {
          await closeReader();
          opened = await (options.compatibility?.openResponse || openCopilotResponse)(retry.reqContext, upstream, {
            ...options,
            usedRetryPolicies: retry.usedPolicies,
          });
          opened.streamRetryEligible = hasEncryptedResponseState(opened.reqContext.body?.input);
          dropMaterializedResponseHistory(opened.reqContext);
        } finally {
          retry.releasePreparation?.();
        }
        retrying = true;
        continue;
      }
      if (holdPrelude) {
        holdPrelude = false;
        if (idleTimeoutMs > 0) options.abort?.setTimeout(idleTimeoutMs, "stream_idle_timeout");
        releaseStreamingRequestPayload(reqContext);
        if (!await flushPrelude()) return { successful: false, compacted: false };
      }
      if (streamState.completed) {
        markResponseTerminal("completed", {
          model: streamState.completed.response.model || requestModel,
          origin: "upstream_response",
        });
      } else if (streamState.incomplete) {
        markResponseTerminal("incomplete", {
          model: streamState.incomplete.response.model || requestModel,
          origin: "upstream_response",
          reason: streamState.incomplete.response.incomplete_details?.reason,
        });
      } else if (streamState.failure) {
        markStreamFailure();
        markResponseTerminal("failed", { model: requestModel, origin: "upstream_event" });
      }
      if (reasoningScope && !streamState.failure) {
        reasoningCache.recordTurn({
          scope: reasoningScope.scope,
          sessionToken: reasoningScope.sessionToken,
          responseId: streamState.completed?.response?.id || streamState.incomplete?.response?.id || streamState.response?.id || null,
          bodyContext: streamState.reasoningContext || "",
          upstreamHeader: explicitReasoningIncludedHeader(resp.headers),
          inherited: inheritedReasoning,
        });
      }
      observeCompletedResponse();
      storeCompletedResponse(reqContext, streamState.completed, requestModel);
      if (!res.writableEnded) res.end();
      return { successful: Boolean(streamState.completed), compacted: false };
    } catch (error) {
      const isStreamProtocolError = error?.jsonBody?.error?.type === "upstream_protocol_error";
      const preHeaderJsonError = !headersSent && !res.headersSent && !isStreamProtocolError
        && (Boolean(error?.jsonBody) || ["privacy", "source_admission"].includes(error?.origin) || Number.isFinite(error?.retryAfterMs));
      const origin = ["privacy", "source_admission", "upstream_http", "upstream_event"].includes(error?.origin)
        ? error.origin
        : preHeaderJsonError && error?.statusCode >= 400 && error.statusCode < 500
          ? "client_validation"
          : "transport";
      markResponseErrorOrigin(origin);
      markStreamFailure();
      logRequestFailure("Responses", error, options.abort);
      if (preHeaderJsonError) {
        const statusCode = isAbortLikeError(error) ? abortErrorStatusCode(options.abort?.reason) : (error?.statusCode || 502);
        sendJsonError(res, error, statusCode);
      } else {
        writeHeaders();
        if (terminalWritten) {
          if (!res.destroyed && !res.writableEnded) res.end();
        } else {
          if (holdPrelude && !options.signal?.aborted && !isAbortLikeError(error)) {
            holdPrelude = false;
            releaseStreamingRequestPayload(reqContext);
            await flushPrelude().catch(() => {});
          }
          if (terminalWritten) {
            if (!res.destroyed && !res.writableEnded) res.end();
          } else {
            await endStreamWithError(res, error, options.abort, {
              response: streamState.response, model: streamState.model, sequenceNumber: writtenSequence + 1,
            });
          }
        }
      }
      return { successful: false, compacted: false };
    } finally {
      prelude.length = 0;
      preludeBytes = 0;
      preludeHasTerminal = false;
      if (!retrying && activeCcui) {
        const deliveredCompleted = terminalWritten && !streamState.failure ? streamState.completed?.response : null;
        const outcome = ccuiResponseOutcome(deliveredCompleted);
        activeCcui.finish(outcome.status, outcome.continuation);
        activeCcui = null;
      }
      keepalive.stop();
      await closeReader();
    }
  } } finally {
    if (activeCcui) {
      activeCcui.finish("interrupted");
      activeCcui = null;
    }
  }
}

export async function proxyCopilotResponses(reqContext, req, res, upstream = copilotResponses, options = {}) {
  let activeCcui = options.ccuiProjection?.() || null;
  let opened;
  try {
    try {
      opened = await (options.compatibility?.openResponse || openCopilotResponse)(reqContext, upstream, options);
      opened.streamRetryEligible = opened.reqContext.body.stream === true
        && hasEncryptedResponseState(opened.reqContext.body?.input);
    } finally {
      options.releaseRequest?.(opened?.reqContext);
    }
  } catch (error) {
    activeCcui?.finish("interrupted");
    activeCcui = null;
    throw error;
  }
  reqContext = opened.reqContext;
  if (reqContext.body.stream) {
    const ccui = activeCcui;
    activeCcui = null;
    const streaming = proxyStreamingResponses(opened, res, upstream, options, ccui);
    opened = undefined;
    reqContext = undefined;
    return streaming;
  }

  try { while (true) {
    const { resp, errorText, usedRetryPolicies = new Set() } = opened;
    reqContext = opened.reqContext;
    if (errorText !== undefined) {
      markResponseErrorOrigin("upstream_http");
      sendResponsesUpstreamError(res, resp, errorText);
      return { successful: false, compacted: false, upstreamStatus: resp.status };
    }
    const data = resp.ok
      ? await readBoundedResponseText(resp, {
        maxBytes: MAX_UPSTREAM_RESPONSES_SUCCESS_BODY_BYTES,
        label: "Copilot Responses success body",
        signal: options.signal,
      })
      : await readBoundedResponseText(resp, {
        maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES,
        label: "Copilot Responses error body",
        signal: options.signal,
      });
    if (resp.ok && reqContext.surface === "responses_compact") {
      let response = parseResponsesCompactionResult(
        compactionInputWithoutTrigger(reqContext.body.input),
        data,
      );
      response = reqContext.protectCompactionResult?.(response) || response;
      markToolActivity(response);
      rememberResponseHistory(reqContext, reqContext.privacyRestore?.(response) || response);
      if (!resp[COMPACTION_USAGE_RECORDED]) recordResponsesUsage({
        surface: reqContext.surface,
        mode: "json",
        model: reqContext.body?.model,
        response,
        event: response,
      });
      markResponseTerminal("completed", { model: response.model || reqContext.body?.model, origin: "upstream_response" });
      res.writeHead(resp.status, safeUpstreamResponseHeaders(resp.headers, {
        contentType: "application/json",
        allowReasoningIncluded: true,
      }));
      res.end(JSON.stringify(response));
      return { successful: true, compacted: true };
    }
    if (resp.ok) {
      const original = parseSuccessfulResponsesResult(data);
      let response = original;
      if (response.status === "failed") {
        const failure = { event: { type: "response.failed", response }, eventType: "response.failed" };
        let selected;
        try {
          selected = await selectStreamFailureRetry(reqContext, failure, usedRetryPolicies, options);
        } catch (error) {
          recordResponseFailure(options, reqContext, resp, failure, {
            retrySkipped: error.code === "ccdx_history_rebuild_required" ? error.code : "retry_preparation_failed",
            recovery: error.jsonBody?.error?.recovery,
          });
          throw error;
        }
        const retry = selected?.retry || null;
        recordResponseFailure(options, reqContext, resp, failure, {
          retry,
          retrySkipped: retry ? null : selected?.retrySkipped || "not_applicable",
        });
        if (retry) {
          console.warn(status("warn", retry.warning));
          try {
            opened = await (options.compatibility?.openResponse || openCopilotResponse)(retry.reqContext, upstream, {
              ...options,
              usedRetryPolicies: retry.usedPolicies,
            });
            dropMaterializedResponseHistory(opened.reqContext);
          } finally {
            retry.releasePreparation?.();
          }
          continue;
        }
        const normalizedError = normalizeResponsesContextOverflowError(response.error);
        if (normalizedError !== response.error) {
          response = { ...response, error: normalizedError };
        }
      }
      if (reqContext.protectCompactionResult) response = reqContext.protectCompactionResult(response);
      const clientPreviousId = reqContext.historyParentId ?? null;
      if (clientPreviousId !== null && response.previous_response_id !== clientPreviousId) {
        response = { ...response, previous_response_id: clientPreviousId };
      } else if (clientPreviousId === null && typeof response.previous_response_id === "string" && response.previous_response_id) {
        response = { ...response, previous_response_id: null };
      }
      activeCcui ||= options.ccuiProjection?.() || null;
      if (activeCcui) {
        const applyCcuiUpdates = response.status === "completed" || response.status === "incomplete";
        response = activeCcui.response(response, applyCcuiUpdates);
        const outcome = applyCcuiUpdates
          ? ccuiResponseOutcome(response)
          : { status: "interrupted", continuation: null };
        activeCcui.finish(outcome.status, outcome.continuation);
        activeCcui = null;
      }
      markToolActivity(response);
      const restoredResponse = reqContext.privacyRestore?.(response) || response;
      if (restoredResponse?.status === "completed") options.ccuiObserveResponse?.(restoredResponse);
      rememberResponseHistory(reqContext, restoredResponse);
      if (!reqContext.compactionUsageRecorded) recordResponsesUsage({
        surface: reqContext.surface,
        mode: "json",
        model: reqContext.body?.model,
        response,
        event: response,
      });
      if (["completed", "incomplete", "failed"].includes(response.status)) {
        markResponseTerminal(response.status, {
          model: response.model || reqContext.body?.model,
          origin: "upstream_response",
          reason: response.incomplete_details?.reason,
        });
      }
      const reasoningCache = options.reasoningIncludedCache || defaultReasoningIncludedCache;
      const reasoningScope = options.reasoningIncluded || null;
      const inheritedReasoning = Boolean(reasoningScope) && response.status !== "failed" && reasoningCache.shouldInfer({
        scope: reasoningScope.scope,
        sessionToken: reasoningScope.sessionToken,
        parentId: reqContext.historyParentId,
        bodyContext: "",
      });
      const reasoningContext = response.status !== "failed" ? responseReasoningContext(original) : "";
      if (reasoningScope && response.status !== "failed") {
        reasoningCache.recordTurn({
          scope: reasoningScope.scope,
          sessionToken: reasoningScope.sessionToken,
          responseId: original.id || null,
          bodyContext: reasoningContext,
          upstreamHeader: explicitReasoningIncludedHeader(resp.headers),
          inherited: inheritedReasoning,
        });
      }
      const reasoningIncluded = Boolean(reasoningScope) && response.status !== "failed" && (
        reasoningContext ? reasoningContext === "all_turns" : inheritedReasoning
      );
      res.writeHead(resp.status, safeUpstreamResponseHeaders(resp.headers, {
        contentType: "application/json",
        allowReasoningIncluded: response.status !== "failed",
        reasoningIncluded,
      }));
      res.end(response === original ? data : JSON.stringify(response));
      return { successful: response.status !== "failed" && response.status !== "incomplete", compacted: false };
    }
    markResponseErrorOrigin("upstream_http");
    sendResponsesUpstreamError(res, resp, data, { contentType: "application/json" });
    return { successful: false, compacted: false, upstreamStatus: resp.status };
  } } finally {
    if (activeCcui) {
      activeCcui.finish("interrupted");
      activeCcui = null;
    }
  }
}
