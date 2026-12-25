import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Anthropic from "@anthropic-ai/sdk";
import { startClaudeGateway, createMessagesObserver } from "../src/claude-gateway.mjs";
import { buildMessagesUsageRecord, usageCacheHitRate } from "../src/usage-store.mjs";
import { currentRequestContext } from "../src/request-context.mjs";
import { claudeModelEntries } from "../src/claude-models.mjs";
import { createStreamPerformanceMetrics } from "../src/stream-performance.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";

const key = "ccdx_m365_" + "a".repeat(64);
test("a non-SSE success rejected by Claude releases its managed source slot", async t => {
  const scheduler = createSourceAdmission();t.after(() => scheduler.close());
  const client = scheduler.wrap({ messages: async () => Response.json({ unexpected: true }) }, () => ({ source: "github" }));
  const f = await gateway(t, () => {}, { provider: { id: "github", profileId: () => "synthetic", models: () => [{ id: "claude-opus-5.5" }], client } });
  const response = await f.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "synthetic" }], max_tokens: 4, stream: true });
  assert.equal(response.status, 502);await response.text();assert.equal(scheduler.snapshot()[0].active, 0);
});
test("native discovery and profile entries carry the same exact reasoning contract", async t => {
  const models = [
    { id: "kimi", client_id: "ccdx/claude-compatible-1", capability: { values: { reasoning_efforts: ["low", "medium", "high", "max"], context_window: 1000000 } } },
    { id: "deepseek", client_id: "ccdx/claude-compatible-2", capability: { values: { reasoning_efforts: ["low", "medium", "high"] } } },
    { id: "glm", client_id: "ccdx/claude-compatible-3", capability: { values: { reasoning_efforts: ["low", "high", "max"] } } },
  ];
  const appContract = { status: "verified", profiles: [{ model: "claude-opus-4-6", efforts: ["low", "medium", "high", "max"] }] };
  const server = await startClaudeGateway({ port: 0, apiKey: key, provider: { id: "connections", models: () => models }, appContract });t.after(() => server.close());
  const result = await (await fetch(`http://127.0.0.1:${server.port}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })).json();
  assert.equal(result.data[0].behaves_as, "claude-opus-4-6");assert.equal(result.data[0].max_effort_level, "max");
  assert.equal(result.data[1].max_effort_level, "high");assert.equal(result.data[2].behaves_as, undefined);
  assert.equal(result.data[0].id, models[0].client_id);
});
test("unaliased stream framing never forwards a severed JSON fragment and keeps a complete final event", () => {
  const observed = [], reader = createMessagesObserver(value => observed.push(value));
  assert.equal(reader.write(Buffer.from('event: message_start\ndata: {"type":"message_start"}\n\ndata: {"type":"content_')).length, 1);
  assert.throws(() => reader.finish(), /Invalid Claude stream event/);
  const ended = createMessagesObserver(value => observed.push(value));
  assert.equal(ended.write(Buffer.from('data: {"type":"message_stop"}')).length, 0);
  const final = Buffer.concat(ended.finish()).toString();assert.match(final, /message_stop/);assert.match(final, /\n\n$/);
});
test("Messages frames retain metadata and complete for every SSE line ending", () => {
  for (const ending of ["\n", "\r\n", "\r"]) {
    const observed = [], observer = createMessagesObserver(value => observed.push(value.type));
    const frame = type => `event: ${type}${ending}id: opaque${ending}: note${ending}data: ${JSON.stringify({ type })}${ending}${ending}`;
    const body = frame("message_start") + frame("message_stop"), bytes = Buffer.from(body), output = [];
    for (const byte of bytes) output.push(...observer.write(Uint8Array.of(byte)));
    assert.deepEqual(observed, ["message_start", "message_stop"]);
    output.push(...observer.finish());
    assert.equal(Buffer.concat(output).toString(), body);
  }
});

test("Messages alias rewriting retains a standalone CR line ending", () => {
  const observed = [], observer = createMessagesObserver(value => observed.push(value.type), 8192, "client-alias");
  const start = { type: "message_start", message: { id: "msg", model: "upstream" } };
  const body = `event: message_start\rdata: ${JSON.stringify(start)}\r\revent: message_stop\rdata: {"type":"message_stop"}\r\r`;
  const output = [...observer.write(Buffer.from(body)), ...observer.finish()].map(value => value.toString()).join("");
  assert.deepEqual(observed, ["message_start", "message_stop"]);
  assert.match(output, /"model":"client-alias"/);assert.doesNotMatch(output, /\n/);
});
test("Messages preserve mixed CRLF and CR frames when the mode changes across reads", () => {
  const body = 'event: message_start\r\ndata: {"type":"message_start"}\r\n\r\n'
    + 'event: message_stop\rdata: {"type":"message_stop"}\r\r', bytes = Buffer.from(body);
  for (const size of [1, 2, 5, bytes.length]) {
    const seen = [], observer = createMessagesObserver(value => seen.push(value.type)), output = [];
    for (let at = 0; at < bytes.length; at += size) output.push(...observer.write(bytes.subarray(at, at + size)));
    output.push(...observer.finish());assert.deepEqual(seen, ["message_start", "message_stop"]);assert.equal(Buffer.concat(output).toString(), body);
  }
});
const message = { id: "msg_synthetic", type: "message", role: "assistant", model: "claude-opus-5.5",
  content: [{ type: "text", text: "Hello 测试 😀" }], stop_reason: "end_turn",
  usage: { input_tokens: 2, cache_read_input_tokens: 8, cache_creation_input_tokens: 5, output_tokens: 3 } };
async function gateway(t, messages, extra = {}) {
  const records = [], calls = [];
  const server = await startClaudeGateway({ port: 0, apiKey: key, provider: {
    id: "m365", profileId: () => "test-profile", models: () => [{ id: "claude-opus-5.5", name: "Opus 5.5" }], client: { messages: async (body, options) => {
      calls.push(body);currentRequestContext()?.streamPerformance?.upstreamStarted();options.onUpstreamStart?.();return messages(body, options);
    } },
  }, record: value => records.push(value), ...extra });
  t.after(() => server.close());
  const request = (body, options = {}) => fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...options.headers },
    body: JSON.stringify(body || { model: "claude-opus-5.5", messages: [{ role: "user", content: "hello" }], max_tokens: 64 }),
    signal: AbortSignal.timeout(3000),
  });
  return { server, records, calls, request };
}

test("the 2026-10-21 Messages contract rejects sampling parameters in generation and counts", async t => {
  const { server, calls } = await gateway(t, (_body, options) => Response.json(options.countTokens ? { input_tokens: 4 } : message));
  const body = { model: "claude-opus-5.5", messages: [{ role: "user", content: "fixture" }] };
  for (const suffix of ["", "/count_tokens"]) {
    const request = (args, version) => fetch(`http://127.0.0.1:${server.port}/v1/messages${suffix}`, {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": version },
      body: JSON.stringify({ ...body, ...(suffix ? {} : { max_tokens: 4 }), ...args }),
    });
    const before = calls.length;
    for (const [parameter, value] of [["temperature", 1], ["temperature", null], ["top_p", 1], ["top_k", 1]]) {
      const response = await request({ [parameter]: value }, "2026-10-21");
      assert.equal(response.status, 400);
      const { error } = await response.json();
      assert.equal(error.type, "invalid_request_error");
      assert.equal(error.code, "ccdx_messages_sampling_removed");
      assert.equal(error.param, parameter);
      assert.match(error.message, /2026-10-21/);
    }
    assert.equal(calls.length, before, "invalid requests do not reach the provider");
    const clean = await request({}, "2026-10-21");
    assert.equal(clean.status, 200);
    await clean.text();
    const previous = await request({ temperature: 0.5 }, "2023-06-01");
    assert.equal(previous.status, 200);
    await previous.text();
    assert.equal(calls.at(-1).temperature, 0.5);
  }
});

