import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdapterHandler } from "../src/adapter.mjs";
import { createGithubProvider } from "../src/providers/github.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { startClaudeGateway } from "../src/claude-gateway.mjs";
import { createContextCompactionService, compactionScope, protectNativeCompactionResult, resolveGatewayCompactionItem } from "../src/context-compaction.mjs";
import { maskPrivacyRequest, privacySessionMappings, restorePrivacyMappings } from "../src/privacy-transform.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { clearResponseHistoryForTests } from "../src/response-history.mjs";
import { userSettingsPath } from "../src/user-settings.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";

const key = "a".repeat(64), model = "gateway-model";
const event = value => new Response("data: " + JSON.stringify(value) + "\n\n", { headers: { "content-type": "text/event-stream" } });
const message = text => ({ id: "msg_test", type: "message", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0 } });
async function adapter(t, client, options = {}) {
  const provider = createGithubProvider({ client, profileId: "test-owner" }), records = [], compaction = options.compaction || createContextCompactionService({ recordUsageFn: value => records.push(value) });
  const handler = createAdapterHandler({ codexClient: client, provider, compaction, compactionKey: () => key,
    modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } }, ...options });
  const server = http.createServer(handler);await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections();await new Promise(resolve => server.close(resolve));handler.cleanup?.();clearResponseHistoryForTests(); });
  const call = (url, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { call, provider, records, compaction };
}

test("Responses JSON and SSE tool metadata stops waiting on the matching next input", async t => {
  for (const stream of [false, true]) {
    const metrics = createStreamPerformanceMetrics();let first = true;
    const client = { getCachedModelEndpoints: () => ["/responses"], async responses() {
      const output = first ? [{ type: "function_call", id: "item_one", call_id: "call_one", name: "read_file", arguments: "{}", status: "completed" }] : [];
      first = false;const response = { id: "observed_response", object: "response", status: "completed", model, output };
      return stream ? event({ type: "response.completed", response }) : Response.json(response);
    } };
    const f = await adapter(t, client, { streamPerformanceMetrics: metrics });
    const headers = { session_id: `tool-session-${stream}`, "x-ccdx-client": "codex-app" };
    const base = { model, stream, tools: [{ type: "function", name: "read_file", parameters: { type: "object", properties: {} } }] };
    const response = await f.call("/v1/responses", { ...base, input: "observe tools" }, headers);assert.equal(response.status, 200);await response.text();
    assert.equal(metrics.snapshot().tool_activity.items[0].state, "waiting");
    const next = await f.call("/v1/responses", { ...base, input: [{ type: "function_call_output", call_id: "call_one", output: "not retained" }] }, headers);
    assert.equal(next.status, 200);await next.text();assert.equal(metrics.snapshot().tool_activity.items[0].state, "returned");
  }
});

test("Codex compact fallback produces resumable local state and expands it before the source", async t => {
  const sent = [];let native = 0;
  const client = { getCachedModelEndpoints: () => ["/responses"], async responsesCompact() { native++;return new Response(null, { status: 404 }); },
    async responses(body) { sent.push(structuredClone(body));return body.stream ? event({ type: "response.completed", response: { id: "summary", status: "completed", model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "a.mjs verified; b.mjs unresolved" }] }], usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } } } })
      : Response.json({ id: "continued", object: "response", status: "completed", model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "continued" }] }] }); } };
  const f = await adapter(t, client), input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "retain the requirements" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "a.mjs verified; b.mjs unresolved" }] }, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }];
  const response = await f.call("/v1/responses/compact", { model, input, max_output_tokens: 1024, reasoning: { effort: "high" } });assert.equal(response.status, 200);
  const compacted = await response.json();assert.ok(compacted.output.some(item => item.type === "compaction" && item.encrypted_content.startsWith("ccdx-compaction-v1:")));
  assert.equal(native, 1);assert.equal(f.records.length, 1);assert.equal(f.records[0].purpose, "compaction");assert.equal(sent[0].reasoning.effort, "high");
  const continuation = await f.call("/v1/responses", { model, input: [...compacted.output, { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }], stream: false });
  assert.equal(continuation.status, 200);await continuation.text();assert.doesNotMatch(JSON.stringify(sent.at(-1)), /ccdx-compaction-v1:/);
  assert.match(JSON.stringify(sent.at(-1)), /a.mjs verified/);assert.match(JSON.stringify(sent.at(-1)), /retain the requirements/);
});

