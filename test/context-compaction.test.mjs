import test from "node:test";
import assert from "node:assert/strict";
import { planContextCompaction, compactionItems } from "../src/context-compaction-plan.mjs";
import { sealContextCompaction, openContextCompaction } from "../src/context-compaction-seal.mjs";
import { summaryRequest, readCompactionSummary } from "../src/context-compaction-wire.mjs";
import { createContextCompactionService, expandGatewayCompaction, COMPACTION_USAGE_RECORDED, isCompactionRequest } from "../src/context-compaction.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";
import { readBoundedResponseText } from "../src/upstream-body.mjs";

const limits = { inputLimit: 16000, outputAllowance: 1024 };
test("Messages compression preserves human instructions, tool pairing and the original body", () => {
  const body = { model: "m", system: "system retained", tools: [{ name: "lookup" }], messages: [
    { role: "user", content: "Keep the original requirements" },
    { role: "assistant", content: [{ type: "tool_use", id: "call-a", name: "lookup", input: { file: "a.mjs" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call-a", content: "Confirmed a.mjs; failed b.mjs. ".repeat(900) }] },
    { role: "user", content: "Summarize the prior work" },
  ] };
  const before = structuredClone(body), plan = planContextCompaction(body, { protocol: "messages", ...limits }), output = plan.rewrite("a.mjs succeeded; b.mjs failed");
  assert.equal(plan.selected_items, 2);assert.equal(plan.preserved_items, 2);assert.ok(plan.chunks.length > 1);
  assert.match(plan.chunks.join(""), /call-a/);assert.match(plan.chunks.join(""), /Confirmed a.mjs/);
  assert.strictEqual(output.messages[0], body.messages[0]);assert.strictEqual(output.messages.at(-1), body.messages.at(-1));
  assert.strictEqual(output.tools, body.tools);assert.equal(output.system, body.system);assert.deepEqual(body, before);
  assert.equal(output.messages.length, 3);assert.equal(plan.sizing, "utf8_bytes_not_token_count");
});

for (const protocol of ["responses", "chat", "gemini"]) test(`${protocol} preserves human content and complete tool cycles`, () => {
  const items = protocol === "responses" ? [{ type: "message", role: "user", content: "requirements" },
    { type: "function_call", call_id: "c", name: "lookup", arguments: "{}" }, { type: "function_call_output", call_id: "c", output: "verified fact" }, { type: "message", role: "user", content: "continue" }]
    : protocol === "chat" ? [{ role: "user", content: "requirements" }, { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c", content: "verified fact" }, { role: "user", content: "continue" }]
      : [{ role: "user", parts: [{ text: "requirements" }] }, { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "lookup", response: { fact: "verified fact" } } }] }, { role: "user", parts: [{ text: "continue" }] }];
  const body = protocol === "responses" ? { model: "m", input: items } : protocol === "gemini" ? { model: "m", request: { contents: items, generationConfig: { maxOutputTokens: 4096 } } } : { model: "m", messages: items };
  const plan = planContextCompaction(body, { protocol, ...limits }), output = compactionItems(plan.rewrite("verified fact"), protocol);
  assert.equal(plan.selected_items, 2);assert.strictEqual(output[0], items[0]);assert.strictEqual(output.at(-1), items.at(-1));assert.equal(output.length, 3);
});

test("signed blocks and unfinished tools are not separated or summarized", () => {
  const body = { messages: [{ role: "user", content: "start" }, { role: "assistant", content: "completed fact" },
    { role: "assistant", content: [{ type: "thinking", thinking: "opaque", signature: "signed" }, { type: "tool_use", id: "signed-call", name: "x", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "signed-call", content: "signed result" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "pending", name: "x", input: {} }] }, { role: "user", content: "compact" }] };
  const plan = planContextCompaction(body, { protocol: "messages", ...limits }), output = plan.rewrite("completed fact");
  assert.equal(plan.selected_items, 1);for (const index of [0, 2, 3, 4, 5]) assert.ok(output.messages.includes(body.messages[index]));
  assert.doesNotMatch(plan.chunks.join(""), /signed result|opaque|pending/);
});

test("Messages compression keeps fragmented redacted reasoning with its complete tool turn", () => {
  const reason = { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque-reasoning" }] };
  const text = { role: "assistant", content: [{ type: "text", text: "retrieving the result" }] };
  const call = { role: "assistant", content: [{ type: "tool_use", id: "redacted-call", name: "lookup", input: {} }] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "redacted-call", content: "output for the tool" }] };
  const body = { messages: [{ role: "user", content: "initial" }, { role: "assistant", content: "compressible" },
    { role: "user", content: "fetch one result" }, reason, text, call, result, { role: "user", content: "continue" }] };
  const plan = planContextCompaction(body, { protocol: "messages", ...limits });
  const rebuilt = plan.rewrite("compressible").messages;
  assert.equal(plan.selected_items, 1);
  assert.doesNotMatch(plan.chunks.join(""), /opaque-reasoning|redacted-call|output for the tool/);
  assert.deepEqual(rebuilt.slice(rebuilt.indexOf(reason), rebuilt.indexOf(reason) + 4), [reason, text, call, result]);
});

test("unknown windows, oversized workloads and protected-only histories fail without mutation", () => {
  const body = { messages: [{ role: "user", content: "keep" }, { role: "assistant", content: "x".repeat(100000) }, { role: "user", content: "keep" }] }, before = structuredClone(body);
  assert.throws(() => planContextCompaction(body, { protocol: "messages" }), { code: "ccdx_compaction_limit_unknown" });
  assert.throws(() => planContextCompaction(body, { protocol: "messages", inputLimit: 6000 }), { code: "ccdx_compaction_work_limit" });
  assert.throws(() => planContextCompaction({ messages: [body.messages[0]] }, { protocol: "messages", ...limits }), { code: "ccdx_compaction_protected_history" });
  assert.deepEqual(body, before);
});

test("the gateway seal is self-contained and rejects tampering or another connection", () => {
  const key = "a".repeat(64), scope = "client:source:revision:model", text = "Private continuation summary";
  const token = sealContextCompaction(text, { key, scope });assert.equal(openContextCompaction(token, { key, scope }), text);assert.ok(!token.includes(text));
  assert.notEqual(sealContextCompaction(text, { key, scope }), token);
  for (const [value, options] of [[token, { key: "b".repeat(64), scope }], [token, { key, scope: "another" }], [token.slice(0, -4) + "aaaa", { key, scope }], ["vendor:opaque", { key, scope }]])
    assert.throws(() => openContextCompaction(value, options), { code: "ccdx_compaction_state_invalid" });
});

test("summary jobs preserve the selected model and reasoning while carrying no executable tools", () => {
  for (const protocol of ["responses", "messages", "chat", "gemini"]) {
    const body = { model: "chosen", max_tokens: 128000, max_output_tokens: 128000, max_completion_tokens: 128000, thinking: { type: "adaptive" }, output_config: { effort: "high" },
      reasoning: { effort: "high" }, reasoning_effort: "high", tools: [{ name: "do-not-run" }], request: { generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } }, tools: [{ functionDeclarations: [] }] } };
    const output = summaryRequest(body, protocol, "quoted historical facts");assert.equal(output.model, "chosen");assert.equal(output.tools, undefined);
    if (protocol === "responses") assert.equal(output.reasoning.effort, "high");
    if (protocol === "messages") { assert.equal(output.output_config.effort, "high");assert.deepEqual(output.thinking, body.thinking); }
    if (protocol === "chat") assert.equal(output.reasoning_effort, "high");
    if (protocol === "gemini") { assert.equal(output.request.generationConfig.thinkingConfig.thinkingLevel, "HIGH");assert.equal(output.request.tools, undefined); }
  }
});