test("generation and token counts validate user and system text at the original block index", async t => {
  const { server, calls } = await gateway(t, (_body, options) => Response.json(options.countTokens ? { input_tokens: 4 } : message));
  const valid = { model: "claude-opus-5.5", system: [{ type: "text", text: "fixture" }], messages: [
    { role: "user", content: "fixture" },
    { role: "assistant", content: [{ type: "thinking", thinking: "fixture", signature: "fixture" },
      { type: "tool_use", id: "tool-fixture", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-fixture", content: "fixture" }] },
  ] };
  for (const suffix of ["", "/count_tokens"]) {
    const send = patch => fetch(`http://127.0.0.1:${server.port}/v1/messages${suffix}`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify({ ...valid, ...(suffix ? {} : { max_tokens: 8 }), ...patch }),
    });
    const before = calls.length;
    for (const [patch, path] of [
      [{ system: [{ type: "text", text: null }] }, "system[0].text"],
      [{ messages: [{ role: "user", content: [{ type: "text", text: "" }, { type: "text", text: 9 }] }] }, "messages[0].content[1].text"],
      [{ messages: [{ role: "user", content: "fixture" }, { role: "system", content: [{ type: "text" }] }] }, "messages[1].content[0].text"],
    ]) {
      const response = await send(patch);
      assert.equal(response.status, 400);
      assert.deepEqual((await response.json()).error, { type: "invalid_request_error", code: "ccdx_messages_text_invalid", param: path, message: path + " must be a string." });
    }
    assert.equal(calls.length, before);
    for (const patch of [{}, { system: "fixture" }]) {
      const response = await send(patch);assert.equal(response.status, 200);await response.text();
      assert.deepEqual(calls.at(-1).messages, valid.messages);
    }
  }
});

test("Claude App self checks keep the same prepared body across saved effort defaults", async t => {
  const requests = [];
  const provider = { id: "m365", profileId: () => "fixture", models: () => [{ id: "provider-model" }],
    client: { async messages(body) { requests.push(body);return Response.json(message); } } };
  const server = await startClaudeGateway({ port: 0, apiKey: key, provider, privacyClient: "claude_app", record() {},
    resolveRequest: body => ({ provider, model: "provider-model", effortDefault: body.model,
      capability: { values: { reasoning_efforts: ["low", "high"] } } }) });
  t.after(() => server.close());
  for (const [model, content] of [["low", "."], ["high", "."], ["high", "regular conversation"]]) {
    const r = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, { method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content }] }) });
    assert.equal(r.status, 200);
    await r.text();
  }
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].output_config, undefined);
  assert.equal(requests[2].output_config.effort, "high");
});

test("Claude completes before upstream EOF and reuses the connection after bounded drain", { timeout: 5000 }, async t => {
  const pool = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let connections = 0, requests = 0, finishFirst, firstEnded = false;
  const wire = Buffer.from('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  const upstream = http.createServer((req, res) => {
    req.resume();requests++;res.writeHead(200, { "Content-Type": "text/event-stream" });res.write(wire);
    if (requests === 1) finishFirst = () => { firstEnded = true;res.end(); };
    else res.end();
  });
  upstream.on("connection", () => { connections++; });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => { pool.destroy();upstream.closeAllConnections();await new Promise(resolve => upstream.close(resolve)); });
  const target = `https://api.test:${upstream.address().port}/v1/messages`;
  const network = await createApiNetwork({ targets: [target], env: {}, platform: "linux",
    requestImpl: (options, reply) => http.request({ ...options, protocol: "http:", hostname: "127.0.0.1", agent: pool }, reply) });
  t.after(() => network.close());
  const g = await gateway(t, (body, options) => network.fetch(target, { method: "POST", body: JSON.stringify(body), signal: options.signal }));
  const body = { model: "claude-opus-5.5", messages: [], stream: true };
  const first = await g.request(body);assert.deepEqual(Buffer.from(await first.arrayBuffer()), wire);
  assert.equal(firstEnded, false, "The client must not wait for upstream EOF");
  const secondRequest = g.request(body);finishFirst();
  const second = await secondRequest;assert.deepEqual(Buffer.from(await second.arrayBuffer()), wire);
  assert.equal(requests, 2);assert.equal(connections, 1);
});

test("Claude bounds post-terminal reads by bytes and time", { timeout: 5000 }, async t => {
  const wire = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  for (const mode of ["bytes", "time"]) {
    let cancelled, sent = false;const stopped = new Promise(resolve => { cancelled = resolve; });
    const source = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(wire)); },
      pull(controller) { if (mode === "bytes" && !sent) { sent = true;controller.enqueue(Buffer.alloc(64 * 1024 + 1, 120)); } },
      cancel() { cancelled(); },
    }, { highWaterMark: 0 });
    const g = await gateway(t, async () => new Response(source, { headers: { "Content-Type": "text/event-stream" } }));
    const response = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
    assert.equal(await response.text(), wire);await stopped;
  }
});

test("Claude cancels an upstream error terminal without a background drain", async t => {
  let cancelled = false;
  const wire = 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"synthetic failure"}}\n\n';
  const source = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(wire)); }, cancel() { cancelled = true; } });
  const g = await gateway(t, async () => new Response(source, { headers: { "Content-Type": "text/event-stream" } }));
  const response = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
  assert.equal(await response.text(), wire);assert.equal(cancelled, true);assert.equal(g.server.snapshot().failed, 1);
});

