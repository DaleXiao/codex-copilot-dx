import test from "node:test";
import assert from "node:assert/strict";
import { sendUpstreamError } from "../src/http-transport.mjs";
import { safeUpstreamResponseHeaders, upstreamRejectionHeaders } from "../src/upstream-headers.mjs";
import { createMockResponse, invokeAdapter } from "../test-support/adapter.mjs";

function upstreamResponse(body, requestId) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "retry-after": "3",
      "x-request-id": requestId,
      "set-cookie": "session=secret",
      "authorization": "Bearer secret",
      "content-length": "999",
    },
  });
}

test("safeUpstreamResponseHeaders keeps quota metadata and renames upstream request ids", () => {
  const headers = new Headers({
    "content-type": "application/json",
    "retry-after": "7",
    "x-ratelimit-remaining": "3",
    "x-request-id": "upstream-123",
    "set-cookie": "session=secret",
    "authorization": "Bearer secret",
    "content-length": "99",
  });

  assert.deepEqual(safeUpstreamResponseHeaders(headers), {
    "Content-Type": "application/json",
    "Retry-After": "7",
    "X-Ratelimit-Remaining": "3",
    "X-Upstream-Request-Id": "upstream-123",
  });
});

test("safeUpstreamResponseHeaders uses a default content type without inventing metadata", () => {
  assert.deepEqual(safeUpstreamResponseHeaders(new Headers(), {
    defaultContentType: "text/event-stream",
  }), {
    "Content-Type": "text/event-stream",
  });
});

test("only native Responses can preserve an explicit true reasoning declaration; false is never forwarded", () => {
  for (const value of ["true", "TRUE", " true "]) {
    const headers = new Headers({ "x-reasoning-included": value, "set-cookie": "secret" });
    assert.deepEqual(safeUpstreamResponseHeaders(headers), {});
    assert.deepEqual(safeUpstreamResponseHeaders(headers, { allowReasoningIncluded: true }), { "X-Reasoning-Included": "true" });
  }
  for (const value of ["false", "0", "1", "yes", "", "true, false"]) {
    assert.deepEqual(safeUpstreamResponseHeaders(new Headers({ "x-reasoning-included": value }), { allowReasoningIncluded: true }), {});
  }
  assert.deepEqual(safeUpstreamResponseHeaders(new Headers(), { allowReasoningIncluded: true }), {});
});

test("sendUpstreamError preserves safe retry metadata without forwarding secrets", () => {
  const res = createMockResponse();
  const response = new Response("rate limited", {
    status: 429,
    headers: {
      "content-type": "text/plain",
      "retry-after": "4",
      "x-request-id": "upstream-rate-limit",
      "set-cookie": "secret=1",
    },
  });

  sendUpstreamError(res, response, "rate limited");
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers["Retry-After"], "4");
  assert.equal(res.headers["X-Upstream-Request-Id"], "upstream-rate-limit");
  assert.equal(Object.hasOwn(res.headers, "Set-Cookie"), false);
  assert.equal(Object.hasOwn(res.headers, "x-should-retry"), false);
  assert.equal(res.text(), "rate limited");

  const fencedRes = createMockResponse();
  const upstream503 = new Response("unavailable", {
    status: 503,
    headers: {
      "content-type": "text/plain",
      "retry-after": "5",
      "x-request-id": "upstream-503",
      "set-cookie": "session=secret",
    },
  });
  sendUpstreamError(fencedRes, upstream503, "unavailable", { noRetry: true });
  assert.equal(fencedRes.statusCode, 503);
  assert.equal(fencedRes.headers["x-should-retry"], "false");
  assert.equal(Object.hasOwn(fencedRes.headers, "Retry-After"), false);
  assert.equal(fencedRes.headers["X-Upstream-Request-Id"], "upstream-503");
  assert.equal(Object.hasOwn(fencedRes.headers, "Set-Cookie"), false);
  assert.equal(fencedRes.text(), "unavailable");
});

test("successful native and converted Responses replies propagate only safe metadata", async () => {
  const cases = [
    {
      requestId: "native-upstream",
      options: { responsesFn: async () => upstreamResponse({ id: "resp_native", status: "completed", output: [] }, "native-upstream") },
      request: { body: { model: "gpt-5.6-sol", stream: false, input: "hello" } },
    },
    {
      requestId: "chat-upstream",
      options: { chatCompletionsFn: async () => upstreamResponse({ id: "chat_1", choices: [{ message: { role: "assistant", content: "ok" } }] }, "chat-upstream") },
      request: { body: { model: "gpt-4o", stream: false, input: "hello" } },
    },
  ];

  for (const { requestId, options, request } of cases) {
    const result = await invokeAdapter(options, request);
    assert.equal(result.status, 200);
    assert.equal(result.headers["Retry-After"], "3");
    assert.equal(result.headers["X-Upstream-Request-Id"], requestId);
    assert.notEqual(result.headers["X-Request-Id"], requestId);
    assert.equal(Object.hasOwn(result.headers, "Set-Cookie"), false);
    assert.equal(Object.hasOwn(result.headers, "Authorization"), false);
    assert.equal(Object.hasOwn(result.headers, "Content-Length"), false);
  }
});

test("native JSON/SSE preserve true without declaring it for errors or the Chat bridge", async (t) => {
  const original = process.env.CCDX_DISABLE_USAGE;
  process.env.CCDX_DISABLE_USAGE = "1";
  t.after(() => { if (original === undefined) delete process.env.CCDX_DISABLE_USAGE; else process.env.CCDX_DISABLE_USAGE = original; });
  const declared = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { "content-type": typeof body === "string" ? "text/event-stream" : "application/json", "x-reasoning-included": "true" },
  });
  const response = { id: "resp_reasoning", model: "gpt-5.6-sol", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 7, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 17 } };
  for (const stream of [false, true]) {
    const result = await invokeAdapter({ responsesFn: async () => declared(stream ? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n` : response) },
      { body: { model: "gpt-5.6-sol", stream, input: "test" } });
    assert.equal(result.headers["X-Reasoning-Included"], "true");
  }
  for (const [body, status] of [[{ error: { message: "denied" } }, 403], [{ ...response, status: "failed", error: { message: "failed" } }, 200]]) {
    const result = await invokeAdapter({ responsesFn: async () => declared(body, status) }, { body: { model: "gpt-5.6-sol", stream: false, input: "test" } });
    assert.equal(Object.hasOwn(result.headers, "X-Reasoning-Included"), false);
  }
  const converted = await invokeAdapter({ chatCompletionsFn: async () => declared({ id: "chat_1", choices: [{ message: { role: "assistant", content: "ok" } }] }) },
    { body: { model: "gpt-4o", stream: false, input: "test" } });
  assert.equal(Object.hasOwn(converted.headers, "X-Reasoning-Included"), false);
});

test("upstream headers propagate only validated x-should-retry: false", () => {
  for (const value of ["false", "FALSE", " false "]) {
    const headers = new Headers({ "x-should-retry": value, "set-cookie": "secret" });
    assert.deepEqual(safeUpstreamResponseHeaders(headers), { "X-Should-Retry": "false" });
    assert.equal(upstreamRejectionHeaders(400, headers).get("X-Should-Retry"), "false");
  }
  for (const value of ["true", "TRUE", "0", "no", "", "false, true"]) {
    const headers = new Headers({ "x-should-retry": value });
    assert.deepEqual(safeUpstreamResponseHeaders(headers), {});
    assert.equal(upstreamRejectionHeaders(500, headers).get("X-Should-Retry"), null);
  }
});
