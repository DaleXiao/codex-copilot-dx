import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProviderRuntime } from "../src/provider-runtime.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import { readClientGatewayKeys } from "../src/client-gateway-keys.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { parse } from "smol-toml";
import { createProfileModelRuntime } from "../src/profile-model-runtime.mjs";
import { copilotResponsesMessages } from "../src/copilot-messages-responses.mjs";
import { copilotMessages } from "../src/copilot-messages.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";
import { claudeClientPaths } from "../src/claude-client-config.mjs";
import { markUpstreamHeaders, markUpstreamStarted } from "../src/stream-performance.mjs";

process.env.CCDX_DISABLE_USAGE = "1";
test("Claude App can opt in to Copilot Chat models and continue a streamed tool call", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-copilot-")), env = { CCDX_M365: "0" };
  const calls = [], model = "gemini-chat", tool = { name: "lookup", input_schema: { type: "object" } };
  const frame = value => "data: " + JSON.stringify(value) + "\n\n";
  const runtime = createProviderRuntime({ home, env, githubRegistry: { models: { data: [
    { id: model, supported_endpoints: ["/chat/completions"], capabilities: { supports: { tools: true, reasoning: true } } },
    { id: "gpt-responses", supported_endpoints: ["/responses"] },
  ] } }, githubClient: {
    async chatCompletions(body) {
      calls.push(body);
      if (!body.stream) return Response.json({ id: "chat-done", choices: [{ finish_reason: "stop", message: { content: "done" } }] });
      return new Response([
        frame({ id: "chat-tool", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: '{"key":' } }] } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"value"}' } }] }, finish_reason: "tool_calls" }] }),
        frame({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10 } }),
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    },
  }, inspectDesktop: async () => false, configureClaude: () => ({ app: "configured" }), restoreClaude: () => ({ preserved: 0 }) });
  const handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const manage = async body => {
    const response = await fetch(base + "/_ccdx/ui/connections", { method: "POST",
      headers: { "X-CCDX-Dashboard": "1", "Content-Type": "application/json", Origin: base }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const access = allowed => manage({ operation: "source_access", id: "github", allowed });
  assert.equal((await access(["codex", "claude_code"])).status, 400);
  const grant = await access(["codex", "claude_app"]);
  assert.equal(grant.status, 200);
  const app = grant.body.clients.find(value => value.id === "claude_app");
  assert.equal(app.allowed.includes("github"), true);
  assert.notEqual(app.source, "github");
  const configured = await manage({ operation: "client", id: "claude_app", source: "github", allowed: app.allowed, enabled: true,
    deployments: [{ source: "github", model }], default_model: null });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const keys = readClientGatewayKeys({ home, env });
  const headers = client => ({ "x-api-key": keys[client], "Content-Type": "application/json" });
  const listing = await fetch(base + "/anthropic/v1/models", { headers: headers("claude_app") });
  assert.equal(listing.status, 200);
  const catalog = await listing.json();
  assert.equal(catalog.data.length, 1);
  const publicId = catalog.data[0].id;
  const post = (body, client = "claude_app") => fetch(base + "/anthropic/v1/messages", {
    method: "POST", headers: headers(client), body: JSON.stringify({ model: publicId, max_tokens: 32, tools: [tool], ...body }),
  });
  const first = { role: "user", content: "Look up a value." };
  const stream = await post({ messages: [first], stream: true });
  assert.equal(stream.status, 200);
  const events = (await stream.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.equal(events.at(-1).type, "message_stop");
  assert.deepEqual(events.find(event => event.type === "content_block_start").content_block,
    { type: "tool_use", id: "call_1", name: "lookup", input: {} });
  assert.equal(events.find(event => event.delta?.type === "input_json_delta").delta.partial_json, '{"key":"value"}');
  assert.equal(events.find(event => event.type === "message_delta").usage.output_tokens, 10);
  const reply = await post({ messages: [first,
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "lookup", input: { key: "value" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "found" }] },
  ] });
  assert.equal(reply.status, 200);
  assert.deepEqual((await reply.json()).content, [{ type: "text", text: "done" }]);
  assert.equal(calls[1].model, model);
  assert.deepEqual(calls[1].messages.at(-1), { role: "tool", tool_call_id: "call_1", content: "found" });
  assert.equal((await post({ messages: [first] }, "claude_code")).status, 503);
  assert.equal((await access(["codex"])).status, 200);
  assert.equal((await post({ messages: [first] })).status, 503);
  assert.equal(calls.length, 2);
});

test("Claude App uses native Copilot Responses for MAI, replays a parallel image result, and refuses broken batches", t => verifyClaudeMaiResponses(t, "mai-code-2-flash"));
const maiEfforts = ["low", "medium", "high", "xhigh", "max"];
test("Claude App lists avocet reasoning levels and continues its parallel tool calls", t => verifyClaudeMaiResponses(t, "avocet", maiEfforts));
test("Claude App uses the advertised MAI Code 2.1 Early Access reasoning levels", t => verifyClaudeMaiResponses(t, "mai-code-2.1", maiEfforts));
test("Claude App automatically bridges a new Copilot MAI family under an unfamiliar model ID", t => verifyClaudeMaiResponses(t, "unfamiliar-build", maiEfforts, "mai-code-next"));