test("disconnect after partial Claude output aborts the upstream request", { timeout: 5000 }, async t => {
  let notify;const upstreamAborted = new Promise(resolve => { notify = resolve; });
  const g = await gateway(t, async (_body, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n'));
      signal.addEventListener("abort", () => { notify();controller.error(new DOMException("Aborted", "AbortError")); }, { once: true });
    },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${g.server.port}/v1/messages`, { method: "POST", signal: controller.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "claude-opus-5.5", messages: [], stream: true }) });
  const reader = response.body.getReader();assert.equal((await reader.read()).done, false);controller.abort();await upstreamAborted;
});

test("Claude gateway delivers Messages JSON and normalizes cache accounting once", async t => {
  const performance = createStreamPerformanceMetrics({ routeNames: ["messages"] });
  const g = await gateway(t, async () => Response.json(message), { performance });
  const response = await g.request(undefined, { headers: { session_id: "test-session" } });assert.equal(response.status, 200);assert.deepEqual(await response.json(), message);
  assert.equal(g.calls.length, 1);assert.equal(g.records.length, 1);
  assert.equal(g.records[0].usage.input_tokens, 15);assert.equal(g.records[0].usage.total_tokens, 18);
  assert.equal(usageCacheHitRate(g.records[0].usage), 8 / 15);
  assert.equal(g.records[0].anthropic_usage.input_tokens, 2);
  assert.equal(g.server.snapshot().completed, 1);assert.equal(g.server.snapshot().active, 0);
  const observed = performance.contextSnapshot().sessions[0].points[0];
  assert.equal(observed.input_tokens, 15);assert.equal(observed.cached_input_tokens, 8);
  assert.equal(observed.context_window_tokens, null);
});
test("Claude tool observations wait for the real matching result without retaining payloads", async t => {
  const performance = createStreamPerformanceMetrics({ routeNames: ["messages"] });let requests = 0;
  const first = { ...message, content: [{ type: "tool_use", id: "tool_one", name: "read_file", input: { file: "private-fixture" } }], stop_reason: "tool_use" };
  const g = await gateway(t, async () => Response.json(++requests === 1 ? first : message), { performance });
  const headers = { session_id: "tool-session" };
  await (await g.request(undefined, { headers })).text();assert.equal(performance.snapshot().tool_activity.items[0].state, "waiting");
  await (await g.request({ model: message.model, messages: [{ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_one", content: "private-result" }] }] }, { headers })).text();
  const snapshot = performance.snapshot().tool_activity;assert.equal(snapshot.items[0].state, "returned");assert.doesNotMatch(JSON.stringify(snapshot), /private-fixture|private-result|tool_one/);
});

test("Messages context observes declared, effective and pinned windows without another catalog read", async t => {
  const raw = { capabilities: { limits: { max_context_window_tokens: 1234567 } } };
  const cases = [
    { name: "legacy declared metadata", metadata: raw, expected: 1234567 },
    { name: "effective override", configured: true, metadata: { ...raw, capability: { values: { context_window: 345678 } } }, expected: 345678 },
    { name: "Messages protocol", configured: true, metadata: { capability: { values: { context_window: 999999 } }, protocol_capabilities: { messages: { values: { context_window: 222222 } } } }, expected: 222222 },
    { name: "pinned route capability", resolved: { values: { context_window: 555555 } }, expected: 555555 },
    { name: "pinned unknown", resolved: { values: {} }, expected: null },
    { name: "unknown effective override", metadata: { ...raw, capability: { values: {} } }, expected: null },
    { name: "invalid declared value", metadata: { capabilities: { limits: { max_context_window_tokens: "1000000" } } }, expected: null },
  ];
  for (const item of cases) await t.test(item.name, async t => {
    let reads = 0, calls = 0, finished = 0;
    const source = { id: item.resolved ? "api_test" : "m365", configuredModels: item.configured,
      models() { reads++;if (item.resolved) throw Error("Do not re-read a pinned capability");return [{ id: message.model, ...item.metadata }]; },
      client: { messages: async body => { calls++;assert.equal(body.model, message.model);return Response.json(message); } } };
    const g = await gateway(t, null, { provider: source, ...(item.resolved ? { resolveRequest: () => ({ provider: source, model: message.model,
      capability: item.resolved, finish: () => { finished++; } }) } : {}) });
    const response = await g.request();assert.equal(response.status, 200);assert.deepEqual(await response.json(), message);
    const observed = g.server.snapshot().performance.recent_requests.at(-1);
    assert.equal(observed.context.context_window_tokens, item.expected);
    assert.equal(observed.context.input_tokens, 15);assert.equal(calls, 1);
    assert.equal(reads, item.resolved ? 0 : 1);assert.equal(finished, item.resolved ? 1 : 0);
    assert.equal(observed.provider, source.id);
  });
});

test("unavailable observation metadata keeps Messages available and provider-applied windows retain priority", async t => {
  for (const applied of [null, 765432]) await t.test(String(applied), async t => {
    let calls = 0;
    const source = { id: "api_test", models() { throw Error("Optional catalog unavailable"); }, client: {
      messages: async () => { calls++;if (applied) currentRequestContext().streamPerformance.observeContext({ context_window_tokens: applied });return Response.json(message); },
    } };
    const g = await gateway(t, null, { provider: source, ...(applied ? { resolveRequest: () => ({ provider: source, model: message.model, capability: { values: { context_window: 987654 } } }) } : {}) });
    const response = await g.request();assert.equal(response.status, 200);assert.deepEqual(await response.json(), message);
    assert.equal(calls, 1);assert.equal(g.server.snapshot().performance.recent_requests.at(-1).context.context_window_tokens, applied);
  });
});

test("Claude API failures expose safe transport facts without raw causes or extra diagnostic fields", async t => {
  const logs = [], error = Object.assign(new Error("ccdx_api_network_unavailable"), { code: "ccdx_api_network_unavailable", statusCode: 502,
    cause: new Error("synthetic-private-upstream-key"), transport: { code: "ECONNRESET", phase: "tls", reused_socket: true, key: "synthetic-private-upstream-key" } });
  const g = await gateway(t, async () => { throw error; }, { log: (...args) => logs.push(args) });
  const response = await g.request();assert.equal(response.status, 502);const value = await response.json();
  assert.deepEqual(value.error.diagnostic, { code: "ECONNRESET", phase: "tls", reused_socket: true });
  assert.equal(JSON.stringify(value).includes("synthetic-private-upstream-key"), false);
  assert.match(logs[0][1], /ECONNRESET, tls/);assert.equal(JSON.stringify(logs).includes("synthetic-private-upstream-key"), false);
});

test("Claude gateway preserves stream bytes and drains through upstream EOF after message_stop", async t => {
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello 测试 😀" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const bytes = Buffer.from(events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join(""));
  let offset = 0, cancelled = false, finish;const ended = new Promise(resolve => { finish = resolve; });
  const g = await gateway(t, async () => new Response(new ReadableStream({
    pull(controller) {
      if (offset < bytes.length) { const end = Math.min(bytes.length, offset + 7);controller.enqueue(bytes.subarray(offset, end));offset = end; }
      else { controller.close();finish(); }
    },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const response = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);await ended;assert.equal(cancelled, false);
  assert.equal(g.server.snapshot().completed, 1);assert.equal(g.records.length, 1);
  assert.equal(g.server.snapshot().performance.by_route.messages.terminal_outcomes.by_model["claude-opus-5.5"].completed, 1);
});

test("a CR-only Messages terminal completes without waiting for upstream socket EOF", async t => {
  let cancelled = false, controller;
  const events = [{ type: "message_start", message: { id: "msg_cr", model: "claude-opus-5.5", usage: { input_tokens: 1 } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }, { type: "message_stop" }];
  const wire = events.map(event => `event: ${event.type}\rdata: ${JSON.stringify(event)}\r\r`).join("");
  const g = await gateway(t, async () => new Response(new ReadableStream({ start(value) { controller = value;controller.enqueue(Buffer.from(wire)); }, cancel() { cancelled = true; } }),
    { headers: { "Content-Type": "text/event-stream" } }));
  const response = await g.request({ model: "claude-opus-5.5", messages: [], max_tokens: 64, stream: true });
  assert.equal(await response.text(), wire);assert.equal(cancelled, false);controller.close();assert.equal(g.server.snapshot().completed, 1);
});

test("M365 cumulative stream usage matches the official SDK across null, zero and repeated counters", async t => {
  const initial = { input_tokens: 100, cache_read_input_tokens: 95000, cache_creation_input_tokens: 4900, output_tokens: 1 };
  const fixtures = [
    { name: "nullable input fields", updates: [{ input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 5 }, { output_tokens: 23 }], rate: .95 },
    { name: "cumulative replacements", updates: [{ input_tokens: 100, cache_read_input_tokens: 98000, cache_creation_input_tokens: 1900, output_tokens: 23 }, { input_tokens: 100, cache_read_input_tokens: 98000, cache_creation_input_tokens: 1900, output_tokens: 23 }], rate: .98 },
    { name: "explicit zero cache read", updates: [{ input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 99900, output_tokens: 23 }], rate: 0 },
  ];
  for (const fixture of fixtures) await t.test(fixture.name, async t => {
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: initial } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "synthetic" } },
      { type: "content_block_stop", index: 0 },
      ...fixture.updates.map(usage => ({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage })),
      { type: "message_stop" },
    ];
    const bytes = Buffer.from(events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(""));
    let offset = 0;
    const g = await gateway(t, async () => new Response(new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) { controller.close();return; }
        const end = Math.min(bytes.length, offset + 11);controller.enqueue(bytes.subarray(offset, end));offset = end;
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const response = await g.request({ model: message.model, messages: [], stream: true });
    assert.equal(response.status, 200);assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const client = new Anthropic({ ["api" + "Key"]: "synthetic-sdk-fixture", maxRetries: 0,
      fetch: async () => new Response(bytes, { headers: { "content-type": "text/event-stream" } }) });
    const expected = await client.messages.stream({ model: message.model, max_tokens: 32, messages: [{ role: "user", content: "synthetic" }] }).finalMessage();
    assert.equal(g.records.length, 1);
    const record = g.records[0];assert.equal(record.provider, "m365");
    assert.deepEqual(record.anthropic_usage, expected.usage);
    assert.equal(record.usage.input_tokens, 100000);assert.equal(record.usage.total_tokens, 100023);
    assert.equal(usageCacheHitRate(record.usage), fixture.rate);
  });
});

test("empty and signature-only Claude deltas do not count as first model output", async t => {
  const events = [{ type: "message_start", message: { ...message, content: [] } },
    { type: "content_block_delta", index: 4, delta: { type: "text_delta", text: "" } },
    { type: "content_block_delta", index: 4, delta: { type: "signature_delta", signature: "opaque-signature" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } }, { type: "message_stop" }];
  const bytes = Buffer.from(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  const g = await gateway(t, async () => new Response(bytes, { headers: { "Content-Type": "text/event-stream" } }));
  assert.deepEqual(Buffer.from(await (await g.request({ model: "claude-opus-5.5", messages: [], stream: true })).arrayBuffer()), bytes);
  const stats = g.server.snapshot();
  assert.equal(stats.performance.by_route.messages.ttft_ms.samples, 0);
  assert.equal(stats.completed, 1);assert.equal(stats.active, 0);
});

test("sparse interleaved Claude tool, thinking and text blocks retain byte order across fragments", async t => {
  const events = [{ type: "message_start", message: { ...message, content: [] } },
    { type: "content_block_start", index: 9, content_block: { type: "tool_use", id: "tool_a", name: "read", input: {} } },
    { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 9, delta: { type: "input_json_delta", partial_json: '{"file":' } },
    { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "测试 😀" } },
    { type: "content_block_delta", index: 9, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
    { type: "content_block_stop", index: 3 }, { type: "content_block_stop", index: 9 },
    { type: "content_block_start", index: 15, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 15, delta: { type: "thinking_delta", thinking: "reasoning" } },
    { type: "content_block_delta", index: 15, delta: { type: "signature_delta", signature: "opaque-kept" } },
    { type: "content_block_stop", index: 15 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }, { type: "message_stop" }];
  const bytes = Buffer.from(events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(""));
  for (const size of [1, 7, 64]) {
    let offset = 0;
    const g = await gateway(t, async () => new Response(new ReadableStream({ pull(controller) {
      if (offset === bytes.length) { controller.close();return; }
      controller.enqueue(bytes.subarray(offset, offset + size));offset = Math.min(bytes.length, offset + size);
    } }), { headers: { "Content-Type": "text/event-stream" } }));
    const response = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(g.records.length, 1);assert.equal(g.server.snapshot().active, 0);
    assert.equal(g.server.snapshot().performance.by_route.messages.ttft_ms.samples, 1);
  }
});

test("Claude gateway applies configured body limits before upstream dispatch", async t => {
  const g = await gateway(t, async () => Response.json(message), { env: { CCDX_MAX_BODY_BYTES: "64" } });
  const response = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "x".repeat(128) }] });
  assert.equal(response.status, 413);await response.text();assert.equal(g.calls.length, 0);
});

test("HTTP 200 without a Claude terminal is failed, and truncation remains incomplete", async t => {
  const g = await gateway(t, async body => body.stream ? new Response('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
    { headers: { "Content-Type": "text/event-stream" } }) : Response.json({ ...message, stop_reason: "max_tokens" }));
  const truncated = await g.request();await truncated.text();assert.equal(g.server.snapshot().incomplete, 1);
  const disconnected = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
  assert.match(await disconnected.text(), /ccdx_gateway_error/);assert.equal(g.server.snapshot().failed, 1);
  assert.equal(g.server.snapshot().active, 0);
});

test("a Claude error event cannot become a completed reply after message_stop", async t => {
  const prefix = Buffer.from([
    { type: "message_start", message },
    { type: "error", error: { type: "overloaded_error", message: "Synthetic upstream failure" } },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  const bytes = Buffer.concat([prefix, Buffer.from(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`)]);
  const g = await gateway(t, async () => new Response(bytes, { headers: { "Content-Type": "text/event-stream" } }));
  const response = await g.request({ model: "claude-opus-5.5", messages: [], stream: true });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), prefix);
  assert.equal(g.server.snapshot().completed, 0);assert.equal(g.server.snapshot().failed, 1);
  assert.equal(g.server.snapshot().performance.by_route.messages.terminal_outcomes.by_origin.upstream_event.failed, 1);
});