test("JSON and streaming summaries require a valid terminal and retain real zero usage", async () => {
  const json = await readCompactionSummary(Response.json({ type: "message", content: [{ type: "text", text: "fact" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0 } }), "messages");
  assert.equal(json.text, "fact");assert.equal(json.usage.input_tokens_details.cached_tokens, 0);
  const events = [{ type: "message_start", message: { usage: { input_tokens: 3 } } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fact" } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
  const stream = events => new Response(events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join(""), { headers: { "content-type": "text/event-stream" } });
  assert.equal((await readCompactionSummary(stream(events), "messages")).text, "fact");
  await assert.rejects(readCompactionSummary(stream(events.slice(0, -1)), "messages"), { code: "ccdx_compaction_result_invalid" });
  await assert.rejects(readCompactionSummary(Response.json({ choices: [{ index: 0, message: { content: "partial" }, finish_reason: "length" }] }), "chat"), { code: "ccdx_compaction_result_invalid" });
});

test("cancelling a stalled summary does not wait for a stalled source cancellation", async () => {
  const controller = new AbortController(), response = new Response(new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { return new Promise(() => {}); } }), { headers: { "content-type": "text/event-stream" } });
  const pending = readCompactionSummary(response, "chat", { signal: controller.signal }), rejected = assert.rejects(pending, { name: "AbortError" });
  setImmediate(() => controller.abort());await rejected;
});

const serviceInput = protocol => ({ body: protocol === "responses" ? { model: "m", input: [
  { type: "message", role: "user", content: "keep requirements" }, { type: "message", role: "assistant", content: "verified old work" }, { type: "message", role: "user", content: "continue" }] }
  : { model: "m", messages: [{ role: "user", content: "keep requirements" }, { role: "assistant", content: "verified old work" }, { role: "user", content: "compact" }] },
  protocol, scope: "client:source:revision:m", source: "api_test", client: "codex", key: "k".repeat(64), inputLimit: 16000 });
const sourceLimit = () => Response.json({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } }, { status: 400 });

test("same-source compression at limit one settles cancellation before acquiring its summary slot", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1 }), source = { source: "github" };let summaries = 0;
  const client = scheduler.wrap({ responses: async () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from("unsupported")); }, cancel() { return new Promise(() => {}); } }), { status: 404 }) }, () => source);
  try {
    const response = await createContextCompactionService({ recordUsageFn() {} }).run({ ...serviceInput("responses"), source: "github", options: { sourceBodyManaged: true }, native: client.responses,
      summarize: async (_text, options) => {
        summaries++;assert.equal(scheduler.snapshot()[0].queued, 0);
        const reply = await scheduler.run(source, async () => Response.json({ text: "summary" }), options);
        await readBoundedResponseText(reply, { maxBytes: 1024, signal: options.signal });return { text: "summary", usage: { input_tokens: 1, output_tokens: 1 } };
      } });
    assert.equal(response.status, 200);assert.equal(summaries, 1);assert.equal(scheduler.snapshot()[0].active, 0);
  } finally { scheduler.close(); }
});

test("an unresponsive legacy cancellation ends bounded recovery without queuing a summary", async () => {
  const scheduler = createSourceAdmission({ initialLimit: 1, waitTimeoutMs: 20 });let resume, summaries = 0;
  const cleanup = new Promise(resolve => { resume = resolve; });
  try {
    await assert.rejects(createContextCompactionService().run({ ...serviceInput("responses"),
      native: async () => { const response = await scheduler.run({ source: "github" }, async () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from("unsupported")); }, cancel() { return cleanup; } }), { status: 404 }));await new Promise(resolve => setImmediate(resolve));return response; },
      summarize: async () => { summaries++;return { text: "must not run" }; } }), { code: "ccdx_compaction_source_busy" });
    assert.equal(summaries, 0);assert.equal(scheduler.snapshot()[0].queued, 0);
  } finally { resume();await new Promise(resolve => setImmediate(resolve));scheduler.close(); }
});

test("native-first and disabled policies preserve responses and do not call a summary model", async () => {
  const service = createContextCompactionService(), response = Response.json({ native: true });let calls = 0;
  assert.strictEqual(await service.run({ ...serviceInput("responses"), native: async () => response, summarize: () => { calls++; } }), response);assert.equal(calls, 0);
  const disabled = createContextCompactionService({ enabled: () => false }), missing = new Response(null, { status: 404 });
  assert.strictEqual(await disabled.run({ ...serviceInput("responses"), native: async () => missing, summarize: () => { calls++; } }), missing);assert.equal(calls, 0);
});