async function verifyClaudeMaiResponses(t, id, efforts = [], family) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-mai-claude-")), env = { CCDX_M365: "0" };
  const paths = claudeClientPaths({ home, env });
  fs.mkdirSync(path.dirname(paths.normal), { recursive: true });
  const calls = [], frame = value => "data: " + JSON.stringify(value) + "\n\n";
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } };
  const nativeImage = { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=", detail: "auto" };
  const first = { type: "function_call", id: "fc_a", call_id: "call_a", name: "lookup", arguments: '{"key":"a"}' };
  const second = { type: "function_call", id: "fc_b", call_id: "call_b", name: "lookup", arguments: '{"key":"b"}' };
  const modelReply = { type: "message", id: "out", role: "assistant", content: [{ type: "output_text", text: "done" }] };
  let terminal = "completed", completed = true;
  const nativeProfile = "claude-opus-4-7";
  const runtime = createProviderRuntime({ home, env, inspectAppContract: async () => ({ status: "verified", app_version: "19.39161.4",
    fields: {}, profiles: [{ model: nativeProfile, efforts: maiEfforts }], fingerprint: "fixture" }), githubRegistry: { models: { data: [
    { id, supported_endpoints: ["/responses", "ws:/responses"], capabilities: { family, supports: { vision: true, tools: true, parallel_tool_calls: true, reasoning_effort: efforts } } },
    { id: "gpt-responses", supported_endpoints: ["/responses"] },
  ] } }, githubClient: {
    chatCompletions: () => assert.fail("MAI must not fall back to Chat Completions"),
    responses: async body => {
      calls.push(body);
      if (body.input[0]?.content?.[0]?.text === ".") {
        return Response.json({ id: "resp_probe", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0 } });
      }
      const tools = !body.input.some(item => item.type === "function_call_output");
      const final = { id: "resp_test", status: terminal, output: tools ? [first, { ...second, arguments: "" }] : [modelReply],
        ...(terminal === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        usage: { input_tokens: 40, output_tokens: 7, input_tokens_details: { cached_tokens: 6 } } };
      if (!body.stream) return Response.json(final);
      const frames = tools ? [
        { type: "response.output_item.added", output_index: 0, item: first },
        { type: "response.function_call_arguments.done", item_id: second.id, arguments: "" },
        { type: "response.function_call_arguments.delta", item_id: second.id, delta: '{"key":"b"}' },
      ] : [
        { type: "response.output_text.delta", item_id: modelReply.id, output_index: 0, content_index: 0, delta: "done" },
      ];
      if (completed) frames.push({ type: "response." + terminal, response: final });
      return new Response(frames.map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  }, inspectDesktop: async () => false });
  const handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/anthropic`;
  const grant = await runtime.manageConnections({ operation: "source_access", id: "github", allowed: ["codex", "claude_app"] });
  const app = grant.clients.find(client => client.id === "claude_app");
  assert.equal(app.model_plan.support.app, true);
  assert.equal(app.model_plan.available.find(model => model.id === id)?.effort_control, efforts.length ? "native" : "unsupported");
  await runtime.manageConnections({ operation: "client", id: "claude_app", source: "github", enabled: true, allowed: app.allowed,
    deployments: [{ source: "github", model: id }] });
  const credentials = readClientGatewayKeys({ home, env });
  const headers = { "x-api-key": credentials.claude_app, "Content-Type": "application/json" };
  const catalog = await (await fetch(base + "/v1/models", { headers })).json();
  assert.equal(catalog.data.length, 1);
  assert.equal(catalog.data[0].behaves_as, efforts.length ? nativeProfile : undefined);
  assert.equal(catalog.data[0].max_effort_level, efforts.at(-1));
  const profile = JSON.parse(fs.readFileSync(paths.profile, "utf8"));
  const [desktop] = JSON.parse(profile.inferenceModels);
  assert.equal(desktop.behavesAs, catalog.data[0].behaves_as);
  assert.equal(desktop.maxEffort, catalog.data[0].max_effort_level);
  const health = await fetch(base + "/v1/messages", { method: "POST", headers, body: JSON.stringify({
    model: catalog.data[0].id, max_tokens: 1, messages: [{ role: "user", content: "." }],
  }) });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).stop_reason, "end_turn");
  const healthRequest = calls.shift();
  assert.equal(healthRequest.max_output_tokens, 16);
  assert.equal(healthRequest.reasoning, undefined);
  const post = (body, suffix = "") => fetch(base + "/v1/messages" + suffix, { method: "POST", headers,
    body: JSON.stringify({ model: catalog.data[0].id, max_tokens: 40, stream: true,
      tools: [{ name: "lookup", input_schema: { type: "object" } }], ...body }),
  });
  const readEvents = async response => (await response.text()).split("\n").filter(value => value.startsWith("data: ")).map(value => JSON.parse(value.slice(6)));
  const user = { role: "user", content: [{ type: "text", text: "look up both" }, image] };
  const announced = await readEvents(await post({ messages: [user], tool_choice: { type: "any" },
    thinking: { type: "adaptive" }, output_config: { effort: "high" } }));
  assert.deepEqual(announced.filter(event => event.type === "content_block_start").map(event => event.content_block.id), ["call_a", "call_b"]);
  assert.equal(announced.find(event => event.index === 1 && event.type === "content_block_delta").delta.partial_json, '{"key":"b"}');
  assert.equal(announced.at(-1).type, "message_stop");
  assert.equal(calls[0].model, id);
  assert.equal(calls[0].max_output_tokens, 40);
  assert.equal(calls[0].store, false);
  assert.equal(calls[0].parallel_tool_calls, true);
  assert.deepEqual(calls[0].reasoning, efforts.length ? { effort: "high" } : undefined);
  assert.deepEqual(calls[0].input[0].content[1], nativeImage);
  if (efforts.length) {
    const invalid = await post({ messages: [user], output_config: { effort: "minimal" } });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "ccdx_api_effort_unavailable");
  }
  const assistant = { role: "assistant", content: [first, second].map((call, index) => ({ type: "tool_use", id: call.call_id,
    name: call.name, input: { key: index ? "b" : "a" } })) };
  const resultB = { type: "tool_result", tool_use_id: "call_b", content: [image] };
  const resultA = { type: "tool_result", tool_use_id: "call_a", content: "not found", is_error: true };
  for (const bad of [[resultB], [resultB, resultB], [{ ...resultA, tool_use_id: "unknown" }, resultB]]) {
    assert.equal((await post({ messages: [user, assistant, { role: "user", content: bad }] })).status, 400);
  }
  assert.equal(calls.length, 1, "Invalid batches are rejected before reaching Copilot");
  assert.equal((await post({ messages: [user], stream: false }, "/count_tokens")).status, 404);
  assert.equal(calls.length, 1, "Unsupported exact token counting must not send inference");
  const followup = { messages: [user, assistant, { role: "user", content: [resultB, resultA] }] };
  const reply = await post({ ...followup, stream: false }).then(response => response.json());
  assert.deepEqual(reply.content, [{ type: "text", text: "done" }]);
  assert.deepEqual(reply.usage, { input_tokens: 34, output_tokens: 7, cache_read_input_tokens: 6 });
  assert.equal(calls[1].reasoning, undefined, "An omitted effort keeps the upstream default");
  assert.deepEqual(calls[1].input.slice(-4), [
    { type: "function_call", call_id: "call_a", name: "lookup", arguments: '{"key":"a"}' },
    { type: "function_call", call_id: "call_b", name: "lookup", arguments: '{"key":"b"}' },
    { type: "function_call_output", call_id: "call_b", output: [nativeImage] },
    { type: "function_call_output", call_id: "call_a", output: [{ type: "input_text", text: "Tool reported an error." }, { type: "input_text", text: "not found" }] },
  ]);
  terminal = "incomplete";
  const incomplete = await readEvents(await post({ messages: [user] }));
  assert.equal(incomplete.find(event => event.type === "message_delta").delta.stop_reason, "max_tokens");
  assert.ok(incomplete.every(event => event.content_block?.type !== "tool_use"));
  completed = false;
  const truncated = await readEvents(await post(followup));
  assert.equal(truncated.at(-1).type, "error");
  assert.ok(truncated.every(event => event.type !== "message_stop"));
}

test("Claude MAI replays encrypted reasoning before its tool call through Messages", async () => {
  const model = "mai-code-2.1", calls = [];
  const reasoning = { type: "reasoning", id: "rs_tool", summary: [], encrypted_content: "synthetic-provider-ciphertext" };
  const nextReasoning = { ...reasoning, id: "rs_reply" };
  const tool = { type: "function_call", id: "fc_tool", call_id: "call_tool", name: "lookup", arguments: '{"query":"fixture"}' };
  const message = { type: "message", id: "msg_reply", role: "assistant", content: [{ type: "output_text", text: "done" }] };
  const frame = event => `data: ${JSON.stringify(event)}\n\n`;
  const client = { async responses(body) {
    calls.push(body);
    if (!body.stream) return Response.json({ status: "completed", output: [nextReasoning, message] });
    if (body.input.some(item => item.type === "function_call_output")) return new Response([
      frame({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: nextReasoning.id } }),
      frame({ type: "response.output_text.delta", output_index: 1, item_id: message.id, content_index: 0, delta: "done" }),
      frame({ type: "response.completed", response: { status: "completed", output: [nextReasoning, message] } }),
    ].join(""));
    return new Response([
      frame({ type: "response.output_item.added", output_index: 0, item: { ...reasoning, encrypted_content: undefined } }),
      frame({ type: "response.output_item.done", output_index: 0, item: { ...reasoning, encrypted_content: "synthetic-intermediate-state" } }),
      frame({ type: "response.completed", response: { status: "completed", output: [reasoning, tool] } }),
    ].join(""));
  } };
  const user = { role: "user", content: "synthetic request" };
  const request = { model, max_tokens: 80, thinking: { type: "adaptive" }, output_config: { effort: "max" },
    tools: [{ name: "lookup", input_schema: { type: "object" } }] };
  const post = (body, options = {}) => copilotResponsesMessages(client, { ...request, ...body }, { reasoningEfforts: ["max"], ...options });
  const first = await post({ messages: [user], stream: true });
  const events = (await first.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  const starts = events.filter(event => event.type === "content_block_start").map(event => event.content_block);
  assert.deepEqual(starts.map(block => block.type), ["redacted_thinking", "tool_use"]);
  assert.ok(starts[0].data);
  assert.equal(events.at(-1).type, "message_stop");
  const followup = [user,
    { role: "assistant", content: [starts[0], { ...starts[1], input: { query: "fixture" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_tool", content: "synthetic result" }] }];
  const reply = await (await post({ messages: followup })).json();
  assert.deepEqual(reply.content.map(block => block.type), ["redacted_thinking", "text"]);
  assert.deepEqual(calls[1].input.slice(-3), [reasoning,
    { type: "function_call", call_id: "call_tool", name: "lookup", arguments: tool.arguments },
    { type: "function_call_output", call_id: "call_tool", output: [{ type: "input_text", text: "synthetic result" }] }]);
  await post({ messages: [...followup, { role: "assistant", content: reply.content }, { role: "user", content: "another turn" }] });
  assert.deepEqual(calls[2].input.at(-3), nextReasoning);
  const delayed = await post({ messages: followup, stream: true });
  const delayedEvents = (await delayed.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(delayedEvents.filter(event => event.type === "content_block_start").map(event => event.content_block.type), ["redacted_thinking", "text"]);
  assert.equal(delayedEvents.find(event => event.delta?.type === "text_delta")?.delta.text, "done");
  assert.deepEqual(calls.map(body => body.reasoning.effort), ["max", "max", "max", "max"]);
  await assert.rejects(post({ model: "mai-code-2", messages: followup }), { statusCode: 400 });
  await assert.rejects(post({ messages: [user, { role: "assistant", content: [{ type: "redacted_thinking", data: "foreign-state" }] }] }), { statusCode: 400 });
  assert.equal(calls.length, 4);
});

test("Claude MAI streams text before the terminal event after a reasoning item with no encrypted state", async () => {
  const reason = { type: "reasoning", id: "rs_plain", summary: [] };
  const message = { type: "message", id: "msg_plain", role: "assistant", content: [{ type: "output_text", text: "first text" }] };
  const encoder = new TextEncoder();
  const frame = event => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  let upstream, closed = false;
  const client = { async responses() {
    return new Response(new ReadableStream({ start(controller) {
      upstream = controller;
      controller.enqueue(frame({ type: "response.output_item.added", output_index: 0, item: reason }));
      controller.enqueue(frame({ type: "response.output_item.done", output_index: 0, item: reason }));
      controller.enqueue(frame({ type: "response.output_text.delta", output_index: 1, item_id: message.id, content_index: 0, delta: "first text" }));
    } }));
  } };
  const abort = new AbortController();
  const response = await copilotResponsesMessages(client, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "synthetic" }] }, { signal: abort.signal });
  const reader = response.body.getReader(), chunks = [];
  let timer;
  try {
    const first = (async () => {
      while (!chunks.some(chunk => chunk.includes("first text"))) {
        const next = await reader.read();assert.equal(next.done, false);
        chunks.push(Buffer.from(next.value).toString());
      }
    })();
    await Promise.race([first, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Text was held for the terminal event")), 1000); })]);
    upstream.enqueue(frame({ type: "response.completed", response: { status: "completed", output: [reason, message] } }));
    upstream.close();
    closed = true;
    for (let next; !(next = await reader.read()).done;) chunks.push(Buffer.from(next.value).toString());
    assert.match(chunks.join(""), /event: message_stop/);
    assert.doesNotMatch(chunks.join(""), /event: error/);
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (!closed) upstream.close();
    await reader.cancel().catch(() => {});
  }
});

test("cancelling a Claude MAI stream aborts the Responses request before any incomplete tool can run", async () => {
  const payload = (event) => Buffer.from("data: " + JSON.stringify(event) + "\n\n");
  let upstreamSignal, aborted = false, delivered = false;
  const response = await copilotResponsesMessages({ async responses(_request, { signal }) {
    upstreamSignal = signal;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(payload({ type: "response.output_text.delta", item_id: "out", output_index: 0, content_index: 0, delta: "working" }));
        controller.enqueue(payload({ type: "response.function_call_arguments.delta", item_id: "fc_a", delta: '{"unfinished":' }));
        signal.addEventListener("abort", () => { aborted = true;controller.error(signal.reason); }, { once: true });
      },
    }));
  } }, { model: "mai-code-2-flash", messages: [{ role: "user", content: "Use a synthetic tool" }], stream: true }, {});
  const reader = response.body.getReader();
  for (let count = 0; count < 3; count++) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    delivered ||= Buffer.from(chunk.value).toString().includes("working");
    assert.doesNotMatch(Buffer.from(chunk.value).toString(), /tool_use|message_stop/);
  }
  assert.equal(delivered, true);
  await reader.cancel();
  assert.equal(upstreamSignal.aborted && aborted, true);
});

test("aborting a Claude MAI stream via request signal rejects cleanly without emitting a synthetic error event", async () => {
  const payload = (event) => Buffer.from("data: " + JSON.stringify(event) + "\n\n");
  const controller = new AbortController();
  const response = await copilotResponsesMessages({ async responses(_request, { signal }) {
    return new Response(new ReadableStream({
      start(streamController) {
        streamController.enqueue(payload({ type: "response.output_text.delta", item_id: "out", output_index: 0, content_index: 0, delta: "hi" }));
        signal.addEventListener("abort", () => streamController.close(), { once: true });
      },
    }));
  } }, { model: "mai-code-2-flash", messages: [{ role: "user", content: "hello" }], stream: true }, { signal: controller.signal });
  const reader = response.body.getReader();
  const chunks = [];
  for (let i = 0; i < 3; i++) {
    const next = await reader.read();
    assert.equal(next.done, false);
    chunks.push(Buffer.from(next.value).toString());
  }
  assert.ok(chunks.join("").includes("hi"));
  controller.abort(Object.assign(new Error("client disconnected"), { name: "AbortError" }));
  await assert.rejects(() => reader.read(), { name: "AbortError" });
  assert.doesNotMatch(chunks.join(""), /event: error/);
});

test("Claude MAI propagates sanitized upstream failures and notifies source admission in streaming and JSON modes", async () => {
  const frame = (eventName, value) => `${eventName ? `event: ${eventName}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
  const admission = createSourceAdmission({ now: () => 1_000_000 });
  const rawClient = {
    async responses(request) {
      const prompt = request.input[0]?.content?.[0]?.text;
      const syntheticToken = ["ghu", "secret1234567890"].join("_");
      if (request.stream && prompt === "flat error") {
        return new Response(frame("error", {
          type: "error", code: "rate_limit_exceeded", message: `Rate limit hit with Bearer ${syntheticToken}`,
        }), { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "15" } });
      }
      if (request.stream) {
        return new Response(frame("response.failed", {
          type: "response.failed",
          response: { status: "failed", error: { code: "rate_limit_exceeded", message: `Rate limit hit with Bearer ${syntheticToken}` } },
        }), { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "15" } });
      }
      if (prompt === "malformed") {
        return new Response("{not valid json", { status: 200, headers: { "content-type": "application/json" } });
      }
      const syntheticKey = ["sk", "secret1234567890"].join("-");
      if (prompt === "flat json fail") {
        return Response.json(
          { type: "error", code: "rate_limit_exceeded", message: `Model busy for ${syntheticKey}` },
          { status: 200, headers: { "retry-after": "12" } },
        );
      }
      return Response.json(
        { id: "resp_fail", status: "failed", error: { code: "rate_limit_exceeded", message: `Model busy for ${syntheticKey}` } },
        { status: 200, headers: { "retry-after": "20" } },
      );
    },
  };
  const admittedClient = admission.wrap(rawClient, () => ({ source: "github", account: "acct-mai" }));
  const streamRes = await copilotResponsesMessages(admittedClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "stream fail" }], stream: true,
  }, { sourceBodyManaged: true });
  const streamText = await streamRes.text();
  const events = streamText.split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].error.type, "rate_limit_error");
  assert.equal(events[0].error.code, "rate_limit_exceeded");
  assert.doesNotMatch(events[0].error.message, /ghu_secret/);
  assert.match(events[0].error.message, /Rate limit hit/);
  const snapshot = admission.snapshot()[0];
  assert.equal(snapshot.model_limits[0].model, "mai-code-2-flash");
  assert.equal(snapshot.model_limits[0].reason, "rate");
  assert.ok(snapshot.model_limits[0].retry_after_ms >= 10_000);

  const flatAdmission = createSourceAdmission({ now: () => 1_000_000 });
  const flatClient = flatAdmission.wrap(rawClient, () => ({ source: "github", account: "acct-mai-flat" }));
  const flatRes = await copilotResponsesMessages(flatClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "flat error" }], stream: true,
  }, { sourceBodyManaged: true });
  const flatText = await flatRes.text();
  const flatEvents = flatText.split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  assert.equal(flatEvents.length, 1);
  assert.equal(flatEvents[0].type, "error");
  assert.equal(flatEvents[0].error.type, "rate_limit_error");
  assert.equal(flatEvents[0].error.code, "rate_limit_exceeded");
  assert.doesNotMatch(flatEvents[0].error.message, /ghu_secret/);
  assert.match(flatEvents[0].error.message, /Rate limit hit/);
  const flatSnapshot = flatAdmission.snapshot()[0];
  assert.equal(flatSnapshot.model_limits[0].model, "mai-code-2-flash");
  assert.equal(flatSnapshot.model_limits[0].reason, "rate");
  assert.ok(flatSnapshot.model_limits[0].retry_after_ms >= 10_000);
  flatAdmission.close();

  const jsonRes = await copilotResponsesMessages(rawClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "json fail" }], stream: false,
  }, {});
  assert.equal(jsonRes.status, 429);
  assert.equal(jsonRes.headers.get("retry-after"), "20");
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.type, "error");
  assert.equal(jsonBody.error.type, "rate_limit_error");
  assert.equal(jsonBody.error.code, "rate_limit_exceeded");
  assert.doesNotMatch(jsonBody.error.message, /sk-secret/);

  const flatJsonRes = await copilotResponsesMessages(rawClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "flat json fail" }], stream: false,
  }, {});
  assert.equal(flatJsonRes.status, 429);
  assert.equal(flatJsonRes.headers.get("retry-after"), "12");
  const flatJsonBody = await flatJsonRes.json();
  assert.equal(flatJsonBody.type, "error");
  assert.equal(flatJsonBody.error.type, "rate_limit_error");
  assert.equal(flatJsonBody.error.code, "rate_limit_exceeded");
  assert.doesNotMatch(flatJsonBody.error.message, /sk-secret/);

  await assert.rejects(
    () => copilotResponsesMessages(rawClient, {
      model: "mai-code-2-flash", messages: [{ role: "user", content: "malformed" }], stream: false,
    }, {}),
    error => error.statusCode === 502,
  );
  admission.close();
});

test("Claude MAI non-streaming HTTP 200 failure applies source cooldown before releasing the slot to a queued request", async () => {
  let upstreamCalls = 0, firstController;
  const admission = createSourceAdmission({ initialLimit: 1, now: () => 1_000_000 });
  const rawClient = {
    async responses() {
      upstreamCalls++;
      if (upstreamCalls === 1) {
        return new Response(new ReadableStream({
          start(controller) { firstController = controller; },
        }), { status: 200, headers: { "content-type": "application/json", "retry-after": "15" } });
      }
      return Response.json({
        id: "resp_should_not_run", status: "completed",
        output: [{ type: "message", id: "out", role: "assistant", content: [{ type: "output_text", text: "unexpected" }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  };
  const admittedClient = admission.wrap(rawClient, () => ({ source: "github", account: "acct-mai-single-slot" }));
  const firstPromise = copilotResponsesMessages(admittedClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "first" }], stream: false,
  }, { sourceBodyManaged: true });
  while (!firstController) await new Promise(resolve => setImmediate(resolve));
  const secondPromise = copilotResponsesMessages(admittedClient, {
    model: "mai-code-2-flash", messages: [{ role: "user", content: "second" }], stream: false,
  }, { sourceBodyManaged: true });
  while (admission.snapshot()[0].queued !== 1) await new Promise(resolve => setImmediate(resolve));

  firstController.enqueue(Buffer.from(JSON.stringify({
    status: "failed",
    error: { code: "rate_limit_exceeded", message: "Rate limit exceeded" },
  })));
  firstController.close();

  const firstRes = await firstPromise;
  assert.equal(firstRes.status, 429);
  assert.equal(firstRes.headers.get("retry-after"), "15");
  const firstBody = await firstRes.json();
  assert.equal(firstBody.error.type, "rate_limit_error");
  assert.equal(firstBody.error.code, "rate_limit_exceeded");

  await new Promise(resolve => setTimeout(resolve, 25));
  const snapshot = admission.snapshot()[0];
  assert.equal(upstreamCalls, 1, "Queued second request must never reach upstream after HTTP 200 rate_limit_exceeded failure");
  assert.equal(snapshot.active, 0);
  assert.equal(snapshot.queued, 1);
  assert.equal(snapshot.model_limits[0].model, "mai-code-2-flash");
  assert.equal(snapshot.model_limits[0].reason, "rate");
  assert.ok(snapshot.model_limits[0].retry_after_ms >= 10_000);

  admission.close();
  await assert.rejects(secondPromise, { code: "ccdx_source_closed" });
  assert.equal(upstreamCalls, 1);
});

test("Claude MAI streaming cancels an open upstream body before settling the source slot and dispatching a queued request", async () => {
  const frame = (eventName, value) => Buffer.from(`${eventName ? `event: ${eventName}\n` : ""}data: ${JSON.stringify(value)}\n\n`);
  for (const sourceBodyManaged of [true, false]) {
    for (const terminal of ["completed", "failed"]) {
      const order = [];
      let upstreamCalls = 0, firstController;
      const admission = createSourceAdmission({ initialLimit: 1, now: () => 1_000_000 });
      const rawClient = {
        async responses() {
          upstreamCalls++;
          if (upstreamCalls === 1) {
            return new Response(new ReadableStream({
              start(controller) { firstController = controller; },
              cancel() { order.push("upstream cancel"); },
            }), { status: 200, headers: { "content-type": "text/event-stream" } });
          }
          order.push("next dispatch");
          return new Response(frame("response.completed", {
            type: "response.completed",
            response: {
              id: "resp_second", status: "completed",
              output: [{ type: "message", id: "out_2", role: "assistant", content: [{ type: "output_text", text: "second" }] }],
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          }), { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      };
      const admittedClient = admission.wrap(rawClient, () => ({ source: "github", account: `acct-mai-order-${sourceBodyManaged}-${terminal}` }));
      const firstRes = await copilotResponsesMessages(admittedClient, {
        model: "mai-code-2-flash", messages: [{ role: "user", content: "first" }], stream: true,
      }, { sourceBodyManaged });
      while (!firstController) await new Promise(resolve => setImmediate(resolve));
      const secondPromise = copilotResponsesMessages(admittedClient, {
        model: "mai-code-2-flash", messages: [{ role: "user", content: "second" }], stream: true,
      }, { sourceBodyManaged });
      while (admission.snapshot()[0].queued !== 1) await new Promise(resolve => setImmediate(resolve));

      if (terminal === "completed") {
        firstController.enqueue(frame("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_first", status: "completed",
            output: [{ type: "message", id: "out_1", role: "assistant", content: [{ type: "output_text", text: "first" }] }],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }));
      } else {
        firstController.enqueue(frame("response.failed", {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: "Upstream worker stopped" } },
        }));
      }
      // Deliberately leave firstController open so termination must cancel upstream before releasing the slot.
      const firstText = await firstRes.text();
      if (terminal === "completed") assert.match(firstText, /"type":"message_stop"/);
      else assert.match(firstText, /"code":"server_error"/);

      const secondRes = await secondPromise;
      const secondText = await secondRes.text();
      assert.match(secondText, /"text":"second"/);
      assert.deepEqual(
        order,
        ["upstream cancel", "next dispatch"],
        `Expected upstream cancel before next dispatch (sourceBodyManaged=${sourceBodyManaged}, terminal=${terminal})`,
      );
      assert.equal(admission.snapshot()[0].active, 0);
      admission.close();
    }
  }
});

test("Claude MAI redacts token-shaped error codes and fallback fields while preserving safe codes and admission feedback", async () => {
  const frame = (eventName, value) => `${eventName ? `event: ${eventName}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
  const ghToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
  const finePat = ["github_pat", "11AAAAAA0123456789abcdef"].join("_");
  const scenarios = {
    unaryDirect: {
      stream: false,
      response: () => Response.json(
        { id: "resp_tok_1", status: "failed", error: { code: ghToken, message: `Rejected token ${ghToken}` } },
        { status: 200 },
      ),
    },
    sseNested: {
      stream: true,
      response: () => new Response(frame("response.failed", {
        type: "response.failed",
        response: { status: "failed", error: { code: ghToken, message: `Rejected token ${ghToken}` } },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
    sseFlat: {
      stream: true,
      response: () => new Response(frame("error", {
        type: "error", code: ghToken, message: `Rejected token ${ghToken}`,
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
    unaryFallbackTokens: {
      stream: false,
      response: () => Response.json(
        {
          id: "resp_tok_2",
          status: "failed",
          error: { details: { error_code: ghToken }, upstream_code: finePat, message: `Leak ${finePat}` },
        },
        { status: 200 },
      ),
    },
    sseFallbackTokens: {
      stream: true,
      response: () => new Response(frame("response.failed", {
        type: "response.failed",
        response: {
          status: "failed",
          error: { details: { error_code: ghToken }, upstream_code: finePat, message: `Leak ${finePat}` },
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
    unaryTokenWithSafeRateLimit: {
      stream: false,
      response: () => Response.json(
        {
          id: "resp_tok_3",
          status: "failed",
          error: { code: ghToken, details: { error_code: "rate_limit_exceeded" }, message: `Rate limited ${ghToken}` },
        },
        { status: 200, headers: { "retry-after": "15" } },
      ),
    },
    sseTokenWithSafeRateLimit: {
      stream: true,
      response: () => new Response(frame("response.failed", {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: ghToken, details: { error_code: "rate_limit_exceeded" }, message: `Rate limited ${ghToken}` },
        },
      }), { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "15" } }),
    },
  };

  const client = {
    async responses(request) {
      const key = request.input[0]?.content?.[0]?.text;
      return scenarios[key].response();
    },
  };

  for (const key of ["unaryDirect", "sseNested", "sseFlat", "unaryFallbackTokens", "sseFallbackTokens"]) {
    const { stream } = scenarios[key];
    const res = await copilotResponsesMessages(client, {
      model: "mai-code-2-flash", messages: [{ role: "user", content: key }], stream,
    }, {});
    const raw = await res.text();
    assert.equal(raw.includes(ghToken), false, `${key} must not leak ghp token`);
    assert.equal(raw.includes(finePat), false, `${key} must not leak github_pat token`);
    const payload = stream
      ? JSON.parse(raw.split("\n\n").filter(Boolean)[0].split("\n").find(line => line.startsWith("data: ")).slice(6))
      : JSON.parse(raw);
    assert.equal(payload.type, "error");
    assert.equal(payload.error.code, undefined, `${key} must omit token-shaped error.code`);
    assert.match(payload.error.message, /\[redacted\]/);
  }

  for (const key of ["unaryTokenWithSafeRateLimit", "sseTokenWithSafeRateLimit"]) {
    const { stream } = scenarios[key];
    const admission = createSourceAdmission({ now: () => 1_000_000 });
    const admittedClient = admission.wrap(client, () => ({ source: "github", account: `acct-mai-redact-${key}` }));
    const res = await copilotResponsesMessages(admittedClient, {
      model: "mai-code-2-flash", messages: [{ role: "user", content: key }], stream,
    }, { sourceBodyManaged: true });
    if (!stream) assert.equal(res.status, 429);
    const raw = await res.text();
    assert.equal(raw.includes(ghToken), false, `${key} must not leak ghp token`);
    const payload = stream
      ? JSON.parse(raw.split("\n\n").filter(Boolean)[0].split("\n").find(line => line.startsWith("data: ")).slice(6))
      : JSON.parse(raw);
    assert.equal(payload.type, "error");
    assert.equal(payload.error.type, "rate_limit_error");
    assert.equal(payload.error.code, "rate_limit_exceeded");
    assert.match(payload.error.message, /\[redacted\]/);
    const snapshot = admission.snapshot()[0];
    assert.equal(snapshot.model_limits[0].model, "mai-code-2-flash");
    assert.equal(snapshot.model_limits[0].reason, "rate");
    assert.ok(snapshot.model_limits[0].retry_after_ms >= 10_000);
    admission.close();
  }
});

test("Claude MAI emits ping keepalives during long buffered tool calls and handles omitted content_index", async () => {
  const frame = value => "data: " + JSON.stringify(value) + "\n\n";
  let clock = 1000;
  const toolDef = { name: "write_file", input_schema: { type: "object", properties: { body: { type: "string" } } } };
  const toolRes = await copilotResponsesMessages({
    async responses() {
      let step = 0;
      const chunks = [
        { advance: 0, event: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"body":"' } },
        { advance: 6000, event: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "part1" } },
        { advance: 6000, event: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"}' } },
        { advance: 1000, event: { type: "response.completed", response: {
          id: "resp_tool", status: "completed",
          output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "write_file", arguments: "" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        } } },
      ];
      return new Response(new ReadableStream({
        pull(controller) {
          if (step >= chunks.length) { controller.close(); return; }
          const next = chunks[step++];
          clock += next.advance;
          controller.enqueue(Buffer.from(frame(next.event)));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  }, { model: "mai-code-2-flash", messages: [{ role: "user", content: "write" }], tools: [toolDef], stream: true }, {
    now: () => clock, keepaliveMs: 5000,
  });
  const toolEvents = (await toolRes.text()).split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  assert.equal(toolEvents[0].type, "message_start");
  assert.equal(toolEvents.filter(e => e.type === "message_start").length, 1);
  assert.equal(toolEvents.filter(e => e.type === "ping").length, 2);
  const firstPingIdx = toolEvents.findIndex(e => e.type === "ping");
  const firstToolIdx = toolEvents.findIndex(e => e.type === "content_block_start" && e.content_block.type === "tool_use");
  assert.ok(firstPingIdx > 0 && firstPingIdx < firstToolIdx, "pings arrive before buffered tool_use");
  assert.equal(toolEvents.find(e => e.type === "content_block_delta").delta.partial_json, '{"body":"part1"}');
  assert.equal(toolEvents.at(-1).type, "message_stop");

  const textRes = await copilotResponsesMessages({
    async responses() {
      return new Response([
        { type: "response.output_text.delta", output_index: 1, delta: "hello " },
        { type: "response.output_text.delta", output_index: 1, delta: "world" },
        { type: "response.completed", response: {
          id: "resp_text", status: "completed",
          output: [
            { type: "reasoning", id: "rs_0" },
            { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "hello world" }] },
          ],
          usage: { input_tokens: 5, output_tokens: 2 },
        } },
      ].map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  }, { model: "mai-code-2-flash", messages: [{ role: "user", content: "say hi" }], stream: true }, {});
  const textEvents = (await textRes.text()).split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  assert.equal(textEvents.filter(e => e.type === "content_block_start").length, 1);
  assert.equal(textEvents.filter(e => e.type === "content_block_delta").map(e => e.delta.text).join(""), "hello world");
  assert.equal(textEvents.at(-1).type, "message_stop");
});

test("HTTP 200 model errors remain byte-preserved and become actionable diagnostics without retry", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-model-errors-")), env = { CCDX_M365: "0" };let handler, calls = 0;
  const payload = { type: "error", error: { type: "rate_limit_error", message: "Synthetic refusal" } }, raw = JSON.stringify(payload);
  const runtime = createProviderRuntime({ home, env, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { set: async () => {}, get: async () => "synthetic-key", close() {} }, inspectDesktop: async () => false,
    configureClaude: () => ({ app: "configured" }), restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
      if (init.method === "GET") return Response.json({ data: [{ id: "demo" }] });
      calls++;const stream = JSON.parse(init.body).stream;
      return new Response(stream ? `event: error\ndata: ${raw}\n\n` : raw, { status: 200, headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
    } }) }) });
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const saved = await runtime.manageConnections({ operation: "save_api", config: { name: "API", base_url: "https://example.test/v1", endpoints: { messages: "https://example.test/v1/messages" }, auth_header: "bearer", models: [{ id: "demo", protocols: ["messages"] }] }, key: "synthetic-key", allowed: ["claude_app"] });
  const source = saved.providers.find(p => !p.builtin).id;await runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, source, allowed: [source] });
  const base = `http://127.0.0.1:${server.address().port}`, key = readClientGatewayKeys({ home, env }).claude_app;
  for (const stream of [false, true]) {
    const response = await fetch(base + "/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ model: "demo", messages: [], max_tokens: 1, stream }) });
    assert.equal(response.status, 200);assert.equal(await response.text(), stream ? `event: error\ndata: ${raw}\n\n` : raw);
  }
  const status = await (await fetch(base + "/_ccdx/status")).json();
  assert.equal(calls, 2);const issues = status.http_errors.recent.filter(row => row.code === "rate_limit_error");
  assert.equal(issues.length, 2);assert(issues.every(row => row.event_type === "model.error" && row.http_status === 200 && row.retried === false));
});
test("reading the GitHub directory publishes new Codex candidates without changing selected models or sign-in", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-shared-catalog-")), env = { CCDX_M365: "0" };
  let incoming = ["gpt-existing"], reads = 0, fail = false, handler;
  const client = { cacheModelEndpoints() {}, listModels: async () => {
    reads++;if (fail) throw new Error("HTTP 503 unavailable");
    return { status: 200, body: JSON.stringify({ data: incoming.map(id => ({ id, vendor: "OpenAI", model_picker_enabled: true, supported_endpoints: ["/responses"] })) }) };
  } };
  const models = createProfileModelRuntime({ home, codexClient: client, log() {} });await models.initialize();
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: client, githubRegistry: models.codexRegistry,
    refreshGithubCatalog: () => models.refreshCodex({ strict: true }), secretStore: { close() {} }, inspectDesktop: async () => false });
  handler = createAdapterHandler({ providerRuntime: runtime, modelRegistry: models.codexRegistry, dashboardOptions: { home, env } });
  t.after(async () => { handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const saved = await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github"], deployments: [{ source: "github", model: "gpt-existing" }], default_model: "gpt-existing" });
  const previousDefault = saved.clients.find(client => client.id === "codex").default_model;
  const auth = path.join(home, ".codex/auth.json"), config = path.join(home, ".codex/config.toml");
  fs.writeFileSync(auth, '{"auth_mode":"chatgpt","tokens":{"access_token":"synthetic-only"}}');
  const before = [auth, config].map(file => fs.readFileSync(file, "utf8"));incoming = ["gpt-existing", "gpt-next"];
  const base = `http://127.0.0.1:${server.address().port}`, headers = { "X-CCDX-Dashboard": "1" };
  const response = await fetch(base + "/_ccdx/ui/models/live?provider=github", { headers });
  assert.equal(response.status, 200);assert.deepEqual((await response.json()).models.map(model => model.id), incoming);
  const connections = await (await fetch(base + "/_ccdx/ui/connections", { headers })).json();
  const codex = connections.clients.find(client => client.id === "codex");
  assert.deepEqual(codex.model_plan.available.map(model => model.id), incoming);
  assert.deepEqual(codex.model_plan.models.map(model => model.id), ["gpt-existing"]);
  assert.equal(codex.default_model, previousDefault);assert.equal(reads, 2);
  assert.deepEqual([auth, config].map(file => fs.readFileSync(file, "utf8")), before);
  fail = true;
  assert.equal((await fetch(base + "/_ccdx/ui/models/live?provider=github", { headers })).status, 502);
  assert.deepEqual(models.codexRegistry.models.data.map(model => model.id), incoming);
  assert.deepEqual([auth, config].map(file => fs.readFileSync(file, "utf8")), before);
});

test("an ungranted Claude route returns exactly one error response and keeps the listener healthy", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ungranted-http-")), writes = [];let handler;
  const runtime = createProviderRuntime({ home, env: { CCDX_M365: "0" }, githubClient: {}, githubRegistry: { models: { data: [] } }, secretStore: { close() {} } });
  const server = http.createServer((req, res) => {
    let count = 0;const write = res.writeHead;res.writeHead = function(...args) { count++;return write.apply(this, args); };
    res.once("finish", () => writes.push(count));handler(req, res);
  });await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env: { CCDX_M365: "0" } } });
  t.after(async () => { handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`, refused = await fetch(base + "/anthropic/v1/models");
  assert.equal(refused.status, 503);assert.equal((await refused.json()).error.code, "ccdx_client_source_disabled");
  const status = await fetch(base + "/_ccdx/status");assert.equal(status.status, 200);await status.text();
  assert.deepEqual(writes, [1, 1]);
});

test("revoking a source grant rejects new Claude requests while an existing stream completes", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-revoke-stream-")), env = { CCDX_M365: "0" }, stored = new Map();
  let handler, controller, ended = false, calls = 0;
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { get: async id => stored.get(id), set: async (id, value) => { stored.set(id, value); }, remove: async id => { stored.delete(id); }, close() {} },
    inspectDesktop: async () => false, configureClaude: () => ({ app: "configured" }), restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
      if (init.method === "GET") return Response.json({ data: [{ id: "demo", supported_endpoints: ["/v1/messages"] }] });
      calls++;const stream = new ReadableStream({ start(value) { controller = value;value.enqueue(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"id":"held","model":"demo","usage":{"input_tokens":1}}}\n\n')); } });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    } }) }) });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { if (controller && !ended) { try { controller.close(); } catch {} }handler.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const saved = await runtime.manageConnections({ operation: "save_api", config: { name: "Access test", base_url: "https://example.test/v1", endpoints: { messages: "https://example.test/v1/messages" },
    auth_header: "bearer", models: [{ id: "demo", protocols: ["messages"] }] }, key: "synthetic-key", allowed: ["claude_app"] });
  const source = saved.providers.find(p => !p.builtin).id;
  await runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, source, allowed: [source] });
  const base = `http://127.0.0.1:${server.address().port}`, key = readClientGatewayKeys({ home, env }).claude_app;
  const send = () => fetch(base + "/anthropic/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({ model: "demo", messages: [], max_tokens: 4, stream: true }), signal: AbortSignal.timeout(5000) });
  const first = await send();assert.equal(first.status, 200);const reader = first.body.getReader();
  let initial = "";
  while (!initial.includes("message_start")) { const part = await reader.read();assert.equal(part.done, false);initial += Buffer.from(part.value).toString();assert.ok(initial.length < 4096); }
  const revision = runtime.connections().source_impacts[source].revision;
  await runtime.manageConnections({ operation: "source_access", id: source, allowed: [], impact_revision: revision });
  const denied = await send();assert.equal(denied.status, 503);assert.equal((await denied.json()).error.code, "ccdx_client_source_disabled");assert.equal(calls, 1);
  controller.enqueue(Buffer.from('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'));
  controller.close();ended = true;let tail = "";
  for (;;) { const part = await reader.read();if (part.done) break;tail += Buffer.from(part.value).toString(); }
  assert.match(tail, /message_stop/);
});

test("GitHub-only bindings retain an open native client's auth and expose only selected models", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-github-bindings-")), env = { CCDX_M365: "0" };
  const authFile = path.join(home, ".codex", "auth.json"), authBytes = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "synthetic-only" } });
  fs.mkdirSync(path.dirname(authFile));fs.writeFileSync(authFile, authBytes);
  const registry = { models: { data: ["gpt-5.5", "gpt-5.4"].map(id => ({ id, supported_endpoints: ["/responses"] })) } };
  let handler, catalogs = 0, responses = 0, expectedModel = "gpt-5.5";
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = { getCachedModelEndpoints: () => ["/responses"], listModels: async () => { catalogs++;throw new Error("Unexpected implicit catalog refresh"); },
    responses: async body => { responses++;assert.equal(body.model, expectedModel);return Response.json({ id: "resp_binding", object: "response", status: "completed", model: body.model, output: [] }); } };
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: client, githubRegistry: registry,
    secretStore: { close() {} }, inspectDesktop: async () => false });
  handler = createAdapterHandler({ providerRuntime: runtime, codexClient: client, modelRegistry: registry,
    codexModelCatalog: { load: async () => ({ models: [{ slug: "gpt-5.5", supported_reasoning_levels: [{ effort: "low", description: "Low" }] }] }) } });
  t.after(async () => { handler.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365"], deployments: [{ source: "github", model: "gpt-5.5" }] });
  const selectedModel = runtime.connections().clients.find(c => c.id === "codex").model_plan.models[0], model = selectedModel.public_id, route = selectedModel.route_id;
  const headers = { Authorization: "Bearer synthetic-existing-chatgpt-token" };
  const paused = async (state = "paused") => {
    const before = responses;
    for (const authorization of [undefined, headers.Authorization, `Bearer ${readClientGatewayKeys({ home, env }).codex}`]) {
      for (const route of ["/v1/models", "/v1/responses", "/v1/responses/compact"]) {
        const response = await fetch(base + route, { method: route.endsWith("models") ? "GET" : "POST",
          headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
          ...(route.endsWith("models") ? {} : { body: JSON.stringify({ model: "gpt-5.5", input: "synthetic" }) }) });
        const body = await response.json();assert.equal(response.status, 503, JSON.stringify(body));
        assert.equal(body.error.code, "ccdx_client_source_disabled");assert.equal(response.headers.get("www-authenticate"), null);
      }
    }
    assert.equal(responses, before);assert.equal(catalogs, 0);
    assert.equal(runtime.connections().clients.find(c => c.id === "codex").setup, state);
    assert.equal(fs.readFileSync(authFile, "utf8"), authBytes);
  };
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365"], deployments: [] });
  await paused();
  const restarted = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: client, githubRegistry: registry, secretStore: { close() {} }, inspectDesktop: async () => false });
  try {
    await restarted.syncClients();
    assert.throws(() => restarted.current({ method: "GET", headers }), { code: "ccdx_client_source_disabled", statusCode: 503 });
    assert.throws(() => restarted.resolveCodex({ model: "gpt-5.5" }, { headers }), { code: "ccdx_client_source_disabled", statusCode: 503 });
    assert.equal(restarted.connections().clients.find(c => c.id === "codex").setup, "paused");
  } finally { await restarted.close(); }
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365"], deployments: [{ source: "github", model: "gpt-5.5" }] });
  assert.equal(parse(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8")).model_provider, undefined);
  const raw = await fetch(base + "/v1/models", { headers });assert.equal(raw.status, 200);assert.deepEqual((await raw.json()).data.map(m => m.id), [model]);
  const native = await fetch(base + "/v1/models?client_version=0.163.0", { headers });assert.equal(native.status, 200);assert.deepEqual((await native.json()).models.map(m => m.slug), [model]);
  const reply = await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", input: "synthetic", stream: false }) });
  assert.equal(reply.status, 200, await reply.text());assert.equal(responses, 1);assert.equal(catalogs, 0);
  await runtime.manageConnections({ operation: "provider", id: "github", enabled: false, replacements: { codex: null } });
  await paused();
  await runtime.manageConnections({ operation: "provider", id: "github", enabled: true });
  await paused();
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365"], deployments: [{ source: "github", model: "gpt-5.5" }] });
  const denied = await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.4", input: "synthetic", stream: false }) });
  assert.equal(denied.status, 400);assert.equal(responses, 1, "The transition never reopens an unselected model");
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365"],
    deployments: [{ source: "github", model: "gpt-5.5" }, { source: "github", model: "gpt-5.4" }], default_model: model });
  registry.models = { data: registry.models.data.slice(1) };await runtime.syncClients();
  const missingDefault = runtime.connections().clients.find(c => c.id === "codex");
  assert.equal(missingDefault.setup, "default_unavailable");assert.equal(missingDefault.default_model, route);
  assert.equal(missingDefault.model_plan.default_model, null);assert.equal(missingDefault.model_plan.default_unavailable, true);
  const remaining = await fetch(base + "/v1/models?client_version=0.163.0", { headers });assert.equal(remaining.status, 200);assert.equal((await remaining.json()).models.length, 1);
  const unavailable = await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", input: "synthetic" }) });
  assert.equal(unavailable.status, 400);assert.equal(unavailable.headers.get("www-authenticate"), null);assert.equal(responses, 1);
  expectedModel = "gpt-5.4";
  const availableReply = await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.4", input: "synthetic", stream: false }) });
  assert.equal(availableReply.status, 200, await availableReply.text());assert.equal(responses, 2);
  registry.models = { data: [{ id: "gpt-5.5", supported_endpoints: ["/responses"] }, ...registry.models.data] };await runtime.syncClients();assert.equal(runtime.connections().clients.find(c => c.id === "codex").model_plan.default_model, model);
  env.SYNTHETIC_TEST_API_KEY = "synthetic-only";
  const saved = await runtime.manageConnections({ operation: "save_api", allowed: ["codex"], config: { name: "Mixed source", base_url: "https://synthetic.test/v1",
    endpoints: { responses: "https://synthetic.test/v1/responses" }, auth_header: "bearer", key_env: "SYNTHETIC_TEST_API_KEY", models: [{ id: "api-model", protocols: ["responses"] }] } });
  const api = saved.providers.find(source => !source.builtin).id;
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: ["github", "m365", api],
    deployments: [{ source: "github", model: "gpt-5.5" }, { source: api, model: "api-model" }] });
  assert.equal((await fetch(base + "/v1/models", { headers })).status, 403, "An old ChatGPT bearer is refused without an authentication-refresh challenge");
  assert.equal((await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", input: "synthetic" }) })).status, 403);
  const credential = readClientGatewayKeys({ home, env }).codex;
  const config = parse(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"));
  assert.equal(config.model_provider, "ccdx_gateway");assert.equal(config.model_providers.ccdx_gateway.experimental_bearer_token, credential);
  assert.equal(config.model_providers.ccdx_gateway.requires_openai_auth, true);
  const mixed = await fetch(base + "/v1/models", { headers: { Authorization: `Bearer ${credential}` } });assert.equal(mixed.status, 200);assert.equal((await mixed.json()).data.length, 2);
  expectedModel = "gpt-5.5";
  const mixedReply = await fetch(base + "/v1/responses", { method: "POST", headers: { ...headers, Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-5.5", input: "synthetic" }) });
  assert.equal(mixedReply.status, 200, await mixedReply.text());assert.equal(responses, 3);assert.equal(catalogs, 0);
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: false, allowed: ["github", "m365", api],
    deployments: [{ source: "github", model: "gpt-5.5" }, { source: api, model: "api-model" }] });
  await paused("disabled");
});

test("same-port HTTP enforces management origin, native client keys and configured model scopes", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-api-http-")), keys = new Map(), calls = [];
  const env = { CCDX_M365: "0" };let handler;
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { get: async id => keys.get(id), set: async (id, key) => { keys.set(id, key); }, remove: async id => { keys.delete(id); }, close() {} },
    inspectDesktop: async () => false, configureClaude: input => ({ [input.client === "claude_app" ? "app" : "code"]: "configured" }), restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (url, init) => {
      if (!init.body) return Response.json({ data: [] });
      calls.push({ url, init });const body = JSON.parse(init.body);
      return Response.json({ type: "message", role: "assistant", id: "msg_http", model: body.model, content: [{ type: "text", text: "synthetic" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } });
    } }) }) });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { handler.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const payload = { operation: "save_api", config: { name: "Test", base_url: "https://api.test/v1", endpoints: { messages: "https://api.test/v1/messages", responses: "https://api.test/v1/responses" }, auth_header: "x-api-key",
    models: [{ id: "message-model", protocols: ["messages"] }, { id: "response-model", protocols: ["responses"] }] }, key: "synthetic-http-key", allowed: ["codex", "claude_app", "claude_code"] };
  const headers = { "X-CCDX-Dashboard": "1", "Content-Type": "application/json", Origin: base };
  assert.equal((await fetch(base + "/_ccdx/ui/connections", { method: "POST", headers: { ...headers, Origin: "https://evil.test" }, body: JSON.stringify(payload) })).status, 403);
  assert.equal((await fetch(base + "/_ccdx/ui/connections")).status, 403);assert.equal(keys.size, 0);
  const saved = await fetch(base + "/_ccdx/ui/connections", { method: "POST", headers, body: JSON.stringify(payload) });assert.equal(saved.status, 200);
  const snapshot = await saved.json(), id = snapshot.providers.find(provider => !provider.builtin).id;
  assert.equal(JSON.stringify(snapshot).includes(payload.key), false);assert.equal(JSON.stringify(snapshot).includes("secret_ref"), false);
  for (const name of ["codex", "claude_app"]) {
    const c = snapshot.clients.find(client => client.id === name);
    assert.equal((await fetch(base + "/_ccdx/ui/connections", { method: "POST", headers, body: JSON.stringify({ operation: "client", id: name, source: id, allowed: c.allowed, enabled: true }) })).status, 200);
  }
  const credentials = readClientGatewayKeys({ home, env });
  const denied = await fetch(base + "/v1/models");assert.equal(denied.status, 401);
  const catalog = await fetch(base + "/v1/models?client_version=0.163.0", { headers: { Authorization: `Bearer ${credentials.codex}` } });assert.equal(catalog.status, 200);
  const modelList = await catalog.json();assert.deepEqual(modelList.models.map(model => model.slug), ["response-model"]);
  const native = { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.claude_app}`, "X-CCDX-Client": "claude-code" },
    body: JSON.stringify({ model: "message-model", messages: [{ role: "user", content: "synthetic" }], max_tokens: 4 }) };
  const reply = await fetch(base + "/anthropic/v1/messages", native);assert.equal(reply.status, 200);assert.equal((await reply.json()).model, "message-model");
  assert.equal(calls.length, 1);assert.equal(calls[0].init.headers["x-api-key"], payload.key);assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal((await fetch(base + "/anthropic/v1/messages", { ...native, headers: { ...native.headers, Origin: base } })).status, 403);
  assert.equal((await fetch(base + "/anthropic/v1/messages", { ...native, headers: { ...native.headers, Authorization: `Bearer ${credentials.claude_code}` } })).status, 503);
  const summary = runtime.snapshot();assert.equal(summary.claude.requests.performance.recent_requests[0].application, "claude_app");
  assert.equal(summary.m365.claude.requests, null, "Custom API messages must not be attributed to M365");
});

test("the shared Claude route recovers on a later request while an earlier response keeps streaming", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-api-recovery-")), stored = new Map(), env = { CCDX_M365: "0" };
  let handler, calls = 0, created = 0, held, drained = false;
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { get: async id => stored.get(id), set: async (id, key) => { stored.set(id, key); }, remove: async id => { stored.delete(id); }, close() {} },
    inspectDesktop: async () => false, configureClaude: () => ({ app: "configured" }), restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async input => {
      created++;
      const network = await createApiNetwork({ ...input, env: {}, platform: "linux", requestImpl: (_options, reply) => {
        const req = new EventEmitter();req.destroy = () => {};
        req.end = () => queueMicrotask(() => {
          if (_options.method === "GET") { const response = new PassThrough();response.statusCode = 200;response.headers = { "content-type": "application/json" };reply(response);response.end('{"data":[]}');return; }
          calls++;
          if (calls === 2) { req.emit("error", Object.assign(new Error("private fixture text"), { code: "ECONNRESET" }));return; }
          const response = new PassThrough();response.statusCode = 200;
          if (calls === 1) {
            held = response;response.headers = { "content-type": "text/event-stream" };reply(response);
            response.write('event: message_start\ndata: {"type":"message_start","message":{"id":"held","model":"vendor-model","usage":{}}}\n\n');return;
          }
          response.headers = { "content-type": "application/json" };reply(response);
          response.end(JSON.stringify({ type: "message", id: "later", model: "vendor-model", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
        });return req;
      } });
      return { ...network, async retire() { await network.retire();drained = true; } };
    } }) });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { held?.destroy();handler.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const saved = await runtime.manageConnections({ operation: "save_api", config: { name: "Recovery", base_url: "https://api.test/v1", endpoints: { messages: "https://api.test/v1/messages" }, auth_header: "bearer",
    models: [{ id: "vendor-model", protocols: ["messages"] }] }, key: "synthetic-key-only", allowed: ["claude_app"] });
  const id = saved.providers.find(value => !value.builtin).id, client = saved.clients.find(value => value.id === "claude_app");
  await runtime.manageConnections({ operation: "client", id: "claude_app", source: id, allowed: client.allowed, enabled: true });
  const key = readClientGatewayKeys({ home, env }).claude_app;
  const send = stream => fetch(base + "/anthropic/v1/messages", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "vendor-model", messages: [{ role: "user", content: "fixture" }], stream, max_tokens: 4 }), signal: AbortSignal.timeout(5000) });
  const first = await send(true), firstBody = first.text();
  const failed = await send(false);assert.equal(failed.status, 502);const error = await failed.json();assert.equal(error.error.diagnostic.code, "ECONNRESET");
  assert.equal(calls, 2, "the failed inference is never replayed");
  const later = await send(false);assert.equal(later.status, 200);assert.equal((await later.json()).content[0].text, "OK");
  assert.equal(calls, 3);assert.equal(created, 3);assert.equal(drained, false);assert.equal(held.destroyed, false);
  held.end('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  assert.match(await firstBody, /message_stop/);await new Promise(resolve => setImmediate(resolve));assert.equal(drained, true);
});

test("one client selects same-named models from two APIs on the shared port without cross-source retry", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-many-http-")), env = { CCDX_M365: "0" }, stored = new Map(), calls = [];
  let handler;
  const server = http.createServer((req, res) => handler(req, res));await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runtime = createProviderRuntime({ home, env, corePort: server.address().port, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { get: async id => stored.get(id), set: async (id, key) => stored.set(id, key), remove: async id => stored.delete(id), close() {} },
    configureClaude: () => ({ app: "configured", code: "configured" }), inspectDesktop: async () => false, restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, async fetch(url, init) {
      const body = JSON.parse(init.body);calls.push({ url, model: body.model, max_tokens: body.max_tokens, auth: init.headers.Authorization, body });
      if (url.includes("two.test") && body.messages?.[0]?.content === "fail") return Response.json({ secret: "upstream-key-must-not-leak" }, { status: 500 });
      return url.endsWith("/messages") ? Response.json({ id: "msg_" + calls.length, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })
        : Response.json({ id: "resp_" + calls.length, object: "response", model: body.model, status: "completed", output: [{ id: "msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OK", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } });
    } }) }) });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { handler.dispose?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const ids = [];
  for (const name of ["one", "two"]) {
    const state = await runtime.manageConnections({ operation: "save_api", config: { name, base_url: `https://${name}.test/v1`, auth_header: "bearer",
      endpoints: { messages: `https://${name}.test/v1/messages`, responses: `https://${name}.test/v1/responses` },
      models: [{ id: "same-model", protocols: ["messages", "responses"], capabilities: { context_window: name === "one" ? 128000 : 1000000, max_output_tokens: 100 } }] }, key: `synthetic-${name}`, allowed: ["claude_app", "codex"] });
    ids.push(state.providers.find(p => p.name === name).id);
  }
  for (const id of ["claude_app", "codex"]) {
    const c = runtime.connections().clients.find(c => c.id === id);
    await runtime.manageConnections({ operation: "client", id, enabled: true, allowed: c.allowed, deployments: ids.map(source => ({ source, model: "same-model" })), auto_sync: true });
  }
  // Editing capability metadata after Codex stores a qualified review route
  // must not mistake that route for an absent upstream model ID.
  const api = runtime.connections().providers.find(p => p.id === ids[0]);
  const { id: ignored, enabled: ignoredEnabled, builtin, key_saved, model_count, codex_model_count, protocols, deployment_revision, discovery, ...config } = api;
  await runtime.manageConnections({ operation: "save_api", id: ids[0], config, allowed: ["claude_app", "codex"] });
  const beforePreview = JSON.stringify(runtime.connections());
  const client = runtime.connections().clients.find(c => c.id === "claude_app");
  const preview = await runtime.manageConnections({ operation: "preview_client", id: "claude_app", enabled: true, allowed: client.allowed, deployments: [{ source: ids[0], model: "same-model" }] });
  assert.equal(preview.preview.saved, false);assert.equal(preview.preview.models.length, 1);assert.equal(JSON.stringify(runtime.connections()), beforePreview);
  const keys = readClientGatewayKeys({ home, env }), headers = client => ({ "Content-Type": "application/json", Authorization: `Bearer ${keys[client]}` });
  const list = await (await fetch(base + "/anthropic/v1/models", { headers: headers("claude_app") })).json();assert.equal(list.data.length, 2);assert.notEqual(list.data[0].id, list.data[1].id);assert.equal(list.data[1].supports_1m, true);assert.equal(list.data[0].supports_1m, undefined);
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + "/anthropic/v1/messages", { method: "POST", headers: headers("claude_app"), body: JSON.stringify({ model: list.data[i].id, messages: [{ role: "user", content: "unique-" + i }], max_tokens: 1000 }) });
    assert.equal(response.status, 200);assert.equal((await response.json()).model, list.data[i].id);assert.equal(calls.at(-1).url, `https://${["one", "two"][i]}.test/v1/messages`);assert.equal(calls.at(-1).max_tokens, 100);
  }
  const ambiguous = await fetch(base + "/anthropic/v1/messages", { method: "POST", headers: headers("claude_app"), body: JSON.stringify({ model: "same-model", messages: [], max_tokens: 4 }) });assert.equal(ambiguous.status, 400);assert.equal(calls.length, 2);
  const failed = await fetch(base + "/anthropic/v1/messages", { method: "POST", headers: headers("claude_app"), body: JSON.stringify({ model: list.data[1].id, messages: [{ role: "user", content: "fail" }], max_tokens: 4 }) });assert.equal(failed.status, 500);assert.equal((await failed.text()).includes("must-not-leak"), false);assert.equal(calls.length, 3);
  const catalog = await (await fetch(base + "/v1/models?client_version=0.163.0", { headers: headers("codex") })).json();assert.equal(catalog.models.length, 2);
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + "/v1/responses", { method: "POST", headers: headers("codex"), body: JSON.stringify({ model: catalog.models[i].slug, input: "response-" + i }) });
    assert.equal(response.status, 200, await response.text());assert.equal(calls.at(-1).url, `https://${["one", "two"][i]}.test/v1/responses`);assert.equal(calls.at(-1).model, "same-model");
  }
  const recent = runtime.snapshot().claude.requests.performance.recent_requests;
  assert.ok(recent.some(row => row.provider === ids[0]));assert.ok(recent.some(row => row.provider === ids[1]));
  assert.equal(calls.length, 5);
  const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1sAAAAASUVORK5CYII=", tool = { name: "read", input_schema: { type: "object" } };
  for (let i = 0; i < 2; i++) {
    const content = [{ type: "text", text: `image-${i}` }, { type: "image", source: { type: "base64", media_type: "image/png", data: picture } }];
    const response = await fetch(base + "/anthropic/v1/messages", { method: "POST", headers: headers("claude_app"), body: JSON.stringify({ model: list.data[i].id, messages: [{ role: "user", content }], tools: [tool], max_tokens: 4 }) });
    assert.equal(response.status, 200);await response.text();
    assert.equal(calls.at(-1).url, `https://${["one", "two"][i]}.test/v1/messages`);assert.equal(calls.at(-1).auth, `Bearer synthetic-${["one", "two"][i]}`);
    assert.deepEqual(calls.at(-1).body.messages[0].content, content);assert.deepEqual(calls.at(-1).body.tools, [tool]);
    const input = [{ role: "user", content: [{ type: "input_text", text: `image-${i}` }, { type: "input_image", image_url: `data:image/png;base64,${picture}` }] }];
    const nativeTool = { type: "function", name: "read", parameters: { type: "object", properties: {} } };
    const codex = await fetch(base + "/v1/responses", { method: "POST", headers: headers("codex"), body: JSON.stringify({ model: catalog.models[i].slug, input, tools: [nativeTool] }) });
    assert.equal(codex.status, 200);await codex.text();
    assert.equal(calls.at(-1).url, `https://${["one", "two"][i]}.test/v1/responses`);assert.equal(calls.at(-1).auth, `Bearer synthetic-${["one", "two"][i]}`);
    assert.deepEqual(calls.at(-1).body.input, input);assert.deepEqual(calls.at(-1).body.tools, [nativeTool]);
  }
  const codexClient = runtime.connections().clients.find(c => c.id === "codex");
  await runtime.manageConnections({ operation: "client", id: "codex", enabled: true, allowed: codexClient.allowed, deployments: [] });
  assert.equal(runtime.connections().clients.find(c => c.id === "codex").model_plan.models.length, 0);
  await runtime.action({ action: "switch", provider: ids[0] });
  assert.equal(runtime.selection().codex, ids[0]);assert.equal(runtime.connections().clients.find(c => c.id === "codex").deployments, null);
  assert.equal(calls.length, 9, "Empty selection and legacy switching make no upstream request");
});