test("browser requests and invalid local keys never reach the M365 provider", async t => {
  const g = await gateway(t, async () => Response.json(message));
  for (const [headers, status] of [[{ Origin: "http://evil.test" }, 403], [{ Authorization: "Bearer wrong" }, 401]]) {
    const response = await g.request(undefined, { headers });assert.equal(response.status, status);await response.text();
  }
  const invalidHost = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: g.server.port, path: "/v1/models", headers: { Host: "evil.test", "x-api-key": key } }, res => {
      res.resume();res.on("end", () => resolve(res.statusCode));
    });req.on("error", reject);req.end();
  });
  assert.equal(invalidHost, 403);
  assert.equal(g.calls.length, 0);assert.equal(g.records.length, 0);
  const models = await fetch(`http://127.0.0.1:${g.server.port}/v1/models?limit=1000`, { headers: { "x-api-key": key } });
  assert.deepEqual((await models.json()).data.map(x => x.id), ["claude-opus-5-5"]);
});

test("bounded Claude observation preserves UTF-8 and handles multiline events", () => {
  const events = [], observer = createMessagesObserver(value => events.push(value), 64);
  const bytes = Buffer.from('data: {"type":\ndata: "ping","text":"😀"}\n\n');
  for (const byte of bytes) observer.write(Uint8Array.of(byte));observer.finish();
  assert.deepEqual(events, [{ type: "ping", text: "😀" }]);
  assert.throws(() => createMessagesObserver(() => {}, 8).write(Buffer.from("data: "+"a".repeat(9))), /limit/);
});

test("App alias streaming changes only the model event across fragmented multiline SSE", async t => {
  const actual = "deepseek-v4.1-flash-1017", models = [{ id: actual, capabilities: { limits: { max_context_window_tokens: 456789 } } }], alias = claudeModelEntries(models, { desktopAliases: true })[0].name;
  const first = { type: "message_start", message: { ...message, model: actual, content: [], vendor: { untouched: true } } };
  const tail = 'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"测试 😀"}}\r\n\r\n'
    + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":9,"delta":{"type":"signature_delta","signature":"opaque-signature"}}\n\n'
    + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}\n\n'
    + 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const bytes = Buffer.from(': keep comment\r\nevent: message_start\r\nid: frame-1\r\ndata: {"type":"message_start",\r\ndata: "message":' + JSON.stringify(first.message) + '}\r\n\r\n' + tail);
  for (const size of [1, 7, 65536]) {
    let offset = 0;const calls = [];
    const g = await gateway(t, null, { desktopAliases: true, messagesSystemMode: "legacy", provider: { id: "api_test", configuredModels: true, models: () => models,
      client: { messages: async body => { calls.push(body);return new Response(new ReadableStream({ pull(controller) {
        if (offset === bytes.length) { controller.close();return; }
        controller.enqueue(bytes.subarray(offset, offset + size));offset = Math.min(bytes.length, offset + size);
      } }), { headers: { "Content-Type": "text/event-stream" } }); } } } });
    const response = await g.request({ model: alias, messages: [], stream: true });assert.equal(response.status, 200);
    const wire = await response.text();assert.ok(wire.endsWith(tail), "non-model frames, signatures and UTF-8 keep their bytes");
    assert.ok(wire.startsWith(': keep comment\r\nevent: message_start\r\nid: frame-1\r\n'));
    const observed = [], observer = createMessagesObserver(event => observed.push(event));observer.write(Buffer.from(wire));observer.finish();
    assert.deepEqual(observed[0], { ...first, message: { ...first.message, model: alias } });
    assert.equal(calls[0].model, actual);assert.equal(g.records[0].model, actual);assert.equal(g.server.snapshot().last_model, actual);
    assert.equal(g.server.snapshot().performance.recent_requests.at(-1).context.context_window_tokens, 456789);
    assert.equal(g.server.snapshot().completed, 1);
    const catalog = await fetch(`http://127.0.0.1:${g.server.port}/v1/models`, { headers: { "x-api-key": key } });
    assert.deepEqual((await catalog.json()).data, [{ id: alias, type: "model", display_name: actual }]);
  }
});

test("App aliases cover JSON and count_tokens while bounded framing rejects oversized comments", async t => {
  const actual = "qwen3.8-max", models = [{ id: actual, capability: { values: { context_window: 234567 } } }], alias = claudeModelEntries(models, { desktopAliases: true })[0].name, calls = [];
  const g = await gateway(t, null, { desktopAliases: true, messagesSystemMode: "legacy", provider: { id: "api_test", configuredModels: true, models: () => models, client: {
    messages: async (body, options) => { calls.push({ body, options });return Response.json(options.countTokens ? { input_tokens: 42 } : { ...message, model: actual }); },
  } } });
  assert.equal((await (await g.request({ model: alias, messages: [] })).json()).model, alias);
  const counts = await fetch(`http://127.0.0.1:${g.server.port}/v1/messages/count_tokens`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key }, body: JSON.stringify({ model: alias, messages: [] }) });
  assert.deepEqual(await counts.json(), { input_tokens: 42 });assert.ok(calls.every(call => call.body.model === actual));assert.equal(calls[1].options.countTokens, true);
  assert.equal(g.records.length, 1);assert.equal(g.records[0].model, actual);
  const recorded = g.server.snapshot().performance.recent_requests;
  assert.equal(recorded.length, 1);assert.equal(recorded[0].context.context_window_tokens, 234567);
  const observer = createMessagesObserver(() => {}, 64, alias);
  assert.throws(() => { for (let i = 0; i < 8; i++) observer.write(Buffer.from(": comment\n")); }, /limit/);
});

test("custom App system messages become ordered top-level text without changing conversation blocks", async t => {
  const calls = [], models = [{ id: "vendor-model" }], alias = claudeModelEntries(models, { desktopAliases: true })[0].name;
  const g = await gateway(t, null, { desktopAliases: true, messagesSystemMode: "legacy", provider: { id: "api_test", configuredModels: true, models: () => models,
    client: { messages: async body => { calls.push(body);return Response.json({ ...message, model: body.model }); } } } });
  const cache = { type: "text", text: "second", cache_control: { type: "ephemeral" } }, conversation = [{ role: "user", content: [{ type: "text", text: "request" }] }];
  const input = { model: alias, system: "original", messages: [{ role: "system", content: "first" }, { role: "system", content: [cache] }, ...conversation], max_tokens: 8 };
  assert.equal((await g.request(input)).status, 200);
  assert.deepEqual(calls[0].system, [{ type: "text", text: "original" }, { type: "text", text: "first" }, cache]);
  assert.deepEqual(calls[0].messages, conversation);assert.equal(calls[0].model, models[0].id);
  assert.equal((await g.request({ ...input, messages: [...conversation, { role: "system", content: "late" }] })).status, 200);
  assert.deepEqual(calls[1].messages, conversation);assert.deepEqual(calls[1].system, [{ type: "text", text: "original" }, { type: "text", text: "late" }]);
  assert.equal((await g.request({ ...input, messages: [{ role: "system", content: [{ type: "image" }] }, ...conversation] })).status, 400);
  assert.equal(calls.length, 2, "invalid system content fails before inference");
  const legacy = await gateway(t, async body => Response.json({ ...message, echoed_roles: body.messages.map(message => message.role) }));
  const reply = await legacy.request({ model: "claude-opus-5.5", messages: [{ role: "system", content: "legacy" }, ...conversation] });
  assert.deepEqual((await reply.json()).echoed_roles, ["system", "user"], "other gateway paths keep their existing behavior");
});

test("missing cache telemetry stays unknown rather than fabricating a zero hit rate", () => {
  const record = buildMessagesUsageRecord({ model: "claude-test", usage: { input_tokens: 10, output_tokens: 2 } });
  assert.equal(record.usage.total_tokens, 12);assert.equal(usageCacheHitRate(record.usage), null);
  assert.equal(buildMessagesUsageRecord({ usage: {} }), null);
});