test("Responses fallback returns a scoped seal, records usage once and learns only that connection", async () => {
  const records = [], service = createContextCompactionService({ recordUsageFn: value => records.push(value) });let native = 0;
  const input = { ...serviceInput("responses"), native: async () => { native++;return new Response(null, { status: 404 }); },
    summarize: async () => ({ text: "placeholder summary", usage: { input_tokens: 9, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } } }), restoreText: text => text.replace("placeholder", "private") };
  const response = await service.run(input), data = await response.json();assert.equal(response[COMPACTION_USAGE_RECORDED], true);assert.equal(data.usage.input_tokens, 9);assert.equal(data.usage.input_tokens_details.cached_tokens, 0);
  const sealed = data.output.find(item => item.type === "compaction");assert.ok(sealed);assert.doesNotMatch(JSON.stringify(data), /private summary/);
  const expanded = expandGatewayCompaction({ input: data.output }, input);assert.ok(JSON.stringify(expanded).includes("private summary"));assert.equal(expanded.input[0].content[0].text, "keep requirements");
  assert.throws(() => expandGatewayCompaction({ input: data.output }, { ...input, scope: "other" }), { code: "ccdx_compaction_state_invalid" });
  const vendor = { input: [{ type: "compaction", encrypted_content: "vendor-sealed" }] };assert.strictEqual(expandGatewayCompaction(vendor, input), vendor);
  await service.run(input);assert.equal(native, 1);assert.equal(records.length, 2);assert.ok(records.every(record => record.purpose === "compaction"));
  await service.run({ ...input, scope: "other-connection" });assert.equal(native, 2);
});

test("Messages recovery holds error admission until the one bounded retry and leaves input unchanged", async () => {
  const service = createContextCompactionService({ recordUsageFn() {} }), input = serviceInput("messages"), before = structuredClone(input.body), forwarded = [], calls = [];
  const response = await service.run({ ...input, options: { onUpstreamErrorHeaders: value => forwarded.push(value) },
    native: async (body, options) => { calls.push(body);if (calls.length === 1) { options.onUpstreamErrorHeaders(400);return sourceLimit(); }return Response.json({ type: "message", content: [{ type: "text", text: "summary" }] }); },
    summarize: async () => ({ text: "verified old work", usage: {} }) });
  assert.equal(response.status, 200);assert.equal(calls.length, 2);assert.deepEqual(input.body, before);assert.deepEqual(forwarded, []);
  assert.strictEqual(calls[1].messages[0], input.body.messages[0]);assert.equal(service.snapshot().last.usage_state, "partial");
});

test("auth, quota and unrelated parameter failures are not compressed or retried", async () => {
  for (const status of [400, 401, 403, 429, 500]) {
    let summaries = 0;const forwarded = [], response = Response.json({ error: { type: "invalid_request_error", message: "unrelated parameter" } }, { status, headers: { "retry-after": "17" } });
    const result = await createContextCompactionService().run({ ...serviceInput("messages"), native: async (_body, options) => { options.onUpstreamErrorHeaders(status);return response; },
      summarize: () => { summaries++; }, options: { onUpstreamErrorHeaders: status => forwarded.push(status) } });
    assert.strictEqual(result, response);assert.equal(summaries, 0);assert.deepEqual(forwarded, [status]);assert.equal(result.headers.get("retry-after"), "17");
  }
});

test("a failed compressed retry ends the gateway recovery instead of recursively compressing", async () => {
  let native = 0, summaries = 0;
  await assert.rejects(createContextCompactionService({ recordUsageFn() {} }).run({ ...serviceInput("messages"), native: async () => { native++;return sourceLimit(); },
    summarize: async () => { summaries++;return { text: "condensed", usage: {} }; } }), { code: "ccdx_compaction_still_rejected" });
  assert.equal(native, 2);assert.equal(summaries, 1);
});

test("application classification uses explicit protocol metadata", () => {
  assert.equal(isCompactionRequest("messages", {}, { "x-claude-code-request-class": "compaction" }), true);
  assert.equal(isCompactionRequest("messages", { messages: [{ role: "user", content: "compact the conversation" }] }), false);
  assert.equal(isCompactionRequest("gemini", { requestType: "summarization" }), true);assert.equal(isCompactionRequest("gemini", { requestType: "agent" }), false);
});

test("partial summary usage is retained once when the source stream fails", async () => {
  const records = [], service = createContextCompactionService({ recordUsageFn: value => records.push(value) });
  await assert.rejects(service.run({ ...serviceInput("messages"), native: async () => sourceLimit(), summarize: async (_text, options) => {
    options.onUsage({ input_tokens: 8, input_tokens_details: { cached_tokens: 0 } });throw new Error("stream ended");
  } }), { code: "ccdx_compaction_failed" });
  assert.equal(records.length, 1);assert.equal(records[0].usage.input_tokens, 8);assert.equal(records[0].usage.output_tokens, undefined);assert.equal(records[0].usage.cached_input_tokens, 0);
});

test("native authentication and local parameter exceptions retain their original status", async () => {
  for (const statusCode of [400, 401, 403, 429, 503]) {
    const error = Object.assign(new Error("native refusal"), { statusCode, code: "ccdx_api_refusal" });let summaries = 0;
    await assert.rejects(createContextCompactionService().run({ ...serviceInput("messages"), native: async () => { throw error; }, summarize() { summaries++; } }), value => value === error);
    assert.equal(summaries, 0);
  }
});