test("authenticated Claude App health probes share a real result without caching failures or normal conversations", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-health-probe-")), env = { CCDX_M365: "0" };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let handler, calls = 0, status = 200, warming = true;
  const runtime = createProviderRuntime({ home, env, githubClient: {}, githubRegistry: { models: { data: [] } },
    secretStore: { set: async () => {}, get: async () => "synthetic-key", close() {} }, inspectDesktop: async () => false,
    configureClaude: () => ({ app: "configured" }), restoreClaude: () => ({ preserved: 0 }),
    createApi: options => createApiProvider({ ...options, networkFactory: async () => ({ close() {}, fetch: async (_url, init) => {
      if (init.method === "GET") return Response.json({ data: [{ id: "demo" }] });
      calls++;
      if (warming) { entered.resolve();await release.promise; }
      return status === 429 ? Response.json({ type: "error", error: { type: "rate_limit_error" } }, { status, headers: { "retry-after": "2" } })
        : Response.json({ id: "msg_synthetic", type: "message", role: "assistant", model: "demo", stop_reason: "max_tokens",
          content: [{ type: "thinking", thinking: "synthetic-probe-output", signature: "synthetic-probe-signature" }],
          usage: { input_tokens: 1, output_tokens: 1 } });
    } }) }) });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => { release.resolve();handler.cleanup?.();server.closeAllConnections();await new Promise(resolve => server.close(resolve));
    await runtime.close();fs.rmSync(home, { recursive: true, force: true }); });
  const saved = await runtime.manageConnections({ operation: "save_api", config: { name: "API", base_url: "https://example.test/v1",
    endpoints: { messages: "https://example.test/v1/messages" }, auth_header: "bearer", models: [{ id: "demo", protocols: ["messages"] }] },
    key: "synthetic-key", allowed: ["claude_app"] });
  const api = saved.providers.find(p => !p.builtin).id;
  await runtime.manageConnections({ operation: "client", id: "claude_app", enabled: true, source: api, allowed: [api] });
  const base = `http://127.0.0.1:${server.address().port}`, key = readClientGatewayKeys({ home, env }).claude_app;
  const state = async () => (await (await fetch(base + "/_ccdx/status")).json());
  const run = (content = ".", version = "2023-06-01") => fetch(base + "/anthropic/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": version },
    body: JSON.stringify({ model: "demo", max_tokens: 1, messages: [{ role: "user", content }] }),
  });
  const first = run();
  await entered.promise;
  const second = run();
  warming = false;release.resolve();
  assert.deepEqual(await Promise.all([first, second].map(async call => (await (await call).json()).id)), ["msg_synthetic", "msg_synthetic"]);
  assert.equal(calls, 1);
  const after = await state(), timeline = after.providers.claude.requests.performance.recent_requests;
  assert.equal(timeline.filter(row => row.purpose === "diagnostic").length, 2);
  const stored = timeline.find(row => row.context.health_probe_state === "stored");
  const reused = timeline.find(row => row.context.health_probe_reused === 1 && row.upstream_attempts === 0);
  assert.ok(stored && reused);
  assert.match(reused.context.health_probe_state, /^reused_(recent|inflight)$/);
  assert.equal(stored.context.health_probe_shape, "thinking_only");
  assert.equal(reused.context.health_probe_group, stored.context.health_probe_group);
  assert.doesNotMatch(JSON.stringify(timeline), /synthetic-probe-(output|signature)/);
  for (const suffix of ["", "/count_tokens"]) {
    const invalid = await fetch(base + "/anthropic/v1/messages" + suffix, {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2026-10-21" },
      body: JSON.stringify({ model: "demo", max_tokens: 4, messages: [], temperature: null }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.param, "temperature");
  }
  assert.equal(calls, 1, "new-version invalid requests do not reach the custom source");
  await (await run("A normal short conversation")).json();
  await (await run("A normal short conversation")).json();
  assert.equal(calls, 3);
  status = 429;
  const refused = await run(".", "2026-10-21");
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "2");
  assert.equal((await refused.json()).error.type, "rate_limit_error");
  assert.equal(calls, 4);
  const latest = (await state()).providers.claude.requests.performance.recent_requests;
  const failure = latest.find(row => row.context.health_probe_shape === "http_status");
  assert.equal(failure.context.health_probe_state, "not_stored");
  assert.notEqual(failure.context.health_probe_group, stored.context.health_probe_group);
  assert.equal(latest.filter(row => row.purpose === "conversation").every(row => row.context.health_probe_state === undefined), true);
});