test("Claude timeout and count_tokens preserve status facts; cancellation is an info notice", async t => {
  const logs = [];
  const g = await gateway(t, async (_body, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }), { env: { CCDX_UPSTREAM_TIMEOUT_MS: "30" }, log: (...args) => logs.push(args) });
  const timedOut = await g.request();assert.equal(timedOut.status, 504);await timedOut.text();
  const counts = await fetch(`http://127.0.0.1:${g.server.port}/v1/messages/count_tokens`, { method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key }, body: JSON.stringify({ model: "claude-opus-5.5", messages: [] }), signal: AbortSignal.timeout(3000) });
  assert.equal(counts.status, 504);await counts.text();assert.equal(g.server.snapshot().failed, 1);
  assert.ok(logs.every(([level, text]) => level === "warn" && text.includes("upstream_timeout")));
  const cancelled = await gateway(t, async (_body, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }), { log: (...args) => logs.push(args) });
  const controller = new AbortController();
  const pending = fetch(`http://127.0.0.1:${cancelled.server.port}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key },
    body: JSON.stringify({ model: "claude-opus-5.5", messages: [] }), signal: controller.signal });
  const deadline = Date.now() + 3000;
  while (!cancelled.calls.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(cancelled.calls.length, 1);controller.abort();await assert.rejects(pending, { name: "AbortError" });
  while (cancelled.server.snapshot().active && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(cancelled.server.snapshot().cancelled, 1);assert.equal(cancelled.server.snapshot().failed, 0);
  assert.equal(logs.at(-1)[0], "info");
  const recent = cancelled.server.snapshot().performance.recent_requests.at(-1);
  assert.equal(recent.http_status, 499);assert.equal(recent.origin, "client_disconnect");
  assert.equal(recent.outcome, "cancelled");assert.equal(recent.failed, false);
  assert.equal(cancelled.server.snapshot().performance.by_route.messages.zero_output_errors, 0);
  assert.equal(cancelled.server.snapshot().performance.by_route.messages.errors_with_output, 0);
});

test('capability waiting does not restart a count caller\'s upstream timeout budget',async t=>{
 const {setTimeout:wait}=await import('node:timers/promises');let continued=false;
 const g=await gateway(t,async(_body,options)=>{await wait(60,null,{signal:options.signal});continued=true;options.onUpstreamStart?.();await wait(60,null,{signal:options.signal});return Response.json({input_tokens:1});},{env:{CCDX_UPSTREAM_TIMEOUT_MS:'100'}});
 const r=await fetch(`http://127.0.0.1:${g.server.port}/v1/messages/count_tokens`,{method:'POST',headers:{'Content-Type':'application/json','x-api-key':key},body:JSON.stringify({model:'claude-opus-5.5',messages:[]}),signal:AbortSignal.timeout(3000)});
 assert.equal(r.status,504);await r.text();assert.equal(continued,true);assert.equal(g.server.snapshot().failed,0,'A count timeout is not a generation failure');
});

test("bare upstream JSON errors fail promptly instead of waiting for message_stop", () => {
  const seen = [], observer = createMessagesObserver(value => seen.push(value));
  assert.throws(() => observer.write(Buffer.from('{"error":{"type":"overloaded_error","message":"busy"}}\n')), /outside an SSE/);
  assert.equal(seen[0].type, "error");assert.equal(seen[0].error.type, "overloaded_error");
});

test('Messages output waits for checkpoint commit in JSON and SSE delivery', { timeout: 5000 }, async () => {
  const { Readable } = await import('node:stream'), { EventEmitter } = await import('node:events');
  const { createClaudeGatewayHandler } = await import('../src/claude-gateway.mjs');
  for (const stream of [false, true]) for (const failed of [false, true]) {
    let enter, finish, committed = false, delivered = '', released = false;
    const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise((resolve, reject) => { finish = failed ? () => reject(Error("Checkpoint denied")) : resolve; });
    const handler = createClaudeGatewayHandler({ apiKey: key, record() {}, validateConversation: async () => ({ async commit() { enter();await gate;committed = true;return true; }, release() { released = true; } }),
      provider: { id: 'm365', models: () => [], client: { messages: async () => stream ? new Response([
        { type: 'message_start', message: { ...message, content: [] } }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ALPHA' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }].map(value => `data: ${JSON.stringify(value)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } }) : Response.json({ ...message, content: [{ type: 'text', text: 'ALPHA' }] }) } } });
    const req = Readable.from([JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'synthetic' }], stream })]);
    req.method = 'POST';req.url = '/v1/messages';req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'x-api-key': key };req.socket = { remoteAddress: '127.0.0.1' };
    const res = new EventEmitter();res.headersSent = false;res.writableEnded = false;
    res.writeHead = () => { res.headersSent = true; };res.write = chunk => { if (String(chunk).includes("ALPHA")) assert.equal(committed, true);delivered += chunk;return true; };
    res.end = chunk => { if (chunk) { if (String(chunk).includes("ALPHA")) assert.equal(committed, true);delivered += chunk; }res.writableEnded = true;res.emit('finish'); };
    const pending = handler(req, res);await entered;assert.equal(delivered, '');finish();await pending;
    if (failed) assert.doesNotMatch(delivered, /ALPHA/);else assert.match(delivered, /ALPHA/);assert.equal(released, true);
  }
});

test("Claude gateway restores masked tokens inside tool_use input kept keys via restoreToolValue", async t => {
  const placeholder = "{{CCDX_" + "b".repeat(24) + "}}", restoredUrl = "https://private.internal/secret";
  let usedRestoreToolValue = 0;
  const privacy = {
    wrap: fn => fn,
    restoreToolValue: (_res, value) => { usedRestoreToolValue++;return JSON.parse(JSON.stringify(value).replaceAll(placeholder, restoredUrl)); },
    restoreResponse: (_res, value) => value,
  };
  const { MESSAGES_TOOL_GUARD } = await import("../src/messages-tool-schema.mjs");
  const payload = { ...message, content: [{ type: "tool_use", id: "tu_1", name: "fetch", input: { url: placeholder } }], stop_reason: "tool_use" };
  const g = await gateway(t, async () => {
    const response = Response.json(payload);
    Object.defineProperty(response, MESSAGES_TOOL_GUARD, { value: {
      validateMessage(raw, restore) {
        const parsed = JSON.parse(raw);
        const restored = restore(parsed.content[0].input);
        assert.equal(restored.url, restoredUrl);
        return parsed;
      },
    } });
    return response;
  }, { privacy });
  const response = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: false });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(usedRestoreToolValue, 1);
});