test("a failed terminal still exposes returned partial usage to the compression ledger", async () => {
  const samples = [], response = new Response('data: '+JSON.stringify({ type: "response.incomplete", response: { usage: { input_tokens: 17, output_tokens: 4 } } })+'\n\n', { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(readCompactionSummary(response, "responses", { onUsage: value => samples.push(value) }), { code: "ccdx_compaction_result_invalid" });
  assert.equal(samples.at(-1).input_tokens, 17);assert.equal(samples.at(-1).output_tokens, 4);
});

test("Copilot Chat compression requires its complete SSE terminator",async()=>{
  const frame='data: {"choices":[{"delta":{"content":"summary"},"finish_reason":"stop"}]}\n\n';
  const reply=body=>new Response(body,{headers:{"Content-Type":"text/event-stream"}});
  await assert.rejects(readCompactionSummary(reply(frame),"chat",{requireChatDone:true}),{code:"ccdx_compaction_result_invalid"});
  assert.equal((await readCompactionSummary(reply(frame+"data: [DONE]\n\n"),"chat",{requireChatDone:true})).text,"summary");
});

test("compaction summary insertion alternates roles for gemini and messages", () => {
  const gemBody = { model: "m", request: { contents: [
    { role: "user", parts: [{ text: "first user" }] },
    { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: { fact: "x".repeat(400) } } }] },
    { role: "user", parts: [{ text: "second user" }] },
  ] } };
  const gemPlan = planContextCompaction(gemBody, { protocol: "gemini", ...limits });
  const gemOut = compactionItems(gemPlan.rewrite("summary"), "gemini");
  assert.equal(gemOut.map(item => item.role).join(","), "user,model,user");

  const msgBody = { model: "m", messages: [
    { role: "user", content: "first user" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "lookup", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "y".repeat(400) }] },
    { role: "user", content: "second user" },
  ] };
  const msgPlan = planContextCompaction(msgBody, { protocol: "messages", ...limits });
  const msgOut = compactionItems(msgPlan.rewrite("summary"), "messages");
  assert.equal(msgOut.map(item => item.role).join(","), "user,assistant,user");
});

test("Messages compression inserts an assistant bridge when later assistant turns are omitted between human turns", () => {
  const body = { model: "m", messages: [
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "answer 1" },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "answer 2" },
    { role: "user", content: "turn 3" },
  ] };
  const plan = planContextCompaction(body, { protocol: "messages", ...limits });
  const out = compactionItems(plan.rewrite("summary"), "messages");
  assert.equal(out.map(item => item.role).join(","), "user,assistant,user,assistant,user");
});

test("compaction active slot is released if AbortSignal.any throws synchronously", async () => {
  const service = createContextCompactionService({ enabled: () => true });
  const body = { model: "m", input: [
    { type: "message", role: "user", content: "start" },
    { type: "message", role: "assistant", content: "old fact" },
    { type: "message", role: "user", content: "next" },
  ] };
  await assert.rejects(
    service.run({
      body,
      protocol: "responses",
      scope: "test",
      key: "k".repeat(32),
      source: "api",
      client: "codex",
      inputLimit: 16000,
      nativeCompaction: false,
      summarize: async () => ({ text: "sum" }),
      options: { signal: "not-a-signal" },
    }),
    { code: "ccdx_compaction_failed" },
  );
  assert.equal(service.snapshot().active_recoveries, 0);
});