test("Claude compaction is classified structurally and all recovery calls stay inside masking", async t => {
  const sent = [], records = [];let main = 0;
  const provider = { id: "api_test", configuredModels: true, profileId: () => "owner", models: () => [{ id: model, capability: { values: { context_window: 16000 } } }], client: {
    async messages(body, options) {
      sent.push(structuredClone(body));
      if (body.system) return Response.json(message("condensed historical facts"));
      if (main++ === 0) { options.onUpstreamErrorHeaders?.(400);return Response.json({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } }, { status: 400 }); }
      return Response.json(message("<summary>completed</summary>"));
    },
  } };
  const privacy = { wrap: fn => async (body, options) => fn(JSON.parse(JSON.stringify(body).replaceAll("private-value", "masked-value")), options) };
  const compaction = createContextCompactionService({ recordUsageFn: value => records.push(value) });
  const gateway = await startClaudeGateway({ provider, compaction, privacy, apiKey: key, port: 0, record() {} });t.after(() => gateway.close());
  const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "x-claude-code-request-class": "compaction" },
    body: JSON.stringify({ model, max_tokens: 1024, output_config: { effort: "high" }, thinking: { type: "adaptive" }, messages: [
      { role: "user", content: "keep requirements" }, { role: "assistant", content: "private-value: verified result" }, { role: "user", content: "compact" }] }) });
  assert.equal(response.status, 200);assert.match(await response.text(), /completed/);assert.equal(main, 2);assert.equal(sent.length, 3);
  assert.ok(sent.every(body => !JSON.stringify(body).includes("private-value")));assert.ok(sent.every(body => body.output_config.effort === "high"));
  assert.equal(records.length, 1);assert.equal(gateway.snapshot().performance.recent_requests.at(-1).purpose, "compaction");
});

test("native opaque state retains private mappings across requests without exposing them upstream", async t => {
  const privateValue = "sk-" + "x".repeat(28), session = await maskPrivacyRequest({ input: privateValue }, { protocol: "responses", secret: Buffer.alloc(32, 1), find: async texts => texts.map(() => []) });
  const mappings = privacySessionMappings(session);assert.ok(mappings.length);const placeholder = mappings[0][0];
  const client = { getCachedModelEndpoints: () => ["/responses"], async responses(body) {
    assert.equal(body.input.find(item => item.type === "compaction").encrypted_content, "vendor-opaque");assert.ok(!JSON.stringify(body).includes(privateValue));
    return Response.json({ id: "restored", object: "response", status: "completed", model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: placeholder }] }] });
  } };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-compaction-private-")), privacy = createLocalPrivacy({ home, env: {} });t.after(() => { privacy.close();session.release();fs.rmSync(home, { recursive: true, force: true }); });
  const f = await adapter(t, client, { privacy, dashboardOptions: { home }, env: {} });
  const protectedResult = protectNativeCompactionResult({ output: [{ type: "compaction", encrypted_content: "vendor-opaque" }] }, { key, scope: compactionScope(f.provider, "codex", "responses"), mappings });
  assert.ok(!JSON.stringify(protectedResult).includes(privateValue));
  const altered = { ...protectedResult.output[0], encrypted_content: protectedResult.output[0].encrypted_content.replace("vendor-opaque", "another-source-state") };
  assert.throws(() => resolveGatewayCompactionItem(altered, { key, scope: compactionScope(f.provider, "codex", "responses") }), { code: "ccdx_compaction_state_invalid" });
  const response = await f.call("/v1/responses", { model, input: [...protectedResult.output, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }], stream: false });
  assert.equal(response.status, 200);assert.ok((await response.text()).includes(privateValue));
  const restored = await restorePrivacyMappings(mappings);assert.equal(restored.restoreText(placeholder), privateValue);restored.release();
});