test("empty managed Codex catalogs recover on-demand via singleflight, throttle failed retries, and record clean diagnostics", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-empty-catalog-recovery-")), env = { CCDX_M365: "0" };
  let clock = Date.parse("2026-12-10T20:00:00.000Z"), reads = 0, mode = "ok", gate = null, handler;
  const healthyCatalog = {
    data: [{ id: "gpt-5.5", vendor: "OpenAI", model_picker_enabled: true, supported_endpoints: ["/responses"] }],
  };
  const client = {
    cacheModelEndpoints() {},
    getCachedModelEndpoints: () => ["/responses"],
    listModels: async () => {
      reads++;
      if (gate) await gate.promise;
      if (mode === "fail") throw new Error("HTTP 503 upstream unavailable");
      return { status: 200, body: JSON.stringify(healthyCatalog) };
    },
  };
  const models = createProfileModelRuntime({ home, codexClient: client, log() {} });
  await models.initialize();
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const runtime = createProviderRuntime({
    home, env, corePort: server.address().port, now: () => clock,
    githubClient: client, githubRegistry: models.codexRegistry,
    refreshGithubCatalog: () => models.refreshCodex({ strict: true }),
    secretStore: { close() {} }, inspectDesktop: async () => false,
  });
  handler = createAdapterHandler({
    providerRuntime: runtime, modelRegistry: models.codexRegistry, dashboardOptions: { home, env },
    codexModelCatalog: { load: async () => ({ models: [{ slug: "gpt-5.5", supported_reasoning_levels: [{ effort: "medium", description: "Medium" }] }] }) },
  });
  t.after(async () => {
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await runtime.manageConnections({
    operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [{ source: "github", model: "gpt-5.5" }], default_model: "gpt-5.5",
  });
  // Simulate empty runtime catalog (e.g. cold restart when startup refresh failed).
  models.invalidateCatalog();
  reads = 0;
  mode = "fail";
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Failed on-demand recovery returns 503 ccdx_model_catalog_unavailable with Retry-After and clean telemetry.
  const firstFail = await fetch(base + "/v1/models?client_version=0.176.0");
  assert.equal(firstFail.status, 503);
  assert.equal(firstFail.headers.get("retry-after"), "5");
  assert.equal((await firstFail.json()).error.code, "ccdx_model_catalog_unavailable");
  assert.equal(reads, 1);

  // 2. Rapid retries within the 30s cooldown do not hammer upstream and record upstream_attempts: 0.
  clock += 1_000;
  const cooledFail = await fetch(base + "/v1/models?client_version=0.176.0");
  assert.equal(cooledFail.status, 503);
  assert.equal(cooledFail.headers.get("retry-after"), "5");
  assert.equal((await cooledFail.json()).error.code, "ccdx_model_catalog_unavailable");
  assert.equal(reads, 1);

  const statusPayload = await (await fetch(base + "/_ccdx/status")).json();
  const modelErrors = statusPayload.http_errors.recent.filter(row => row.route === "models");
  assert.equal(modelErrors.length, 2);
  for (const row of modelErrors) {
    assert.equal(row.http_status, 503);
    assert.equal(row.code, "ccdx_model_catalog_unavailable");
    assert.equal(row.target, "/v1/models");
    assert.equal(row.message, "The model catalog is temporarily unavailable.");
  }
  assert.deepEqual(modelErrors.map(row => row.upstream_attempts).sort((a, b) => a - b), [0, 1]);

  // 3. After cooldown expires, concurrent GET /v1/models requests coalesce into one upstream refresh and recover both raw and versioned responses.
  clock += 30_000;
  mode = "ok";
  gate = Promise.withResolvers();
  const pendingA = fetch(base + "/v1/models?client_version=0.176.0");
  const pendingB = fetch(base + "/v1/models");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reads, 2);
  gate.resolve();
  const [versioned, raw] = await Promise.all([pendingA, pendingB]);
  assert.equal(versioned.status, 200);
  assert.deepEqual((await versioned.json()).models.map(m => m.slug), ["gpt-5.5"]);
  assert.equal(raw.status, 200);
  assert.deepEqual((await raw.json()).data.map(m => m.id), ["gpt-5.5"]);
  assert.equal(reads, 2);

  // 4. Subsequent reads hit memory without extra upstream refreshes.
  const cached = await fetch(base + "/v1/models?client_version=0.176.0");
  assert.equal(cached.status, 200);
  assert.equal(reads, 2);
});