test("Responses compression absorbs encrypted reasoning attached to a completed selected turn without leaking ciphertext or dropping protected reasoning", () => {
  const completedReasoning = { type: "reasoning", id: "rs_done", encrypted_content: "secret-completed-cipher", summary: [] };
  const pendingReasoning = { type: "reasoning", id: "rs_pending", encrypted_content: "secret-pending-cipher", summary: [] };
  const body = {
    model: "gpt-6.2-sol",
    input: [
      { type: "message", role: "user", content: "Inspect repository" },
      completedReasoning,
      { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "verified content" },
      pendingReasoning,
      { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
      { type: "message", role: "user", content: "Continue" },
    ],
  };
  const plan = planContextCompaction(body, { protocol: "responses", ...limits });
  assert.equal(plan.selected_items, 3);
  assert.equal(plan.preserved_items, 4);
  assert.doesNotMatch(plan.chunks.join(""), /secret-completed-cipher|secret-pending-cipher/);
  assert.match(plan.chunks.join(""), /verified content/);
  const output = plan.rewrite("read c1 verified").input;
  assert.equal(output.includes(completedReasoning), false);
  assert.equal(output.includes(pendingReasoning), true);
  assert.equal(output[0], body.input[0]);
  assert.equal(output[1].role, "assistant");
  assert.strictEqual(output[2], pendingReasoning);
  assert.strictEqual(output[3], body.input[5]);
  assert.strictEqual(output[4], body.input[6]);

  // Standalone encrypted reasoning with no selected assistant/tool turn remains protected.
  const standalone = {
    model: "gpt-6.2-sol",
    input: [
      { type: "message", role: "user", content: "start" },
      { type: "reasoning", id: "rs_only", encrypted_content: "keep-standalone", summary: [] },
      { type: "message", role: "user", content: "next" },
    ],
  };
  assert.throws(() => planContextCompaction(standalone, { protocol: "responses", ...limits }), { code: "ccdx_compaction_protected_history" });
});

test("Responses compression compresses plain-text agent_message items while keeping opaque/binary agent_message items protected", () => {
  const plainParts = {
    type: "agent_message",
    id: "amsg_parts",
    author: "worker",
    recipient: "root",
    content: [{ type: "output_text", text: "Completed static check on auth.mjs" }],
  };
  const plainString = {
    type: "agent_message",
    id: "amsg_str",
    author: "worker",
    recipient: "root",
    content: "All unit checks passed",
  };
  const sealedTop = {
    type: "agent_message",
    author: "root",
    recipient: "worker",
    encrypted_content: "opaque-delegated-task",
    content: [{ type: "input_text", text: "NEW_TASK" }],
  };
  const sealedPart = {
    type: "agent_message",
    author: "root",
    recipient: "worker",
    content: [{ type: "input_text", text: "NEW_TASK" }, { type: "encrypted_content", encrypted_content: "whole-task" }],
  };
  const imageAgent = {
    type: "agent_message",
    author: "reviewer",
    recipient: "root",
    content: [{ type: "input_text", text: "Screenshot attached" }, { type: "input_image", image_url: "data:image/png;base64,AA==" }],
  };

  // Transcript where all assistant turns are plain-text agent_message items compresses cleanly.
  const allAgentBody = {
    model: "gpt-5.6-sol",
    input: [
      { type: "message", role: "user", content: "Audit auth.mjs" },
      plainParts,
      plainString,
      { type: "message", role: "user", content: "Continue" },
    ],
  };
  const plan = planContextCompaction(allAgentBody, { protocol: "responses", ...limits });
  assert.equal(plan.selected_items, 2);
  assert.equal(plan.preserved_items, 2);
  assert.match(plan.chunks.join(""), /Completed static check on auth\.mjs/);
  assert.match(plan.chunks.join(""), /All unit checks passed/);
  const rewritten = plan.rewrite("auth.mjs audited").input;
  assert.equal(rewritten.length, 3);
  assert.strictEqual(rewritten[0], allAgentBody.input[0]);
  assert.strictEqual(rewritten[2], allAgentBody.input[3]);

  // Opaque/binary agent_message items remain protected and are never summarized or dropped.
  const mixedBody = {
    model: "gpt-5.6-sol",
    input: [
      { type: "message", role: "user", content: "Start" },
      plainParts,
      sealedTop,
      sealedPart,
      imageAgent,
      { type: "message", role: "user", content: "Next" },
    ],
  };
  const mixedPlan = planContextCompaction(mixedBody, { protocol: "responses", ...limits });
  assert.equal(mixedPlan.selected_items, 1);
  assert.doesNotMatch(mixedPlan.chunks.join(""), /opaque-delegated-task|whole-task|Screenshot attached/);
  const mixedOut = mixedPlan.rewrite("summary").input;
  assert.equal(mixedOut.includes(sealedTop), true);
  assert.equal(mixedOut.includes(sealedPart), true);
  assert.equal(mixedOut.includes(imageAgent), true);

  // Only opaque agent_message items still fail closed with ccdx_compaction_protected_history.
  assert.throws(
    () => planContextCompaction({
      model: "gpt-5.6-sol",
      input: [
        { type: "message", role: "user", content: "Start" },
        sealedTop,
        { type: "message", role: "user", content: "Next" },
      ],
    }, { protocol: "responses", ...limits }),
    { code: "ccdx_compaction_protected_history" },
  );
});

test("Responses compaction falls back to plain-text summary on vague param:input and Codex item schema 400/422 rejections without poisoning the native cache", async () => {
  const cases = [
    {
      label: "vague 400 param:input invalid_request_error",
      status: 400,
      payload: { error: { type: "invalid_request_error", param: "input", message: "Invalid input" } },
    },
    {
      label: "400 input[2].type enum rejection for agent_message",
      status: 400,
      payload: { error: { message: "input[2].type must be one of 'message', 'function_call', 'function_call_output'" } },
    },
    {
      label: "422 input[2].type enum rejection for custom_tool_call",
      status: 422,
      payload: { error: { type: "invalid_request_error", param: "input[2].type", message: "Invalid value: 'custom_tool_call'" } },
    },
    {
      label: "422 Unknown variant agent_message",
      status: 422,
      payload: { error: { message: "Unknown variant 'agent_message', expected one of 'message', 'function_call'" } },
    },
    {
      label: "400 Unsupported input item type",
      status: 400,
      payload: { error: { message: "Unsupported input item type" } },
    },
  ];

  for (const entry of cases) {
    const service = createContextCompactionService({ recordUsageFn() {} });
    let nativeCalls = 0;
    let summaryCalls = 0;
    const base = {
      ...serviceInput("responses"),
      body: {
        model: "m",
        input: [
          { type: "message", role: "user", content: "keep requirements" },
          { type: "agent_message", author: "worker", recipient: "root", content: [{ type: "output_text", text: "verified old work" }] },
          { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: "patch" },
          { type: "custom_tool_call_output", call_id: "c1", output: "patched ok" },
          { type: "message", role: "user", content: "continue" },
        ],
      },
    };
    const first = await service.run({
      ...base,
      native: async () => {
        nativeCalls++;
        return Response.json(entry.payload, { status: entry.status });
      },
      summarize: async () => {
        summaryCalls++;
        return { text: "plain-text fallback summary", usage: { input_tokens: 12, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } } };
      },
    });
    assert.equal(first.status, 200, entry.label);
    assert.equal(nativeCalls, 1, entry.label);
    assert.equal(summaryCalls, 1, entry.label);
    const data = await first.json();
    const sealed = data.output.find(item => item.type === "compaction");
    assert.ok(sealed?.encrypted_content.startsWith("ccdx-compaction-v1:"), entry.label);
    const expanded = expandGatewayCompaction({ input: data.output }, base);
    assert.match(JSON.stringify(expanded.input), /plain-text fallback summary/, entry.label);
    // Input-specific rejection must NOT poison the 60s native unavailable cache.
    assert.equal(service.snapshot().sources.some(source => source.native === "unavailable"), false, entry.label);

    const nativeAccepted = Response.json({
      id: "resp_native_ok",
      object: "response.compaction",
      output: [{ type: "compaction", id: "cmp_native", encrypted_content: "vendor-ok" }],
    });
    const second = await service.run({
      ...base,
      native: async () => {
        nativeCalls++;
        return nativeAccepted;
      },
      summarize: async () => assert.fail(`unexpected summary call on native-supported follow-up: ${entry.label}`),
    });
    assert.strictEqual(second, nativeAccepted, entry.label);
    assert.equal(nativeCalls, 2, entry.label);
  }
});

test("Responses compaction does NOT fall back on content policy, model, output-limit, or auth/rate-limit errors", async () => {
  const rejected = [
    { status: 400, payload: { error: { type: "invalid_request_error", param: "input", message: "Output blocked by content filtering policy" } } },
    { status: 400, payload: { error: { code: "content_policy_violation", param: "input", message: "Unsafe input" } } },
    { status: 400, payload: { error: { type: "invalid_request_error", param: "model", message: "The model 'gpt-99' does not exist" } } },
    { status: 400, payload: { error: { type: "invalid_request_error", param: "max_output_tokens", message: "max_output_tokens invalid; at most 4096" } } },
    { status: 400, payload: { error: { type: "invalid_request_error", message: "Too many tools; maximum number of tools is 128" } } },
    { status: 401, payload: { error: { type: "authentication_error", param: "input", message: "Invalid input" } } },
    { status: 403, payload: { error: { type: "permission_denied", param: "input", message: "Invalid input" } } },
    { status: 429, payload: { error: { type: "rate_limit_error", param: "input", message: "Invalid input" } } },
  ];
  for (const entry of rejected) {
    let summaries = 0;
    const forwarded = [];
    const upstream = Response.json(entry.payload, { status: entry.status });
    const result = await createContextCompactionService({ recordUsageFn() {} }).run({
      ...serviceInput("responses"),
      native: async (_body, options) => {
        options.onUpstreamErrorHeaders?.(entry.status);
        return upstream;
      },
      summarize: async () => { summaries++; return { text: "must not run" }; },
      options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
    });
    assert.strictEqual(result, upstream);
    assert.equal(summaries, 0);
    assert.deepEqual(forwarded, [entry.status]);
  }
});