test("Claude gateway ignores trailing malformed bytes after message_stop without emitting error", async t => {
  const g = await gateway(t, async () => new Response([
    `data: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}`,
    "",
    `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}`,
    "",
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}`,
    "",
    `data: ${JSON.stringify({ type: "message_stop" })}`,
    "",
    "data: {trailing-unterminated",
  ].join("\n"), { headers: { "Content-Type": "text/event-stream" } }));
  const response = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: true });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"type":"message_stop"/);
  assert.doesNotMatch(body, /event: error/);
  assert.equal(g.server.snapshot().completed, 1);
  assert.equal(g.server.snapshot().failed, 0);
});

test("Messages observer fast-skips settled content_block_delta while preserving bytes, errors, escaped keys, and fatal UTF-8", () => {
  const seen = [];
  let settled = false;
  const observer = createMessagesObserver(event => {
    seen.push(event.type);
    if (event.type === "content_block_delta") settled = true;
  }, 8192, null, { canSkipDelta: () => settled });
  const wire = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-opus-5.5"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"first"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"second 中文 😀"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"third"},"\\u0074ype":"error","error":{"type":"api_error"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");
  const out = [...observer.write(Buffer.from(wire)), ...observer.finish()];
  assert.equal(Buffer.concat(out).toString("utf8"), wire);
  // First delta + escaped-key override (parsed as "error") observed; second plain delta skipped.
  assert.deepEqual(seen, ["message_start", "content_block_delta", "error", "message_delta", "message_stop"]);

  // Malformed JSON matching content_block_delta prefix still throws even when settled.
  const bad = createMessagesObserver(() => {}, 8192, null, { canSkipDelta: () => true });
  assert.throws(
    () => bad.write(Buffer.from('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"bad",}}\n\n')),
    /Invalid Claude stream event/,
  );

  // Invalid UTF-8 split across chunks and truncated UTF-8 at EOF still fail fatally.
  const utf8Split = createMessagesObserver(() => {});
  utf8Split.write(Buffer.from([0xc3]));
  assert.throws(() => utf8Split.write(Buffer.from([0x20])), TypeError);
  const utf8Eof = createMessagesObserver(() => {});
  utf8Eof.write(Buffer.from([0xe4, 0xb8]));
  assert.throws(() => utf8Eof.finish(), TypeError);
});

test("Claude gateway emits downstream SSE keepalives during silent reasoning without resetting stream_idle_timeout", async t => {
  // 1. Silent upstream eventually responds after keepalive frames are sent.
  let release;
  const g1 = await gateway(t, async () => new Response(new ReadableStream({
    start(controller) {
      release = () => {
        const wire = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "after-think" } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join("");
        controller.enqueue(Buffer.from(wire));
        controller.close();
      };
    },
  }), { headers: { "Content-Type": "text/event-stream" } }), { keepaliveIntervalMs: 25, env: { CCDX_STREAM_IDLE_TIMEOUT_MS: "400" } });
  const pending1 = g1.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "think" }], stream: true });
  await new Promise(resolve => setTimeout(resolve, 90));
  release();
  const res1 = await pending1;
  assert.equal(res1.status, 200);
  const body1 = await res1.text();
  assert.match(body1, /: ccdx keepalive\n\n/);
  assert.match(body1, /after-think/);
  assert.equal(g1.server.snapshot().completed, 1);

  // 2. Permanently silent upstream still triggers stream_idle_timeout despite keepalive frames.
  let aborted = false;
  const g2 = await gateway(t, async (_body, options) => new Response(new ReadableStream({
    start(controller) {
      options.signal.addEventListener("abort", () => {
        aborted = true;
        controller.error(options.signal.reason || Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    },
    cancel() { aborted = true; },
  }), { headers: { "Content-Type": "text/event-stream" } }), { keepaliveIntervalMs: 20, env: { CCDX_STREAM_IDLE_TIMEOUT_MS: "80" } });
  const res2 = await g2.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hang" }], stream: true });
  assert.equal(res2.status, 200);
  const body2 = await res2.text();
  assert.match(body2, /: ccdx keepalive\n\n/);
  assert.match(body2, /"code":"stream_idle_timeout"/);
  assert.equal(aborted, true);
  assert.equal(g2.server.snapshot().failed, 1);
});

test("Claude gateway cuts off the downstream wire after message_stop for valid errors, malformed JSON, and invalid UTF-8 across one-read and split-read", async t => {
  const validPrefix = Buffer.from([
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join(""));
  const suffixes = [
    ["valid_error", Buffer.from(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "late noise" } })}\n\n`)],
    ["malformed_json", Buffer.from("data: {malformed-after-stop\n\n")],
    ["invalid_utf8", Buffer.from([0xff, 0xfe, 0x0a, 0x0a])],
  ];
  for (const [label, suffix] of suffixes) {
    for (const split of [false, true]) {
      const g = await gateway(t, async () => {
        if (!split) {
          return new Response(Buffer.concat([validPrefix, suffix]), { headers: { "Content-Type": "text/event-stream" } });
        }
        const chunks = [validPrefix, suffix];
        return new Response(new ReadableStream({
          pull(controller) {
            if (!chunks.length) { controller.close(); return; }
            controller.enqueue(chunks.shift());
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      });
      // Drain full stream to EOF with the real Anthropic SDK consumer.
      const sdk = new Anthropic({ baseURL: `http://127.0.0.1:${g.server.port}`, ["api" + "Key"]: key, maxRetries: 0 });
      const rawStream = await sdk.messages.create({
        model: "claude-opus-5.5",
        max_tokens: 32,
        messages: [{ role: "user", content: `${label}-${split}` }],
        stream: true,
      });
      const events = [];
      for await (const event of rawStream) events.push(event);
      assert.equal(events.at(-1)?.type, "message_stop", `${label} (split=${split}) must end cleanly at message_stop`);
      assert.equal(events.some(event => event.type === "error"), false, `${label} (split=${split}) must not forward error after message_stop`);
      assert.equal(g.server.snapshot().completed, 1, `${label} (split=${split}) completed count`);
      assert.equal(g.server.snapshot().failed, 0, `${label} (split=${split}) failed count`);

      // Also verify SDK MessageStream.finalMessage() completes without throwing.
      const finalMessage = await sdk.messages.stream({
        model: "claude-opus-5.5",
        max_tokens: 32,
        messages: [{ role: "user", content: `${label}-final-${split}` }],
      }).finalMessage();
      assert.equal(finalMessage.content[0]?.text, "done");
      assert.equal(g.server.snapshot().completed, 2);
      assert.equal(g.server.snapshot().failed, 0);
    }
  }
});

test("Claude messages observer and gateway forward complete valid prefix frames before malformed UTF-8 in both one-read and split-read", async t => {
  const startFrame = Buffer.from(
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`,
  );
  const deltaFrame = Buffer.from(
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "prefix-中文" } })}\n\n`,
  );
  const badUtf8 = Buffer.from([0xff]);

  // 1. Direct observer test: single read attaches valid prefix frames to error.partialFrames.
  const singleSeen = [];
  const singleObserver = createMessagesObserver(event => singleSeen.push(event.type));
  let singleErr = null;
  try {
    singleObserver.write(Buffer.concat([startFrame, deltaFrame, badUtf8]));
  } catch (error) {
    singleErr = error;
  }
  assert.ok(singleErr instanceof TypeError, "invalid UTF-8 must throw fatal TypeError");
  assert.deepEqual(singleSeen, ["message_start", "content_block_delta"]);
  assert.equal(singleErr.partialFrames?.length, 2);
  assert.deepEqual(Buffer.concat(singleErr.partialFrames), Buffer.concat([startFrame, deltaFrame]));

  // 2. Direct observer test: split read returns prefix frames first, then throws TypeError on bad UTF-8.
  const splitSeen = [];
  const splitObserver = createMessagesObserver(event => splitSeen.push(event.type));
  const splitFrames = splitObserver.write(Buffer.concat([startFrame, deltaFrame]));
  assert.equal(splitFrames.length, 2);
  assert.deepEqual(Buffer.concat(splitFrames), Buffer.concat([startFrame, deltaFrame]));
  assert.throws(() => splitObserver.write(badUtf8), TypeError);
  assert.deepEqual(splitSeen, ["message_start", "content_block_delta"]);

  // 3. Full gateway HTTP response: both one-read and split-read deliver all valid prefix frames before error.
  for (const split of [false, true]) {
    const g = await gateway(t, async () => {
      if (!split) {
        return new Response(Buffer.concat([startFrame, deltaFrame, badUtf8]), { headers: { "Content-Type": "text/event-stream" } });
      }
      const chunks = [Buffer.concat([startFrame, deltaFrame]), badUtf8];
      return new Response(new ReadableStream({
        pull(controller) {
          if (!chunks.length) { controller.close(); return; }
          controller.enqueue(chunks.shift());
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    });
    const res = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    const startIdx = text.indexOf('"type":"message_start"');
    const deltaIdx = text.indexOf("prefix-中文");
    const errIdx = text.indexOf("event: error");
    assert.ok(startIdx >= 0, `split=${split}: message_start must reach client`);
    assert.ok(deltaIdx > startIdx, `split=${split}: valid prefix delta must reach client`);
    assert.ok(errIdx > deltaIdx, `split=${split}: error event must follow valid prefix frames`);
    assert.equal(g.server.snapshot().failed, 1);
  }
});

test("Claude gateway flushes preceding valid frames when a trailing malformed frame arrives in the same chunk", async t => {
  const sameChunk = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "preserved-before-error" } })}\n\n`,
    `data: {not-valid-json\n\n`,
  ].join("");
  const g = await gateway(t, async () => new Response(Buffer.from(sameChunk), { headers: { "Content-Type": "text/event-stream" } }));
  const res = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: true });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /preserved-before-error/);
  assert.match(text, /event: error/);
  assert.equal(g.server.snapshot().failed, 1);
});

test("Claude gateway surfaces transport diagnostics when provider errors carry transport details", async t => {
  const g = await gateway(t, async () => {
    const cause = Object.assign(new Error("socket reset"), { code: "ECONNRESET", syscall: "read" });
    throw Object.assign(new Error("Copilot Responses request failed"), {
      statusCode: 502,
      transport: { code: "ECONNRESET", phase: "read" },
      cause,
    });
  });
  const res = await g.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: false });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.code, "ccdx_api_network_unavailable");
  assert.equal(body.error.diagnostic.code, "ECONNRESET");
});

test("guarded Claude messages observer preserves valid prefix and earlier guard error when followed by malformed JSON", async () => {
  const { createGuardedMessagesObserver } = await import("../src/claude-messages-observer.mjs");
  const startFrame = Buffer.from(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`);
  const badToolFrame = Buffer.from(`event: content_block_start\ndata: ${JSON.stringify({
    type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "broken", input: {} },
  })}\n\n`);
  const corruptFrame = Buffer.from("data: {malformed-json\n\n");
  const seen = [];
  const guardError = Object.assign(new Error("Rejected tool input"), { code: "ccdx_tool_guard_rejected" });
  const guard = {
    frame(event, chunk) {
      if (event?.type === "content_block_start") throw guardError;
      return [{ event, chunk }];
    },
  };
  const observer = createGuardedMessagesObserver(event => seen.push(event), 1024 * 1024, "claude-opus-5.5", guard, null);
  let caught;
  try {
    observer.write(Buffer.concat([startFrame, badToolFrame, corruptFrame]));
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, guardError);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, "message_start");
  assert.equal(caught.partialFrames?.length, 1);
  assert.deepEqual(Buffer.concat(caught.partialFrames), startFrame);
});

test("guarded Claude messages observer preserves prefix and bare JSON error event without throwing Missing Claude stream frame", async () => {
  const { createGuardedMessagesObserver } = await import("../src/claude-messages-observer.mjs");
  const startFrame = Buffer.from(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message, content: [] } })}\n\n`);
  const bareError = Buffer.from(`${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Upstream overloaded" } })}\n`);
  const seen = [];
  const guard = {
    frame(event, chunk) {
      return [{ event, chunk }];
    },
  };
  const observer = createGuardedMessagesObserver(event => seen.push(event), 1024 * 1024, "claude-opus-5.5", guard, null);
  let caught;
  try {
    observer.write(Buffer.concat([startFrame, bareError]));
  } catch (error) {
    caught = error;
  }
  assert.match(caught?.message || "", /JSON error outside an SSE data frame/);
  assert.deepEqual(seen.map(event => event.type), ["message_start", "error"]);
  assert.equal(seen[1].error?.type, "overloaded_error");
  assert.equal(caught.partialFrames?.length, 1);
  assert.deepEqual(Buffer.concat(caught.partialFrames), startFrame);
});