test("binding changes during an in-flight empty-catalog recovery return 409 superseded", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-empty-catalog-superseded-")), env = { CCDX_M365: "0" };
  let handler, pauseNext = false;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const catalogPayload = {
    data: [
      { id: "gpt-5.5", vendor: "OpenAI", model_picker_enabled: true, supported_endpoints: ["/responses"] },
      { id: "gpt-5.4", vendor: "OpenAI", model_picker_enabled: true, supported_endpoints: ["/responses"] },
    ],
  };
  const client = {
    cacheModelEndpoints() {},
    getCachedModelEndpoints: () => ["/responses"],
    listModels: async () => {
      if (pauseNext) {
        entered.resolve();
        await release.promise;
      }
      return { status: 200, body: JSON.stringify(catalogPayload) };
    },
  };
  const models = createProfileModelRuntime({ home, codexClient: client, log() {} });
  await models.initialize();
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const runtime = createProviderRuntime({
    home, env, corePort: server.address().port,
    githubClient: client, githubRegistry: models.codexRegistry,
    refreshGithubCatalog: () => models.refreshCodex({ strict: true }),
    secretStore: { close() {} }, inspectDesktop: async () => false,
  });
  handler = createAdapterHandler({ providerRuntime: runtime, modelRegistry: models.codexRegistry, dashboardOptions: { home, env } });
  t.after(async () => {
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await runtime.manageConnections({
    operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [{ source: "github", model: "gpt-5.5" }],
  });
  models.invalidateCatalog();
  pauseNext = true;
  const base = `http://127.0.0.1:${server.address().port}`;
  const inFlight = fetch(base + "/v1/models");
  await entered.promise;
  await runtime.manageConnections({
    operation: "client", id: "codex", enabled: true, allowed: ["github"],
    deployments: [],
  });
  release.resolve();
  const response = await inFlight;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "ccdx_model_catalog_superseded");
});