for (const stream of [true, false]) test(`inline native compression restores protected state on continuation (stream=${stream})`, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-compaction-stream-private-")), file = userSettingsPath({ home, env: {} });
  fs.mkdirSync(path.dirname(file), { recursive: true });fs.writeFileSync(file, JSON.stringify({ privacy_enabled: true }));
  const privacy = createLocalPrivacy({ home, env: {}, model: { snapshot: () => ({ state: "ready" }), load: async () => {}, find: async texts => texts.map(() => []), close() {}, stop() {}, busy: () => false } });
  t.after(() => { privacy.close();fs.rmSync(home, { recursive: true, force: true }); });
  const secret = "sk-" + "z".repeat(28), vendor = "source-native-opaque";let placeholder;
  const client = { getCachedModelEndpoints: () => ["/responses"], async responses(body) {
    assert.ok(!JSON.stringify(body).includes(secret));
    if (body.input.at(-1)?.type === "compaction_trigger") {
      placeholder = JSON.stringify(body).match(/\{\{CCDX_[a-f0-9]{24}\}\}/)?.[0];assert.ok(placeholder);
      const item = { type: "compaction", id: "cmp_source", encrypted_content: vendor }, response = { id: "native_compacted", object: "response", status: "completed", model, output: [item] };
      if (!body.stream) return Response.json(response);
      return new Response([{ type: "response.created", response: { ...response, output: [], status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, encrypted_content: "" } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response }]
        .map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
    }
    assert.equal(body.input.find(item => item.type === "compaction").encrypted_content, vendor);
    return Response.json({ id: "native_followup", object: "response", status: "completed", model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: placeholder }] }] });
  } };
  const f = await adapter(t, client, { privacy, env: {}, dashboardOptions: { home } });
  const response = await f.call("/v1/responses", { model, stream, input: [{ type: "message", role: "user", content: "keep requirements" },
    { type: "message", role: "assistant", content: secret }, { type: "message", role: "user", content: "compact" }, { type: "compaction_trigger" }] });
  assert.equal(response.status, 200);
  const wire = await response.text();
  let terminal;
  if (stream) {
    const events = wire.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    terminal = events.find(event => event.type === "response.completed").response;
    assert.equal(terminal.output[0].encrypted_content, events.find(event => event.type === "response.output_item.done").item.encrypted_content);
  } else terminal = JSON.parse(wire);
  assert.ok(terminal.output[0].encrypted_content.startsWith("ccdx-native-compaction-v1:"));assert.ok(!wire.includes(secret));
  const continued = await f.call("/v1/responses", { model, stream: false, input: [...terminal.output, { type: "message", role: "user", content: "continue" }] });
  assert.equal(continued.status, 200);assert.ok((await continued.text()).includes(secret));
});

test("Custom API provider Codex compact falls back to plain-text summary on vague param:input and agent_message 400/422 rejections", async t => {
  for (const upstreamFailure of [
    { status: 400, body: { error: { type: "invalid_request_error", param: "input", message: "Invalid input" } } },
    { status: 422, body: { error: { message: "input[1].type must be one of 'message', 'function_call', 'function_call_output' (got 'agent_message')" } } },
  ]) {
    const sent = [];
    const records = [];
    const provider = createApiProvider({
      config: {
        id: "api_billing_proxy",
        name: "Billing Proxy",
        base_url: "https://api.test",
        endpoints: { responses: "https://api.test/v1/responses" },
        models: [{ id: model, protocols: ["responses"], capabilities: { context_window: 16000 } }],
      },
      secrets: { get: async () => "sk-synthetic-test" },
      env: {},
      networkFactory: async () => ({
        healthy: () => true,
        close() {},
        retire: async () => {},
        async fetch(url, init) {
          const parsed = JSON.parse(init.body);
          sent.push({ url, body: parsed });
          if (url.endsWith("/responses/compact")) {
            return Response.json(upstreamFailure.body, { status: upstreamFailure.status });
          }
          if (parsed.stream) {
            return event({
              type: "response.completed",
              response: {
                id: "summary_ok",
                object: "response",
                status: "completed",
                model,
                output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "worker checked auth.mjs" }] }],
                usage: { input_tokens: 11, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
              },
            });
          }
          return Response.json({
            id: "continued_ok",
            object: "response",
            status: "completed",
            model,
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
          });
        },
      }),
    });
    const compaction = createContextCompactionService({ recordUsageFn: value => records.push(value) });
    const handler = createAdapterHandler({
      codexClient: provider.client,
      provider,
      compaction,
      compactionKey: () => key,
      modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
    });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      handler.cleanup?.();
      provider.close();
      clearResponseHistoryForTests();
    });
    const call = (url, body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "audit auth.mjs" }] },
      { type: "agent_message", author: "worker", recipient: "root", content: [{ type: "output_text", text: "worker checked auth.mjs" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ];
    const response = await call("/v1/responses/compact", { model, input, max_output_tokens: 1024 });
    assert.equal(response.status, 200);
    const compacted = await response.json();
    assert.ok(compacted.output.some(item => item.type === "compaction" && item.encrypted_content.startsWith("ccdx-compaction-v1:")));
    assert.equal(records.length, 1);
    assert.equal(compaction.snapshot().sources.some(source => source.native === "unavailable"), false);

    const continuation = await call("/v1/responses", {
      model,
      stream: false,
      input: [...compacted.output, { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }],
    });
    assert.equal(continuation.status, 200);
    await continuation.text();
    assert.doesNotMatch(JSON.stringify(sent.at(-1).body), /ccdx-compaction-v1:/);
    assert.match(JSON.stringify(sent.at(-1).body), /worker checked auth\.mjs/);
  }
});