test("Messages compaction does not fall back on vague param:input 400 errors", async () => {
  let summaries = 0;
  const upstream = Response.json({ error: { type: "invalid_request_error", param: "input", message: "Invalid input" } }, { status: 400 });
  const result = await createContextCompactionService({ recordUsageFn() {} }).run({
    ...serviceInput("messages"),
    native: async () => upstream,
    summarize: async () => { summaries++; return { text: "must not run" }; },
  });
  assert.strictEqual(result, upstream);
  assert.equal(summaries, 0);
});

test("Responses compaction forwards HTTP 422 structured content_policy_violation verbatim without summarizing or mutating native capability state", async () => {
  const cases = [
    {
      label: "type content_policy_violation with compaction_trigger message",
      payload: { error: { type: "content_policy_violation", message: "Unsupported parameter: compaction_trigger" } },
    },
    {
      label: "code content_policy_violation with /responses/compact message",
      payload: { error: { code: "content_policy_violation", type: "invalid_request_error", param: "input", message: "/responses/compact is not supported" } },
    },
    {
      label: "type content_policy_violation with input[0].type compaction_trigger message",
      payload: { error: { type: "content_policy_violation", param: "input[0].type", message: "Invalid value: 'compaction_trigger'" } },
    },
  ];

  for (const entry of cases) {
    // 1. Fresh service: native capability cache stays empty (not marked unavailable).
    const fresh = createContextCompactionService({ recordUsageFn() {} });
    let summaries = 0;
    const forwarded = [];
    const upstream = Response.json(entry.payload, { status: 422 });
    const result = await fresh.run({
      ...serviceInput("responses"),
      native: async (_body, options) => {
        options.onUpstreamErrorHeaders?.(422);
        return upstream;
      },
      summarize: async () => { summaries++; return { text: "must not run" }; },
      options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
    });
    assert.strictEqual(result, upstream, entry.label);
    assert.equal(result.status, 422, entry.label);
    assert.deepEqual(await result.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.equal(fresh.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(fresh.snapshot().sources, [], entry.label);
    assert.deepEqual(forwarded, [422], entry.label);

    // 2. Service with established http_accepted native capability keeps it unchanged (never flipped to unavailable).
    const established = createContextCompactionService({ recordUsageFn() {} });
    const okRes = Response.json({
      id: "resp_native_ok",
      object: "response.compaction",
      output: [{ type: "compaction", id: "cmp_native", encrypted_content: "vendor-ok" }],
    });
    assert.strictEqual(await established.run({
      ...serviceInput("responses"),
      native: async () => okRes,
      summarize: async () => assert.fail("unexpected summarize on accepted native call"),
    }), okRes);
    const beforeSources = structuredClone(established.snapshot().sources);
    assert.equal(beforeSources.length, 1, entry.label);
    assert.equal(beforeSources[0].native, "http_accepted", entry.label);

    const rejected = Response.json(entry.payload, { status: 422 });
    const second = await established.run({
      ...serviceInput("responses"),
      native: async () => rejected,
      summarize: async () => { summaries++; return { text: "must not run" }; },
    });
    assert.strictEqual(second, rejected, entry.label);
    assert.equal(second.status, 422, entry.label);
    assert.deepEqual(await second.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.equal(established.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(established.snapshot().sources, beforeSources, entry.label);
  }
});

test("Responses compaction forwards HTTP 400 content-filter text rejections verbatim without summarizing or mutating native capability state", async () => {
  const cases = [
    {
      label: "Content filter: blocked",
      payload: { error: { type: "invalid_request_error", param: "input", message: "Content filter: blocked" } },
    },
    {
      label: "content_filter: blocked",
      payload: { error: { type: "invalid_request_error", param: "input", message: "content_filter: blocked" } },
    },
    {
      label: "Input validation failed: content filter blocked this request",
      payload: { error: { type: "invalid_request_error", param: "input", message: "Input validation failed: content filter blocked this request" } },
    },
  ];

  for (const entry of cases) {
    // 1. Fresh service: passes through HTTP 400 verbatim, triggers 0 summary calls, leaves capability cache empty.
    const fresh = createContextCompactionService({ recordUsageFn() {} });
    let summaries = 0;
    const forwarded = [];
    const upstream = Response.json(entry.payload, { status: 400 });
    const result = await fresh.run({
      ...serviceInput("responses"),
      native: async (_body, options) => {
        options.onUpstreamErrorHeaders?.(400);
        return upstream;
      },
      summarize: async () => { summaries++; return { text: "must not run" }; },
      options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
    });
    assert.strictEqual(result, upstream, entry.label);
    assert.equal(result.status, 400, entry.label);
    assert.deepEqual(await result.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.equal(fresh.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(fresh.snapshot().sources, [], entry.label);
    assert.deepEqual(forwarded, [400], entry.label);

    // 2. Service with established http_accepted native capability keeps it unchanged.
    const established = createContextCompactionService({ recordUsageFn() {} });
    const okRes = Response.json({
      id: "resp_native_ok",
      object: "response.compaction",
      output: [{ type: "compaction", id: "cmp_native", encrypted_content: "vendor-ok" }],
    });
    assert.strictEqual(await established.run({
      ...serviceInput("responses"),
      native: async () => okRes,
      summarize: async () => assert.fail("unexpected summarize on accepted native call"),
    }), okRes);
    const beforeSources = structuredClone(established.snapshot().sources);
    assert.equal(beforeSources.length, 1, entry.label);
    assert.equal(beforeSources[0].native, "http_accepted", entry.label);

    const rejected = Response.json(entry.payload, { status: 400 });
    const second = await established.run({
      ...serviceInput("responses"),
      native: async () => rejected,
      summarize: async () => { summaries++; return { text: "must not run" }; },
    });
    assert.strictEqual(second, rejected, entry.label);
    assert.equal(second.status, 400, entry.label);
    assert.deepEqual(await second.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.equal(established.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(established.snapshot().sources, beforeSources, entry.label);
  }
});

test("Responses compaction forwards HTTP 400/422 structured content_filter/policy_violation/safety rejections verbatim without summarizing", async () => {
  const cases = [
    {
      label: "400 code=content_filter type=invalid_request_error param=input",
      status: 400,
      payload: { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed" } },
    },
    {
      label: "422 code=content_filter type=invalid_request_error param=input",
      status: 422,
      payload: { error: { code: "content_filter", type: "invalid_request_error", param: "input", message: "Input validation failed" } },
    },
    {
      label: "400 swapped code=invalid_request_error type=content_filter param=input",
      status: 400,
      payload: { error: { code: "invalid_request_error", type: "content_filter", param: "input", message: "Input validation failed" } },
    },
    {
      label: "400 code=policy_violation type=invalid_request_error param=input",
      status: 400,
      payload: { error: { code: "policy_violation", type: "invalid_request_error", param: "input", message: "Input validation failed" } },
    },
    {
      label: "422 swapped code=invalid_request_error type=policy_violation param=input",
      status: 422,
      payload: { error: { code: "invalid_request_error", type: "policy_violation", param: "input", message: "Input validation failed" } },
    },
    {
      label: "400 code=safety type=invalid_request_error param=input",
      status: 400,
      payload: { error: { code: "safety", type: "invalid_request_error", param: "input", message: "Input validation failed" } },
    },
    {
      label: "422 swapped code=invalid_request_error type=safety param=input",
      status: 422,
      payload: { error: { code: "invalid_request_error", type: "safety", param: "input", message: "Input validation failed" } },
    },
  ];

  for (const entry of cases) {
    const fresh = createContextCompactionService({ recordUsageFn() {} });
    let summaries = 0;
    const forwarded = [];
    const upstream = Response.json(entry.payload, { status: entry.status });
    const result = await fresh.run({
      ...serviceInput("responses"),
      native: async (_body, options) => {
        options.onUpstreamErrorHeaders?.(entry.status);
        return upstream;
      },
      summarize: async () => { summaries++; return { text: "must not run" }; },
      options: { onUpstreamErrorHeaders: status => forwarded.push(status) },
    });
    assert.strictEqual(result, upstream, entry.label);
    assert.equal(result.status, entry.status, entry.label);
    assert.deepEqual(await result.json(), entry.payload, entry.label);
    assert.equal(summaries, 0, entry.label);
    assert.equal(fresh.snapshot().summary_calls, 0, entry.label);
    assert.deepEqual(fresh.snapshot().sources, [], entry.label);
    assert.deepEqual(forwarded, [entry.status], entry.label);
  }
});

test("compaction budgets apply outputAllowance to contextWindow without subtracting it again from promptLimit", async () => {
  const history = text => ({
    model: "m",
    messages: [
      { role: "user", content: "keep requirements" },
      { role: "assistant", content: text },
      { role: "user", content: "compact" },
    ],
  });

  // min(promptLimit=16000, contextWindow=32000 - outputAllowance=12000) - 4096 = 11904.
  const shortPlan = planContextCompaction(history("short verified work"), {
    protocol: "chat",
    promptLimit: 16_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
  });
  assert.equal(shortPlan.chunks.length, 1);

  const boundedByPrompt = planContextCompaction(history("a".repeat(14_000)), {
    protocol: "chat",
    promptLimit: 16_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
  });
  assert.equal(boundedByPrompt.chunks.length, 2);
  assert.ok(boundedByPrompt.chunks.every(chunk => Buffer.byteLength(chunk) <= 11_904));

  // When contextWindow - outputAllowance (20000) is smaller than promptLimit (25000), contextWindow - outputAllowance wins (budget = 15904).
  const boundedByContext = planContextCompaction(history("b".repeat(17_000)), {
    protocol: "chat",
    promptLimit: 25_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
  });
  assert.equal(boundedByContext.chunks.length, 2);
  assert.ok(boundedByContext.chunks.every(chunk => Buffer.byteLength(chunk) <= 15_904));

  // Independent promptLimit without a contextWindow still does not subtract outputAllowance.
  const promptOnly = planContextCompaction(history("short verified work"), {
    protocol: "chat",
    promptLimit: 16_000,
    outputAllowance: 12_000,
  });
  assert.equal(promptOnly.chunks.length, 1);

  // When outputAllowance leaves too little contextWindow room (32000 - 30000 - 4096 < 1024), fail closed with 422.
  assert.throws(() => planContextCompaction(history("short verified work"), {
    protocol: "chat",
    promptLimit: 16_000,
    contextWindow: 32_000,
    outputAllowance: 30_000,
  }), { code: "ccdx_compaction_budget_unavailable", statusCode: 422 });

  // Upstream prompt/input limits tighten promptLimit only; total context limits tighten contextWindow.
  for (const upstreamBody of [
    { error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } },
    { error: { message: "The input token count (20000) exceeds the maximum number of tokens allowed (16000)." } },
    { error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token limit exceeded", maximum: 16_000 } },
  ]) {
    let calls = 0;
    const response = await createContextCompactionService({ recordUsageFn() {} }).run({
      body: history("verified work"),
      protocol: "chat",
      scope: "client:source:revision:m",
      source: "github",
      client: "gemini",
      promptLimit: 16_000,
      contextWindow: 32_000,
      outputAllowance: 12_000,
      native: async () => ++calls === 1
        ? Response.json(upstreamBody, { status: 400 })
        : Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }),
      summarize: async () => ({ text: "condensed", usage: { input_tokens: 5, output_tokens: 2 } }),
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
  }

  await assert.rejects(() => createContextCompactionService({ recordUsageFn() {} }).run({
    body: history("verified work"),
    protocol: "chat",
    scope: "client:source:revision:m",
    source: "github",
    client: "gemini",
    promptLimit: 16_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
    native: async () => Response.json({
      error: { code: "context_length_exceeded", message: "This model's maximum context length is 16000 tokens. However, you requested 20000 tokens." },
    }, { status: 400 }),
    summarize: async () => ({ text: "must not run", usage: {} }),
  }), { code: "ccdx_compaction_budget_unavailable", statusCode: 422 });

  // Copilot's real prompt-limit prose without a structured maximum field enables recovery when catalog limits are missing.
  let missingCatalogSummaries = 0;
  const recoveredMissingCatalog = await createContextCompactionService({ recordUsageFn() {} }).run({
    body: history("verified work"),
    protocol: "chat",
    scope: "client:source:revision:copilot-missing-catalog",
    source: "github",
    client: "codex",
    outputAllowance: 12_000,
    native: async () => missingCatalogSummaries === 0
      ? Response.json({ error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1118193 exceeds the limit of 872000" } }, { status: 400 })
      : Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }),
    summarize: async () => {
      missingCatalogSummaries++;
      return { text: "condensed", usage: { input_tokens: 5, output_tokens: 2 } };
    },
  });
  assert.equal(recoveredMissingCatalog.status, 200);
  assert.equal(missingCatalogSummaries, 1);

  // Stale oversized catalog promptLimit is tightened by Copilot's reported prompt limit (16000 -> 2 chunks for 14000B transcript) without subtracting outputAllowance.
  const staleChunkSizes = [];
  const recoveredStaleCatalog = await createContextCompactionService({ recordUsageFn() {} }).run({
    body: history("a".repeat(14_000)),
    protocol: "chat",
    scope: "client:source:revision:copilot-stale-catalog",
    source: "github",
    client: "codex",
    promptLimit: 1_000_000,
    contextWindow: 1_200_000,
    outputAllowance: 12_000,
    native: async () => staleChunkSizes.length === 0
      ? Response.json({ error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token count of 1118193 exceeds the limit of 16000" } }, { status: 400 })
      : Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }),
    summarize: async (chunk) => {
      staleChunkSizes.push(Buffer.byteLength(chunk));
      return { text: "condensed", usage: { input_tokens: 5, output_tokens: 2 } };
    },
  });
  assert.equal(recoveredStaleCatalog.status, 200);
  // Two segment summaries + one combine summary proves the 16000 prompt limit tightened the stale 1,000,000 catalog limit.
  assert.equal(staleChunkSizes.length, 3);

  // Context-window "exceeds the context window limit of 16000" still subtracts outputAllowance (16000 - 12000 - 4096 < 1024 -> 422).
  await assert.rejects(() => createContextCompactionService({ recordUsageFn() {} }).run({
    body: history("verified work"),
    protocol: "chat",
    scope: "client:source:revision:context-exceeds-limit",
    source: "github",
    client: "codex",
    promptLimit: 25_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
    native: async () => Response.json({
      error: { code: "context_window_exceeded", message: "Your request exceeds the context window limit of 16000 tokens." },
    }, { status: 400 }),
    summarize: async () => ({ text: "must not run", usage: {} }),
  }), { code: "ccdx_compaction_budget_unavailable", statusCode: 422 });

  // Unit-suffixed upstream limits (128k / 1M) are not truncated to 128/1 and fall back safely to catalog limits instead of 422.
  for (const [label, payload] of [
    ["exceeds 128k", { error: { code: "context_length_exceeded", message: "prompt token count exceeds the limit of 128k" } }],
    ["maximum context length 128k", { error: { code: "context_length_exceeded", message: "This model's maximum context length is 128k tokens." } }],
    ["at most 1M tokens", { error: { code: "context_length_exceeded", message: "Your input must be at most 1M tokens." } }],
  ]) {
    let calls = 0;
    const response = await createContextCompactionService({ recordUsageFn() {} }).run({
      body: history("verified work"),
      protocol: "chat",
      scope: `client:source:revision:suffixed-${label}`,
      source: "github",
      client: "codex",
      promptLimit: 100_000,
      contextWindow: 128_000,
      outputAllowance: 12_000,
      native: async () => ++calls === 1
        ? Response.json(payload, { status: 400 })
        : Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }),
      summarize: async () => ({ text: "condensed", usage: { input_tokens: 5, output_tokens: 2 } }),
    });
    assert.equal(response.status, 200, label);
    assert.equal(calls, 2, label);
  }

  // Mixed context-window / maximum-context-length + prompt-limit messages tighten promptLimit only (without subtracting outputAllowance: 12000).
  for (const [label, payload] of [
    ["context window + prompt limit", {
      error: {
        code: "invalid_request_body",
        message: "The model context window is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000.",
      },
    }],
    ["maximum context length + prompt limit (invalid_request_body)", {
      error: {
        code: "invalid_request_body",
        message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000.",
      },
    }],
    ["maximum context length + prompt limit (context_length_exceeded)", {
      error: {
        code: "context_length_exceeded",
        message: "Maximum context length is 128000 tokens; prompt token count of 140000 exceeds the limit of 16000.",
      },
    }],
  ]) {
    const mixedClauseChunkSizes = [];
    const mixedClauseResponse = await createContextCompactionService({ recordUsageFn() {} }).run({
      body: history("a".repeat(14_000)),
      protocol: "chat",
      scope: `client:source:revision:mixed-${label}`,
      source: "github",
      client: "codex",
      promptLimit: 100_000,
      contextWindow: 128_000,
      outputAllowance: 12_000,
      native: async () => mixedClauseChunkSizes.length === 0
        ? Response.json(payload, { status: 400 })
        : Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }),
      summarize: async (chunk) => {
        mixedClauseChunkSizes.push(Buffer.byteLength(chunk));
        return { text: "condensed", usage: { input_tokens: 5, output_tokens: 2 } };
      },
    });
    assert.equal(mixedClauseResponse.status, 200, label);
    // Two segment summaries + one combine summary confirms 16000 tightened promptLimit without failing 422 against outputAllowance: 12000.
    assert.equal(mixedClauseChunkSizes.length, 3, label);
  }

  // Context-only multi-sentence OpenAI maximum context length still tightens contextWindow and subtracts outputAllowance (16000 - 12000 - 4096 < 1024 -> 422).
  await assert.rejects(() => createContextCompactionService({ recordUsageFn() {} }).run({
    body: history("verified work"),
    protocol: "chat",
    scope: "client:source:revision:context-only-multi-sentence",
    source: "github",
    client: "codex",
    promptLimit: 25_000,
    contextWindow: 32_000,
    outputAllowance: 12_000,
    native: async () => Response.json({
      error: {
        type: "invalid_request_error",
        message: "Maximum context length is 16000 tokens. However, your messages resulted in 20000 tokens.",
      },
    }, { status: 400 }),
    summarize: async () => ({ text: "must not run", usage: {} }),
  }), { code: "ccdx_compaction_budget_unavailable", statusCode: 422 });
});