test("Copilot Responses and Chat Claude bridges classify stream errors, convert non-2xx 429s, expose specific 400s, and preserve headers", async () => {
  const parseSse = text => text.split("\n\n").filter(Boolean)
    .map(frame => JSON.parse(frame.split("\n").find(line => line.startsWith("data: ")).slice(6)));

  // #6: Responses bridge distinguishes transport error, incomplete EOF, and invalid JSON.
  const transportErr = Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET", syscall: "read" }) });
  const responsesClient = {
    async responses(body) {
      const prompt = body.input[0]?.content?.[0]?.text;
      if (prompt === "transport") {
        return new Response(new ReadableStream({
          pull() { throw transportErr; },
        }), { status: 200, headers: { "Content-Type": "text/event-stream", "x-github-request-id": "gh-req-transport" } });
      }
      if (prompt === "eof") {
        return new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream", "x-github-request-id": "gh-req-eof" } },
        );
      }
      if (prompt === "bad-json") {
        return new Response("data: {corrupt\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (prompt === "http-429") {
        return Response.json(
          { message: "API rate limit exceeded for ghu_secret_token_value" },
          { status: 429, headers: { "Retry-After": "18", "x-github-request-id": "gh-req-429" } },
        );
      }
      throw new Error(`Unexpected prompt: ${prompt}`);
    },
  };
  const rTransport = await copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "transport" }] });
  assert.equal(rTransport.headers.get("x-github-request-id"), "gh-req-transport");
  const rTransportEvents = parseSse(await rTransport.text());
  assert.equal(rTransportEvents.at(-1).type, "error");
  assert.equal(rTransportEvents.at(-1).error.code, "ccdx_upstream_stream_error");
  assert.equal(rTransportEvents.at(-1).error.diagnostic.code, "ECONNRESET");

  const rEof = await copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "eof" }] });
  assert.equal(rEof.headers.get("x-github-request-id"), "gh-req-eof");
  const rEofEvents = parseSse(await rEof.text());
  assert.equal(rEofEvents.at(-1).type, "error");
  assert.equal(rEofEvents.at(-1).error.code, "ccdx_upstream_stream_incomplete");

  const rBad = await copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "bad-json" }] });
  const rBadEvents = parseSse(await rBad.text());
  assert.equal(rBadEvents.at(-1).type, "error");
  assert.equal(rBadEvents.at(-1).error.code, "ccdx_copilot_messages_reply_invalid");

  // #7 & #15: Non-2xx GitHub 429 converts to sanitized Anthropic error, preserves Retry-After & request ID, and notifies admission.
  const admission = createSourceAdmission({ now: () => 2_000_000 });
  const admittedResponses = admission.wrap(responsesClient, () => ({ source: "github", account: "acct-429" }));
  const r429 = await copilotResponsesMessages(admittedResponses, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "http-429" }] }, { sourceBodyManaged: true });
  assert.equal(r429.status, 429);
  assert.equal(r429.headers.get("retry-after"), "18");
  assert.equal(r429.headers.get("x-github-request-id"), "gh-req-429");
  const r429Body = await r429.json();
  assert.equal(r429Body.type, "error");
  assert.equal(r429Body.error.type, "rate_limit_error");
  assert.doesNotMatch(r429Body.error.message, /ghu_secret/);
  assert.match(r429Body.error.message, /API rate limit exceeded/);
  assert.equal(admission.snapshot()[0].active, 0);
  admission.close();

  // #6, #7, #15 on Chat bridge: transport error, EOF, chunk.error with admission feedback, abort rethrow, and 429 conversion.
  const chatAdmission = createSourceAdmission({ now: () => 3_000_000 });
  const chatClient = {
    async chatCompletions(body, { signal } = {}) {
      const rawContent = body.messages[0]?.content;
      const prompt = Array.isArray(rawContent) ? rawContent[0]?.text : rawContent;
      if (prompt === "transport") {
        return new Response(new ReadableStream({
          pull() { throw transportErr; },
        }), { status: 200, headers: { "Content-Type": "text/event-stream", "x-github-request-id": "gh-chat-transport" } });
      }
      if (prompt === "eof") {
        return new Response(
          `data: ${JSON.stringify({ id: "c1", choices: [{ delta: { content: "hi" } }] })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (prompt === "chunk-error") {
        return new Response(
          `data: ${JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Chat busy ghu_secret_val" } })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream", "Retry-After": "15", "x-github-request-id": "gh-chat-err" } },
        );
      }
      if (prompt === "abort") {
        return new Response(new ReadableStream({
          pull() {
            const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
            if (signal?.aborted) return Promise.reject(abortErr);
            return new Promise((_, reject) => {
              signal?.addEventListener("abort", () => reject(abortErr), { once: true });
            });
          },
        }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (prompt === "http-429") {
        return Response.json(
          { error: { code: "rate_limit_exceeded", message: "Too many requests" } },
          { status: 429, headers: { "Retry-After": "9", "x-github-request-id": "gh-chat-429" } },
        );
      }
      throw new Error(`Unexpected chat prompt: ${prompt}`);
    },
  };
  const admittedChat = chatAdmission.wrap(chatClient, () => ({ source: "github", account: "acct-chat" }));

  const cTransport = await copilotMessages(chatClient, { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "transport" }] }, {}, "chat");
  assert.equal(cTransport.headers.get("x-github-request-id"), "gh-chat-transport");
  const cTransportEvents = parseSse(await cTransport.text());
  assert.equal(cTransportEvents.at(-1).error.code, "ccdx_upstream_stream_error");
  assert.equal(cTransportEvents.at(-1).error.diagnostic.code, "ECONNRESET");

  const cEof = await copilotMessages(chatClient, { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "eof" }] }, {}, "chat");
  const cEofEvents = parseSse(await cEof.text());
  assert.equal(cEofEvents.at(-1).error.code, "ccdx_upstream_stream_incomplete");

  const cErr = await copilotMessages(admittedChat, { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "chunk-error" }] }, { sourceBodyManaged: true }, "chat");
  assert.equal(cErr.headers.get("retry-after"), "15");
  assert.equal(cErr.headers.get("x-github-request-id"), "gh-chat-err");
  const cErrEvents = parseSse(await cErr.text());
  assert.equal(cErrEvents.length, 1);
  assert.equal(cErrEvents[0].error.type, "rate_limit_error");
  assert.doesNotMatch(cErrEvents[0].error.message, /ghu_secret/);
  assert.equal(chatAdmission.snapshot()[0].model_limits[0].model, "gpt-4o");
  assert.equal(chatAdmission.snapshot()[0].model_limits[0].reason, "rate");

  const c429Admission = createSourceAdmission({ now: () => 3_000_000 });
  const admittedChat429 = c429Admission.wrap(chatClient, () => ({ source: "github", account: "acct-chat-429" }));
  const c429 = await copilotMessages(admittedChat429, { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "http-429" }] }, { sourceBodyManaged: true }, "chat");
  assert.equal(c429.status, 429);
  assert.equal(c429.headers.get("retry-after"), "9");
  assert.equal(c429.headers.get("x-github-request-id"), "gh-chat-429");
  assert.equal((await c429.json()).error.type, "rate_limit_error");
  assert.equal(c429Admission.snapshot()[0].active, 0);
  c429Admission.close();

  const ac = new AbortController();
  const cAbort = await copilotMessages(chatClient, { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "abort" }] }, { signal: ac.signal }, "chat");
  const reader = cAbort.body.getReader();
  const reading = reader.read();
  ac.abort();
  await assert.rejects(reading, { name: "AbortError" });
  chatAdmission.close();

  // #13: Distinct local 400 validation codes, errorType, and param on both bridges.
  await assert.rejects(
    copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled" } }),
    error => error.statusCode === 400 && error.code === "ccdx_copilot_messages_thinking_unsupported" && error.errorType === "invalid_request_error" && error.param === "thinking",
  );
  await assert.rejects(
    copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", messages: [{ role: "user", content: "hi" }], output_config: { format: { type: "json_schema" } } }),
    error => error.statusCode === 400 && error.code === "ccdx_copilot_messages_output_format_unsupported" && error.param === "output_config.format",
  );
  await assert.rejects(
    copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", messages: [{ role: "user", content: "hi" }], top_k: 40 }),
    error => error.statusCode === 400 && error.code === "ccdx_copilot_messages_top_k_unsupported" && error.errorType === "invalid_request_error" && error.param === "top_k",
  );
  await assert.rejects(
    copilotMessages(chatClient, { model: "gpt-4o", messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled" } }, {}, "chat"),
    error => error.statusCode === 400 && error.code === "ccdx_copilot_messages_thinking_unsupported" && error.errorType === "invalid_request_error" && error.param === "thinking",
  );
});