test("raw and Custom API /v1/responses/compact preserve structured content_filter/policy_violation/safety 400/422 errors without summary fallback", async t => {
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "keep requirements" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "verified state" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
  ];
  const cases = [
    {
      label: "400 code=content_filter type=invalid_request_error",
      status: 400,
      upstreamBody: { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "422 code=content_filter type=invalid_request_error",
      status: 422,
      upstreamBody: { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "400 swapped code=invalid_request_error type=content_filter",
      status: 400,
      upstreamBody: { error: { code: "invalid_request_error", type: "content_filter", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "400 code=policy_violation type=invalid_request_error",
      status: 400,
      upstreamBody: { error: { code: "policy_violation", type: "invalid_request_error", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "422 swapped code=invalid_request_error type=policy_violation",
      status: 422,
      upstreamBody: { error: { code: "invalid_request_error", type: "policy_violation", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "400 code=safety type=invalid_request_error",
      status: 400,
      upstreamBody: { error: { code: "safety", type: "invalid_request_error", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
    {
      label: "422 swapped code=invalid_request_error type=safety",
      status: 422,
      upstreamBody: { error: { code: "invalid_request_error", type: "safety", param: "input", message: "Input validation failed; secret-leak-check" } },
    },
  ];

  for (const entry of cases) {
    // 1. Real Custom API adapter path: returns 400/422, X-Should-Retry: false, upstream_code: content_policy_violation, 0 summaries.
    let phase = "ok";
    const upstreamUrls = [];
    const provider = createApiProvider({
      config: {
        id: "api_structured_filter_compact",
        name: "Structured Filter Proxy",
        base_url: "https://api.test",
        endpoints: { responses: "https://api.test/v1/responses" },
        models: [{ id: model, protocols: ["responses"], capabilities: { context_window: 16000 } }],
      },
      secrets: { get: async () => "synthetic-provider-key" },
      env: {},
      networkFactory: async () => ({
        healthy: () => true,
        close() {},
        retire: async () => {},
        async fetch(url) {
          upstreamUrls.push(url);
          if (url.endsWith("/responses/compact")) {
            if (phase === "ok") {
              return Response.json({
                id: "resp_native_ok",
                object: "response.compaction",
                output: [{ type: "compaction", id: "cmp_ok", encrypted_content: "vendor-ok" }],
              });
            }
            return Response.json(entry.upstreamBody, { status: entry.status });
          }
          return event({
            type: "response.completed",
            response: {
              id: "summary_unexpected",
              object: "response",
              status: "completed",
              model,
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "must not summarize" }] }],
              usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
            },
          });
        },
      }),
    });
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const handler = createAdapterHandler({
      codexClient: provider.client,
      provider,
      compaction,
      compactionKey: () => key,
      modelRegistry: { models: { data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 16000 } } }] } },
    });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const postCompact = () => fetch(`http://127.0.0.1:${server.address().port}/v1/responses/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input, max_output_tokens: 1024 }),
      });

      const accepted = await postCompact();
      assert.equal(accepted.status, 200, entry.label);
      await accepted.text();
      const beforeSources = structuredClone(compaction.snapshot().sources);
      assert.equal(beforeSources[0]?.native, "http_accepted", entry.label);

      phase = "fail";
      const rejected = await postCompact();
      assert.equal(rejected.status, entry.status, entry.label);
      assert.equal(rejected.headers.get("x-should-retry"), "false", entry.label);
      const rawText = await rejected.text();
      assert.doesNotMatch(rawText, /secret-leak-check|synthetic-provider-key/, entry.label);
      const parsed = JSON.parse(rawText);
      assert.equal(parsed.error.code, `ccdx_api_http_${entry.status}`, entry.label);
      assert.equal(parsed.error.upstream_code, "content_policy_violation", entry.label);
      assert.deepEqual(upstreamUrls, ["https://api.test/v1/responses/compact", "https://api.test/v1/responses/compact"], entry.label);
      assert.equal(compaction.snapshot().summary_calls, 0, entry.label);
      assert.deepEqual(compaction.snapshot().sources, beforeSources, entry.label);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      handler.cleanup?.();
      provider.close();
      clearResponseHistoryForTests();
    }

    // 2. Raw direct/Copilot adapter path: preserves verbatim 400/422, 0 summaries, no unavailable cache pollution.
    let summaryHits = 0;
    const rawClient = {
      getCachedModelEndpoints: () => ["/responses"],
      async responsesCompact() { return Response.json(entry.upstreamBody, { status: entry.status }); },
      async responses() {
        summaryHits++;
        return event({ type: "response.completed", response: { id: "unexpected", status: "completed", model, output: [] } });
      },
    };
    const rawFixture = await adapter(t, rawClient);
    const direct = await rawFixture.call("/v1/responses/compact", { model, input, max_output_tokens: 1024 });
    assert.equal(direct.status, entry.status, entry.label);
    assert.deepEqual(await direct.json(), entry.upstreamBody, entry.label);
    assert.equal(summaryHits, 0, entry.label);
    assert.equal(rawFixture.compaction.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(rawFixture.compaction.snapshot().sources, [], entry.label);
  }
});

test("Responses and Claude Messages compaction separate promptLimit from contextWindow", async t => {
  const respClient = {
    getCachedModelEndpoints: () => ["/responses"],
    async responsesCompact() { return new Response(null, { status: 404 }); },
    async responses() {
      return event({
        type: "response.completed",
        response: {
          id: "summary",
          status: "completed",
          model,
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "verified summary" }] }],
          usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } },
        },
      });
    },
  };
  const respFixture = await adapter(t, respClient, {
    modelRegistry: {
      models: {
        data: [{ id: model, capabilities: { limits: { max_context_window_tokens: 32_000, max_prompt_tokens: 16_000, max_output_tokens: 16_000 } } }],
      },
    },
  });
  const respInput = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "keep requirements" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "verified work" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
  ];
  const respOk = await respFixture.call("/v1/responses/compact", { model, input: respInput, max_output_tokens: 12_000 });
  assert.equal(respOk.status, 200);
  await respOk.text();
  const respTight = await respFixture.call("/v1/responses/compact", { model, input: respInput, max_output_tokens: 30_000 });
  assert.equal(respTight.status, 422);
  assert.equal(respFixture.compaction.snapshot().last?.error, "ccdx_compaction_budget_unavailable");

  let main = 0;
  const msgProvider = {
    id: "api_test",
    configuredModels: true,
    profileId: () => "owner",
    models: () => [{ id: model, capability: { values: { context_window: 32_000, max_input_tokens: 16_000, max_output_tokens: 16_000 } } }],
    client: {
      async messages(body, options) {
        if (body.system) return Response.json(message("condensed historical facts"));
        if (main++ === 0) {
          options.onUpstreamErrorHeaders?.(400);
          return Response.json({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } }, { status: 400 });
        }
        return Response.json(message("<summary>completed</summary>"));
      },
    },
  };
  const msgCompaction = createContextCompactionService({ recordUsageFn() {} });
  const gateway = await startClaudeGateway({
    provider: msgProvider,
    compaction: msgCompaction,
    apiKey: key,
    port: 0,
    record() {},
  });
  t.after(() => gateway.close());
  const postMessages = maxTokens => fetch(`http://127.0.0.1:${gateway.port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "x-claude-code-request-class": "compaction" },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [
        { role: "user", content: "keep requirements" },
        { role: "assistant", content: "verified work" },
        { role: "user", content: "compact" },
      ],
    }),
  });
  const msgOk = await postMessages(12_000);
  assert.equal(msgOk.status, 200);
  assert.match(await msgOk.text(), /completed/);
  main = 0;
  const msgTight = await postMessages(30_000);
  assert.equal(msgTight.status, 422);
  assert.equal(msgCompaction.snapshot().last?.error, "ccdx_compaction_budget_unavailable");
});