test("Claude gateway synthesizes valid Anthropic JSON error when an upstream HTTP error body times out", async t => {
  let cancelled = false;
  const f = await gateway(t, async () => new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": "12",
      "anthropic-ratelimit-requests-remaining": "0",
    },
  }), { upstreamErrorBodyTimeoutMs: 30 });
  const res = await f.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hello" }], max_tokens: 32, stream: false });
  assert.equal(res.status, 429);
  assert.match(res.headers.get("content-type") || "", /^application\/json/i);
  assert.equal(res.headers.get("retry-after"), "12");
  assert.equal(res.headers.get("anthropic-ratelimit-requests-remaining"), "0");
  const body = await res.json();
  assert.equal(body.type, "error");
  assert.equal(body.error.type, "rate_limit_error");
  assert.equal(body.error.code, "ccdx_upstream_error_body_timeout");
  assert.equal(cancelled, true);
});

test("Claude gateway aligns default admission budget with runtime config and emits Retry-After on local 503", async t => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-admission-home-"));
  t.after(() => fs.rmSync(cleanHome, { recursive: true, force: true }));
  const cleanEnv = { ...process.env };
  delete cleanEnv.XDG_CONFIG_HOME;
  delete cleanEnv.CCDX_MAX_INFLIGHT_BODY_BYTES;
  delete cleanEnv.CCDX_MAX_QUEUED_REQUESTS;
  delete cleanEnv.CCDX_REQUEST_QUEUE_TIMEOUT_MS;

  const defaultServer = await gateway(t, async () => Response.json(message), { home: cleanHome, env: cleanEnv });
  assert.equal(defaultServer.server.snapshot().admission.maxBytes, 32 * 1024 * 1024);

  const settingsDir = path.join(cleanHome, ".config", "codex-copilot-dx");
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(path.join(settingsDir, "config.json"), JSON.stringify({ inflight_body_limit_mib: 64 }));
  const configuredServer = await gateway(t, async () => Response.json(message), { home: cleanHome, env: cleanEnv });
  assert.equal(configuredServer.server.snapshot().admission.maxBytes, 64 * 1024 * 1024);

  let releaseUpstream;
  const inUpstream = new Promise(resolve => { releaseUpstream = resolve; });
  let releaseGate;
  const upstreamBlock = new Promise(resolve => { releaseGate = resolve; });
  const envServer = await gateway(t, async () => {
    releaseUpstream();
    await upstreamBlock;
    return Response.json(message);
  }, {
    home: cleanHome,
    env: {
      ...cleanEnv,
      CCDX_MAX_INFLIGHT_BODY_BYTES: "4096",
      CCDX_MAX_QUEUED_REQUESTS: "1",
      CCDX_REQUEST_QUEUE_TIMEOUT_MS: "25",
    },
  });
  assert.equal(envServer.server.snapshot().admission.maxBytes, 4096);

  const payload = { model: "claude-opus-5.5", messages: [{ role: "user", content: "x".repeat(3000) }], max_tokens: 16, stream: false };
  const firstReq = envServer.request(payload);
  await inUpstream;
  const secondReq = envServer.request(payload);
  await new Promise(resolve => setTimeout(resolve, 5));
  const thirdRes = await envServer.request(payload);
  assert.equal(thirdRes.status, 503);
  assert.equal(thirdRes.headers.get("retry-after"), "1");
  const thirdBody = await thirdRes.json();
  assert.equal(thirdBody.error.type, "overloaded_error");
  assert.equal(thirdBody.error.code, "ccdx_request_queue_full");

  const secondRes = await secondReq;
  assert.equal(secondRes.status, 503);
  assert.equal(secondRes.headers.get("retry-after"), "1");
  const secondBody = await secondRes.json();
  assert.equal(secondBody.error.type, "overloaded_error");
  assert.equal(secondBody.error.code, "ccdx_request_admission_timeout");

  releaseGate();
  const firstRes = await firstReq;
  assert.equal(firstRes.status, 200);
});

test("Claude gateway preserves requested model and stream mode in telemetry when rejected before dispatch", async t => {
  const perf = createStreamPerformanceMetrics({ routeNames: ["messages"] });
  const f = await gateway(t, async () => Response.json(message), {
    performance: perf,
    resolveRequest() {
      throw Object.assign(new Error("Source temporarily unavailable"), { statusCode: 503, code: "ccdx_client_source_disabled", retryAfterMs: 2000 });
    },
  });
  const res = await f.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], max_tokens: 16, stream: true });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "2");
  const snap = perf.snapshot();
  assert.equal(snap.recent_requests.length, 1);
  assert.equal(snap.recent_requests[0].model, "claude-opus-5.5");
  assert.equal(snap.recent_requests[0].http_status, 503);
  assert.equal(snap.recent_requests[0].outcome, "failed");
});

test("Claude gateway synthesizes structured Anthropic JSON error for immediate empty 429 and 503 upstream replies", async t => {
  for (const [status, rawBody, expectedType] of [
    [429, "", "rate_limit_error"],
    [503, "   \n  ", "overloaded_error"],
  ]) {
    const f = await gateway(t, async () => new Response(rawBody, {
      status,
      headers: { "Retry-After": "9", "anthropic-ratelimit-requests-remaining": "0" },
    }));
    const res = await f.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hello" }], max_tokens: 16, stream: false });
    assert.equal(res.status, status);
    assert.match(res.headers.get("content-type") || "", /^application\/json/i);
    assert.equal(res.headers.get("retry-after"), "9");
    assert.equal(res.headers.get("anthropic-ratelimit-requests-remaining"), "0");
    const body = await res.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.type, expectedType);
    assert.equal(body.error.code, "ccdx_upstream_empty_error_body");
    assert.match(body.error.message, new RegExp(`HTTP ${status}`));
  }
});