test("Claude gateway failures record streamPerformance attempt_timings and classify stream vs upstream phases in failure history", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-phase-")), env = { CCDX_M365: "0" };
  let handler, mode = "stream_eof";
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runtime = createProviderRuntime({
    home, env, corePort: server.address().port,
    githubRegistry: { models: { data: [{ id: "mai-code-2.1", supported_endpoints: ["/responses"], capabilities: { supports: { tools: true } } }] } },
    githubClient: {
      async responses() {
        if (mode === "http_502") {
          return Response.json({ error: { code: "bad_gateway", message: "upstream down" } }, { status: 502, headers: { "x-github-request-id": "gh-502" } });
        }
        if (mode === "local_400") {
          throw new Error("should not reach upstream");
        }
        return new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream", "x-github-request-id": "gh-eof-1" } },
        );
      },
    },
    secretStore: { close() {} },
    inspectDesktop: async () => false,
    configureClaude: () => ({ app: "configured" }),
    restoreClaude: () => ({ preserved: 0 }),
  });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => {
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await runtime.manageConnections({
    operation: "client", id: "claude_app", enabled: true, allowed: ["github"],
    deployments: [{ source: "github", model: "mai-code-2.1" }],
  });
  const key = readClientGatewayKeys({ home, env }).claude_app;
  const post = body => fetch(base + "/anthropic/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

  // 1. Post-header stream EOF → classified as phase: "stream" (NOT "send") and preserves X-Upstream-Request-Id.
  mode = "stream_eof";
  const streamRes = await post({ model: "mai-code-2.1", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] });
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers.get("x-upstream-request-id"), "gh-eof-1");
  assert.match(await streamRes.text(), /ccdx_upstream_stream_incomplete/);

  // 2. Non-2xx 502 from GitHub → classified as phase: "upstream" with X-Upstream-Request-Id.
  mode = "http_502";
  const errRes = await post({ model: "mai-code-2.1", stream: false, max_tokens: 32, messages: [{ role: "user", content: "hi" }] });
  assert.equal(errRes.status, 502);
  assert.equal(errRes.headers.get("x-upstream-request-id"), "gh-502");
  await errRes.json();

  // 3. Local 400 validation → preserves specific code, invalid_request_error, param, and phase: "local".
  mode = "local_400";
  const badRes = await post({ model: "mai-code-2.1", stream: false, max_tokens: 32, thinking: { type: "enabled" }, messages: [{ role: "user", content: "hi" }] });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.error.type, "invalid_request_error");
  assert.equal(badBody.error.code, "ccdx_copilot_messages_thinking_unsupported");
  assert.equal(badBody.error.param, "thinking");

  const statusPayload = await (await fetch(base + "/_ccdx/status")).json();
  const phases = new Map(statusPayload.http_errors.history.groups.map(group => [group.phase, group.count]));
  assert.equal(phases.get("stream"), 1, "post-header Claude SSE failure must classify as stream, not send");
  assert.equal(phases.get("upstream"), 1, "non-2xx Copilot response must classify as upstream");
  assert.equal(phases.get("local"), 1, "local 400 rejection must classify as local");
  assert.equal(phases.get("send"), undefined);
  const localRow = statusPayload.http_errors.recent.find(row => row.code === "ccdx_copilot_messages_thinking_unsupported");
  assert.equal(localRow?.parameter, "thinking");
  assert.equal(typeof handler.flushFailureHistory, "function");
  await handler.flushFailureHistory();
});

test("translated unary Responses failures preserve both original provider status and normalized Claude status", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-status-evidence-")), env = { CCDX_M365: "0" };
  let handler, mode = "http_200_failed";
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runtime = createProviderRuntime({
    home, env, corePort: server.address().port,
    githubRegistry: {
      models: {
        data: [
          { id: "mai-code-2.1-body", supported_endpoints: ["/responses"], capabilities: { supports: { tools: true } } },
          { id: "mai-code-2.1-http", supported_endpoints: ["/responses"], capabilities: { supports: { tools: true } } },
        ],
      },
    },
    githubClient: {
      async responses() {
        markUpstreamStarted(false);
        if (mode === "http_200_failed") {
          markUpstreamHeaders(200);
          return Response.json(
            {
              id: "resp_failed_200",
              status: "failed",
              error: { code: "rate_limit_exceeded", message: "Upstream 200 body rate limit" },
            },
            { status: 200, headers: { "x-github-request-id": "gh-200-failed", "retry-after": "15" } },
          );
        }
        markUpstreamHeaders(429);
        return Response.json(
          { error: { code: "rate_limit_exceeded", message: "Upstream HTTP 429 rate limit" } },
          { status: 429, headers: { "x-github-request-id": "gh-429-http", "retry-after": "20" } },
        );
      },
    },
    secretStore: { close() {} },
    inspectDesktop: async () => false,
    configureClaude: () => ({ app: "configured" }),
    restoreClaude: () => ({ preserved: 0 }),
  });
  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => {
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await runtime.manageConnections({
    operation: "client", id: "claude_app", enabled: true, allowed: ["github"],
    deployments: [
      { source: "github", model: "mai-code-2.1-body" },
      { source: "github", model: "mai-code-2.1-http" },
    ],
  });
  const key = readClientGatewayKeys({ home, env }).claude_app;
  const post = (model, prompt) => fetch(base + "/anthropic/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, stream: false, max_tokens: 32, messages: [{ role: "user", content: prompt }] }),
  });

  // 1. Upstream HTTP 200 failed resource with rate_limit_exceeded -> client sees normalized 429.
  mode = "http_200_failed";
  const res200 = await post("mai-code-2.1-body", "body failure");
  assert.equal(res200.status, 429);
  const body200 = await res200.json();
  assert.equal(body200.type, "error");
  assert.equal(body200.error.type, "rate_limit_error");
  assert.equal(body200.error.code, "rate_limit_exceeded");

  // 2. Upstream HTTP 429 -> client also sees normalized 429.
  mode = "http_429";
  const res429 = await post("mai-code-2.1-http", "http failure");
  assert.equal(res429.status, 429);
  const body429 = await res429.json();
  assert.equal(body429.type, "error");
  assert.equal(body429.error.type, "rate_limit_error");
  assert.equal(body429.error.code, "rate_limit_exceeded");

  const statusPayload = await (await fetch(base + "/_ccdx/status")).json();
  const row200 = statusPayload.http_errors.recent.find(row => row.upstream_request_id === "gh-200-failed");
  const row429 = statusPayload.http_errors.recent.find(row => row.upstream_request_id === "gh-429-http");
  assert.ok(row200, "diagnostic row for HTTP 200 failed resource must be recorded");
  assert.ok(row429, "diagnostic row for HTTP 429 failure must be recorded");

  // Client-facing status is 429 for both, while original provider status and origin clearly distinguish them.
  assert.equal(row200.http_status, 429);
  assert.equal(row200.upstream_http_status, 200);
  assert.equal(row200.origin, "upstream_response");
  assert.equal(row200.event_type, "model.error");
  assert.equal(row200.attempt_timings?.at(-1)?.http_status, 200);
  assert.equal(row200.retry_after, "15");

  assert.equal(row429.http_status, 429);
  assert.equal(row429.upstream_http_status, undefined);
  assert.equal(row429.origin, "upstream_http");
  assert.equal(row429.event_type, "http.error");
  assert.equal(row429.attempt_timings?.at(-1)?.http_status, 429);
  assert.equal(row429.retry_after, "20");

  // Failure history separates post-200 response failure (stream) from HTTP 429 failure (upstream).
  const phases = new Map(statusPayload.http_errors.history.groups.map(group => [group.phase, group.count]));
  assert.equal(phases.get("stream"), 1);
  assert.equal(phases.get("upstream"), 1);

  // Claude stream performance recent_requests also preserves original attempt status vs client-facing status.
  const claudeRecent = runtime.claudePerformance.snapshot().recent_requests || [];
  const perf200 = claudeRecent.find(row => row.request_id === row200.request_id);
  const perf429 = claudeRecent.find(row => row.request_id === row429.request_id);
  assert.equal(perf200?.http_status, 429);
  assert.equal(perf200?.origin, "upstream_response");
  assert.equal(perf200?.attempts?.at(-1)?.http_status, 200);
  assert.equal(perf429?.http_status, 429);
  assert.equal(perf429?.origin, "upstream_http");
  assert.equal(perf429?.attempts?.at(-1)?.http_status, 429);
});

