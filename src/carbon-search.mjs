import { abortErrorStatusCode, createRequestAbort, httpError, MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES,
  MAX_UPSTREAM_ERROR_BODY_BYTES, readBoundedErrorBodyText, readBoundedResponseText, readJsonBody, sendJsonError, sendUpstreamError } from "./http-transport.mjs";
import { currentRequestContext } from "./request-context.mjs";
import { markResponseModel } from "./stream-performance.mjs";
import { safeUpstreamResponseHeaders } from "./upstream-headers.mjs";

export function createCarbonSearchHandler({ acquireRequest, privacy, resolveProvider, searchFn,
  requestBodyTimeoutMs, upstreamTimeoutMs } = {}) {
  return async (req, res) => {
    const abort = createRequestAbort(req, res);
    let release = () => {};
    try {
      release = await acquireRequest(req, { signal: abort.signal, streamingBody: true });
      abort.setTimeout(requestBodyTimeoutMs, "request_body_timeout");
      let upstream;
      {
        const body = await readJsonBody(req, { admission: release, signal: abort.signal });
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw Object.assign(httpError("Invalid search request", 400), { code: "ccdx_copilot_search_invalid" });
        }
        const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
        if (requestedModel) markResponseModel(requestedModel, { requestedModel });
        const provider = resolveProvider?.(body, req);
        const resolvedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : requestedModel;
        if (resolvedModel && resolvedModel !== requestedModel) markResponseModel(resolvedModel, { requestedModel });
        const context = currentRequestContext();
        if (context && provider?.id) {
          context.provider = provider.id;
          context.streamPerformance?.setProvider?.(provider.id);
        }
        if (body.model !== "gemini-4-carbon" || provider && provider.id !== "github") {
          throw Object.assign(httpError("This search route is only available to GitHub Carbon", 400), {
            code: "ccdx_copilot_search_unsupported_model",
          });
        }
        if (!searchFn) {
          throw Object.assign(httpError("Carbon search is unavailable", 503), {
            code: "ccdx_copilot_search_unavailable",
          });
        }
        const search = privacy?.wrap(searchFn, { res, protocol: "search", client: "codex" }) || searchFn;
        abort.setTimeout(upstreamTimeoutMs, "upstream_timeout");
        const { input, ...searchBody } = body;
        upstream = await search(searchBody, { signal: abort.signal, providerProfile: provider?.profileId?.() });
      }
      release();release = () => {};
      const text = upstream.ok
        ? await readBoundedResponseText(upstream, { maxBytes: MAX_UPSTREAM_CHAT_SUCCESS_BODY_BYTES, signal: abort.signal, label: "Carbon search" })
        : await readBoundedErrorBodyText(upstream, { maxBytes: MAX_UPSTREAM_ERROR_BODY_BYTES, signal: abort.signal, label: "Carbon search" });
      if (!upstream.ok) { sendUpstreamError(res, upstream, text);return; }
      res.writeHead(upstream.status, safeUpstreamResponseHeaders(upstream.headers, { contentType: "application/json" }));
      res.end(text);
    } catch (error) {
      if (error?.retryAfter && typeof res.setHeader === "function") res.setHeader("Retry-After", error.retryAfter);
      else if (error?.retryAfter && res.headers) res.headers["Retry-After"] = error.retryAfter;
      sendJsonError(res, error, abort.signal.aborted ? abortErrorStatusCode(abort.reason) : 502);
    } finally {
      release();abort.cleanup();
    }
  };
}