test("Claude gateway preserves stalled error-body timeout marker from M365 and releases admission on error headers", async t => {
  const { createM365Provider } = await import("../src/providers/m365.mjs");
  const { createClaudeHealthProbes } = await import("../src/providers/claude-health-probes.mjs");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-m365-timeout-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const catalog = { data: [{ id: "claude-opus-5.5", publisher: "Anthropic", supported_endpoints: ["/v1/messages"] }] };
  let activeBytesDuringStalledBody = -1;
  let gatewayRef = null;
  let cancelled = false;
  const m365 = createM365Provider({
    home,
    persist: false,
    auth: {
      getToken: async () => ({ token: "tok_test", account: { id: "a", tenant: "t", login: "u@e.test" }, expiresAt: Date.now() + 3600_000 }),
      snapshot: () => ({ token_cached: true, reason: null }),
      reset() {},
    },
    fetchImpl: async (_url, init) => {
      if (init.method === "GET") return Response.json(catalog);
      return new Response(new ReadableStream({
        pull() {
          activeBytesDuringStalledBody = gatewayRef.server.snapshot().admission.activeBytes;
          return new Promise(() => {});
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { status: 429, headers: { "Retry-After": "15" } });
    },
  });
  t.after(() => m365.close());
  await m365.refresh();

  gatewayRef = await gateway(t, () => {}, {
    provider: { id: "m365", models: () => m365.catalog(), client: m365.client },
    upstreamErrorBodyTimeoutMs: 30,
  });
  const res = await gatewayRef.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hello" }], max_tokens: 16, stream: false });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "15");
  assert.equal(activeBytesDuringStalledBody, 0);
  assert.equal(cancelled, true);
  const body = await res.json();
  assert.equal(body.error.type, "rate_limit_error");
  assert.equal(body.error.code, "ccdx_upstream_error_body_timeout");

  // Health probe wrapper also preserves timeout provenance into Claude gateway synthesis.
  const probes = createClaudeHealthProbes();
  const probeGateway = await gateway(t, async (_body, options) => probes.run({
    url: "https://example.test/v1/messages",
    headers: {},
    bodyText: "{}",
    maxResponseBytes: 8192,
    errorBodyTimeoutMs: options.errorBodyTimeoutMs,
    signal: options.signal,
    record() {},
  }, async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), {
    status: 503,
    headers: { "Retry-After": "6" },
  })), { upstreamErrorBodyTimeoutMs: 30 });
  const probeRes = await probeGateway.request({ model: "claude-opus-5.5", messages: [{ role: "user", content: "." }], max_tokens: 1, stream: false });
  assert.equal(probeRes.status, 503);
  assert.equal(probeRes.headers.get("retry-after"), "6");
  const probeBody = await probeRes.json();
  assert.equal(probeBody.error.type, "overloaded_error");
  assert.equal(probeBody.error.code, "ccdx_upstream_error_body_timeout");
});

test("Claude gateway releases request admission before Copilot 429 pre-read and preserves empty 503 diagnostic code across both bridges", async t => {
  const { createGithubProvider } = await import("../src/providers/github.mjs");
  const { admittedSource } = await import("../src/source-admission.mjs");
  const { SOURCE_HTTP_CLIENT } = await import("../src/source-response.mjs");
  const { sourceTransport } = await import("../src/source-transport.mjs");

  for (const [label, modelId, endpoints] of [
    ["chat", "claude-opus-5.5", ["/chat/completions"]],
    ["responses", "mai-code-2.1", ["/responses"]],
  ]) {
    let clock = 1_000_000;
    const scheduler = createSourceAdmission({ initialLimit: 1, now: () => clock });
    t.after(() => scheduler.close());
    let mode = "stalled-429";
    let gatewayRef = null;
    let activeBytesAtFirstPull = -1;
    let cancelled = false;

    const sendUpstream = async () => {
      if (mode === "stalled-429") {
        return new Response(new ReadableStream({
          pull() {
            if (activeBytesAtFirstPull === -1) activeBytesAtFirstPull = gatewayRef.server.snapshot().admission.activeBytes;
            return new Promise(() => {});
          },
          cancel() { cancelled = true; },
        }, { highWaterMark: 0 }), { status: 429, headers: { "Retry-After": "13" } });
      }
      return new Response("", { status: 503, headers: { "Retry-After": "7" } });
    };

    const rawClient = {
      [SOURCE_HTTP_CLIENT]: true,
      getCachedModelEndpoints: () => endpoints,
      chatCompletions(body, options = {}) {
        return sourceTransport(options, { send: sendUpstream, args: [], model: body.model, stream: body.stream === true, observe: false });
      },
      responses(body, options = {}) {
        return sourceTransport(options, { send: sendUpstream, args: [], model: body.model, stream: body.stream === true, observe: false });
      },
    };
    const registry = { models: [{ id: modelId, supported_endpoints: endpoints }] };
    const github = admittedSource(createGithubProvider({ client: rawClient, registry, profileId: `acct-${label}` }), scheduler);
    gatewayRef = await gateway(t, () => {}, {
      provider: { id: "github", models: () => [{ id: modelId }], client: github.client },
      upstreamErrorBodyTimeoutMs: 30,
    });

    const stalledRes = await gatewayRef.request({ model: modelId, messages: [{ role: "user", content: "hello" }], max_tokens: 16, stream: false });
    assert.equal(stalledRes.status, 429, label);
    assert.equal(stalledRes.headers.get("retry-after"), "13", label);
    assert.equal(activeBytesAtFirstPull, 0, `${label}: admission bytes must be released before 429 pre-read pulls the body`);
    assert.equal(cancelled, true, label);
    const stalledBody = await stalledRes.json();
    assert.equal(stalledBody.error.type, "rate_limit_error", label);
    assert.equal(stalledBody.error.code, "ccdx_upstream_error_body_timeout", label);
    assert.equal(scheduler.snapshot()[0].active, 0, label);

    clock += 20_000;
    mode = "empty-503";
    const emptyRes = await gatewayRef.request({ model: modelId, messages: [{ role: "user", content: "hello" }], max_tokens: 16, stream: false });
    assert.equal(emptyRes.status, 503, label);
    assert.equal(emptyRes.headers.get("retry-after"), "7", label);
    const emptyBody = await emptyRes.json();
    assert.equal(emptyBody.error.type, "overloaded_error", label);
    assert.equal(emptyBody.error.code, "ccdx_upstream_empty_error_body", label);
    assert.equal(scheduler.snapshot()[0].active, 0, label);
  }
});

test("Claude gateway attributes early returns, avoids synthetic connections/unknown providers, and preserves Claude model aliases", async () => {
  const { Readable } = await import("node:stream");
  const { createClaudeGatewayHandler } = await import("../src/claude-gateway.mjs");
  const { runWithRequestContext } = await import("../src/request-context.mjs");

  const performance = createStreamPerformanceMetrics({ routeNames: ["messages"] });
  const handler = createClaudeGatewayHandler({
    apiKey: key,
    performance,
    provider: { id: "connections", configuredModels: true, models: () => { throw Object.assign(new Error("catalog down"), { code: "ccdx_catalog_unavailable" }); } },
    resolveRequest(body) {
      if (body.model === "ccdx/claude-compatible-12345" || body.model === "mythos-ccdx-98765" || body.model === "ccdx-42.anthropic.claude-opus-4-6" || body.model === "sk-secret-value") {
        throw Object.assign(new Error("Model not selected"), {
          statusCode: 400,
          code: "ccdx_api_model_unavailable",
          jsonBody: { error: { reason: "ccdx_model_not_selected" } },
        });
      }
      throw Object.assign(new Error("Source paused"), { statusCode: 503, code: "ccdx_client_source_disabled" });
    },
  });

  const invoke = async ({ url = "/v1/messages", method = "POST", headers = {}, body = null, remoteAddress = "127.0.0.1", context = {} } = {}) => {
    const req = Readable.from(body === null ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
    Object.assign(req, {
      url,
      method,
      headers: { host: "127.0.0.1:2026", authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
      socket: { remoteAddress },
    });
    let statusCode = 0, payload = "";
    const res = {
      statusCode: 0, headersSent: false, writableEnded: false, destroyed: false,
      setHeader() {},
      writeHead(code) { statusCode = code; this.statusCode = code; this.headersSent = true; },
      end(chunk = "") { payload += chunk; this.writableEnded = true; },
      on() {}, off() {}, once() {},
    };
    await runWithRequestContext(context, () => handler(req, res));
    return { statusCode, body: payload ? JSON.parse(payload) : null, context };
  };

  for (const [label, opts, expectedStatus, expectedApp] of [
    ["403 origin", { headers: { origin: "https://evil.example" } }, 403, "claude"],
    ["401 auth", { headers: { authorization: "Bearer wrong" } }, 401, "claude"],
    ["400 bad path", { url: "http://[::1" }, 400, "claude"],
    ["503 models", { url: "/v1/models", method: "GET", context: { verifiedApplication: "claude_app" } }, 503, "claude_app"],
    ["404 not found", { url: "/v1/unknown", context: { verifiedApplication: "claude_code" } }, 404, "claude_code"],
    ["405 method", { method: "GET" }, 405, "claude"],
    ["415 media type", { headers: { "content-type": "text/plain" }, context: { verifiedApplication: "claude_app" } }, 415, "claude_app"],
  ]) {
    const res = await invoke(opts);
    assert.equal(res.statusCode, expectedStatus, label);
    assert.equal(res.context.application, expectedApp, label);
    assert.equal(res.context.provider, undefined, label);
  }

  for (const [model, expectedModel] of [
    ["ccdx/claude-compatible-12345", "ccdx/claude-compatible-12345"],
    ["mythos-ccdx-98765", "mythos-ccdx-98765"],
    ["ccdx-42.anthropic.claude-opus-4-6", "ccdx-42.anthropic.claude-opus-4-6"],
    ["sk-secret-value", "other"],
  ]) {
    const ctx = { verifiedApplication: "claude_app" };
    const res = await invoke({ body: { model, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, context: ctx });
    assert.equal(res.statusCode, 400, model);
    assert.equal(ctx.application, "claude_app", model);
    assert.equal(ctx.provider, undefined, model);
    const recent = performance.snapshot().recent_requests.at(-1);
    assert.equal(recent.application, "claude_app", model);
    assert.equal(recent.model, expectedModel, model);
    assert.equal(recent.provider, undefined, model);
  }

  const paused = await invoke({ body: { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, context: { verifiedApplication: "claude_app" } });
  assert.equal(paused.statusCode, 503);
  assert.equal(paused.context.provider, undefined);

  const byProvider = performance.snapshot().by_route.messages.by_provider;
  assert.equal(byProvider.connections, undefined);
  assert.equal(byProvider.unknown, undefined);
});