test("Claude MAI flushes deferred text after reasoning on response.failed, EOF, and transport error without regressing completed order", async () => {
  const frame = value => `data: ${JSON.stringify(value)}\n\n`;
  const parseSse = raw => raw.split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  const reasoning = { type: "reasoning", id: "rs_defer", summary: [], encrypted_content: "synthetic-cipher" };

  for (const scenario of ["failed", "eof", "transport"]) {
    const client = {
      async responses() {
        const prefix = [
          frame({ type: "response.output_item.added", output_index: 0, item: reasoning }),
          frame({ type: "response.output_item.done", output_index: 0, item: reasoning }),
          frame({ type: "response.output_text.delta", output_index: 1, item_id: "msg_1", content_index: 0, delta: "Hello " }),
          frame({ type: "response.output_text.delta", output_index: 1, item_id: "msg_1", content_index: 0, delta: "world" }),
        ];
        if (scenario === "failed") {
          prefix.push(frame({ type: "response.failed", response: { status: "failed", error: { code: "rate_limit_exceeded", message: "Upstream failed" } } }));
          return new Response(prefix.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (scenario === "eof") {
          return new Response(prefix.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        let sent = false;
        return new Response(new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(Buffer.from(prefix.join("")));
              return;
            }
            throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    };
    const res = await copilotResponsesMessages(client, {
      model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: scenario }],
    });
    const events = parseSse(await res.text());
    assert.equal(events[0].type, "message_start", scenario);
    assert.equal(events.some(e => e.type === "content_block_start" && e.content_block.type === "redacted_thinking"), false, scenario);
    const text = events.filter(e => e.type === "content_block_delta").map(e => e.delta.text).join("");
    assert.equal(text, "Hello world", scenario);
    assert.equal(events.at(-1).type, "error", scenario);
    if (scenario === "failed") assert.equal(events.at(-1).error.code, "rate_limit_exceeded");
    if (scenario === "eof") assert.equal(events.at(-1).error.code, "ccdx_upstream_stream_incomplete");
    if (scenario === "transport") assert.equal(events.at(-1).error.code, "ccdx_upstream_stream_error");
  }
});

test("Claude MAI accepts consecutive assistant parallel tool fragments and rejects incomplete tool results", async () => {
  const model = "mai-code-2.1";
  const opaqueReasoning = Buffer.from(JSON.stringify(["ccdx-copilot-reasoning-v1", model, "rs_par", "enc_par"])).toString("base64");
  const seenInputs = [];
  const client = {
    async responses(native) {
      seenInputs.push(native.input);
      return Response.json({
        id: "resp_par_ok", status: "completed",
        output: [{ type: "message", id: "msg_ok", role: "assistant", content: [{ type: "output_text", text: "both handled" }] }],
        usage: { input_tokens: 10, output_tokens: 4 },
      });
    },
  };
  const tools = [{ name: "lookup", input_schema: { type: "object" } }];
  const res = await copilotResponsesMessages(client, {
    model, tools, stream: false,
    messages: [
      { role: "user", content: "run two tools" },
      { role: "assistant", content: [{ type: "redacted_thinking", data: opaqueReasoning }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "lookup", input: { key: "a" } }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_b", name: "lookup", input: { key: "b" } }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_a", content: "res a" },
          { type: "tool_result", tool_use_id: "call_b", content: "res b" },
        ],
      },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seenInputs[0].slice(1).map(item => item.type), [
    "reasoning", "function_call", "function_call", "function_call_output", "function_call_output",
  ]);

  await assert.rejects(
    copilotResponsesMessages(client, {
      model, tools, stream: false,
      messages: [
        { role: "user", content: "run two tools" },
        { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "lookup", input: { key: "a" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_b", name: "lookup", input: { key: "b" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "res a" }] },
        { role: "assistant", content: "premature reply" },
      ],
    }),
    error => error.statusCode === 400 && error.code === "ccdx_copilot_messages_tool_results",
  );
});

test("Copilot Messages bridges preserve unary body read diagnostics and bare/typed rate-limit errors", async () => {
  const parseSse = raw => raw.split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));

  const undiciErr = new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  const bareErr = new Error("abrupt body cut");
  const timeout504Err = Object.assign(new Error("body timeout"), { statusCode: 504 });

  for (const [label, thrown, expectedCode, expectedStatus, expectedDiagCode] of [
    ["undici", undiciErr, "UND_ERR_SOCKET", 502, "UND_ERR_SOCKET"],
    ["bare", bareErr, "ccdx_upstream_response_read_error", 502, "unknown"],
    ["status504", timeout504Err, "ccdx_upstream_response_read_error", 504, "unknown"],
  ]) {
    const failingResponse = () => new Response(new ReadableStream({ pull() { throw thrown; } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
    await assert.rejects(
      copilotResponsesMessages({ async responses() { return failingResponse(); } }, {
        model: "mai-code-2.1", stream: false, messages: [{ role: "user", content: label }],
      }),
      error => error.statusCode === expectedStatus
        && error.code === expectedCode
        && error.transport?.phase === "response"
        && error.transport?.code === expectedDiagCode
        && error.cause === thrown,
    );
    await assert.rejects(
      copilotMessages({ async chatCompletions() { return failingResponse(); } }, {
        model: "gpt-4o", stream: false, messages: [{ role: "user", content: label }],
      }, {}, "chat"),
      error => error.statusCode === expectedStatus
        && error.code === expectedCode
        && error.transport?.phase === "response"
        && error.transport?.code === expectedDiagCode
        && error.cause === thrown,
    );
  }

  // Bare string rate_limit_exceeded preserves code and triggers admission cooldown.
  const admission = createSourceAdmission({ now: () => 5_000_000 });
  const bareClient = admission.wrap({
    async responses() {
      return new Response(`data: ${JSON.stringify({ error: "rate_limit_exceeded" })}\n\n`, {
        status: 200, headers: { "content-type": "text/event-stream" },
      });
    },
  }, () => ({ source: "github", account: "acct-bare-rl" }));
  const bareRes = await copilotResponsesMessages(bareClient, {
    model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "bare" }],
  }, { sourceBodyManaged: true });
  const bareEvents = parseSse(await bareRes.text());
  assert.equal(bareEvents[0].error.type, "rate_limit_error");
  assert.equal(bareEvents[0].error.code, "rate_limit_exceeded");
  assert.equal(admission.snapshot()[0].model_limits[0].reason, "rate");
  admission.close();

  // Generic safe code does not mask an explicit rate_limit_error type.
  const typedRes = await copilotResponsesMessages({
    async responses() {
      return Response.json({
        status: "failed",
        error: { type: "rate_limit_error", code: "vendor_busy_42", message: "Slow down" },
      });
    },
  }, { model: "mai-code-2.1", stream: false, messages: [{ role: "user", content: "typed" }] });
  assert.equal(typedRes.status, 429);
  const typedBody = await typedRes.json();
  assert.equal(typedBody.error.type, "rate_limit_error");
  assert.equal(typedBody.error.code, "vendor_busy_42");
});

test("Copilot Messages bridge aligns stream rate-limit classification with admission cooldown when generic codes are present", async () => {
  const parseSse = raw => raw.split("\n\n").filter(Boolean)
    .map(chunk => JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6)));

  const cases = [
    {
      label: "responses-object-type",
      bridge: "responses",
      model: "mai-code-2.1",
      payload: { type: "error", error: { type: "rate_limit_error", code: "upstream_error", message: "synthetic limit" } },
    },
    {
      label: "responses-bare-string",
      bridge: "responses",
      model: "mai-code-2.1",
      payload: { type: "error", error: "rate_limit_exceeded", code: "upstream_error", message: "synthetic limit" },
    },
    {
      label: "chat-bare-string",
      bridge: "chat",
      model: "gpt-4o",
      payload: { type: "error", error: "rate_limit_exceeded", code: "upstream_error", message: "synthetic limit" },
    },
  ];

  for (const scenario of cases) {
    let clock = 10_000_000;
    let upstreamCalls = 0;
    const admission = createSourceAdmission({ now: () => clock, waitTimeoutMs: 30_000 });
    const okReply = () => scenario.bridge === "responses"
      ? new Response([
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_after_cooldown", status: "completed",
            output: [{ type: "message", id: "msg_after", role: "assistant", content: [{ type: "output_text", text: "recovered" }] }],
            usage: { input_tokens: 5, output_tokens: 3 },
          },
        })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response([
        `data: ${JSON.stringify({ id: "chat_after", choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    const rawClient = {
      async responses() {
        upstreamCalls++;
        if (upstreamCalls === 1) {
          return new Response(`data: ${JSON.stringify(scenario.payload)}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream", "retry-after": "90" },
          });
        }
        return okReply();
      },
      async chatCompletions() {
        upstreamCalls++;
        if (upstreamCalls === 1) {
          return new Response(`data: ${JSON.stringify(scenario.payload)}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream", "retry-after": "90" },
          });
        }
        return okReply();
      },
    };
    const wrapped = admission.wrap(rawClient, () => ({ source: "github", account: `acct-${scenario.label}` }));
    const invoke = () => scenario.bridge === "responses"
      ? copilotResponsesMessages(wrapped, {
        model: scenario.model, stream: true, messages: [{ role: "user", content: scenario.label }],
      }, { sourceBodyManaged: true })
      : copilotMessages(wrapped, {
        model: scenario.model, stream: true, messages: [{ role: "user", content: scenario.label }],
      }, { sourceBodyManaged: true }, "chat");

    const first = await invoke();
    assert.equal(first.status, 200, scenario.label);
    assert.equal(first.headers.get("retry-after"), "90", scenario.label);
    const events = parseSse(await first.text());
    assert.equal(events.length, 1, scenario.label);
    assert.equal(events[0].type, "error", scenario.label);
    assert.equal(events[0].error.type, "rate_limit_error", scenario.label);
    assert.equal(events[0].error.code, "upstream_error", scenario.label);
    assert.equal(events[0].error.message, "synthetic limit", scenario.label);
    assert.equal(upstreamCalls, 1, scenario.label);

    const [groupSnapshot] = admission.snapshot();
    assert.equal(groupSnapshot.model_limits.length, 1, scenario.label);
    assert.equal(groupSnapshot.model_limits[0].reason, "rate", scenario.label);
    assert.equal(groupSnapshot.model_limits[0].retry_after_ms, 90_000, scenario.label);

    // Second request during advised cooldown stays local and does not hit upstream.
    clock += 10_000;
    await assert.rejects(
      invoke(),
      error => error.statusCode === 429 && error.code === "ccdx_source_limited" && error.retryAfterMs === 80_000,
      scenario.label,
    );
    assert.equal(upstreamCalls, 1, scenario.label);

    // After the cooldown expires, requests resume reaching upstream.
    clock += 80_000;
    const third = await invoke();
    assert.equal(third.status, 200, scenario.label);
    const recoveredEvents = parseSse(await third.text());
    assert.equal(recoveredEvents.at(-1).type, "message_stop", scenario.label);
    assert.equal(upstreamCalls, 2, scenario.label);
    admission.close();
  }
});
