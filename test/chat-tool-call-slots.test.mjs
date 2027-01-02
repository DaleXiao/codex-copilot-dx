import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatToolCallSlotResolver } from "../src/stream-contract.mjs";
import { forwardToChat } from "../src/responses-bridge.mjs";
import { copilotMessages } from "../src/copilot-messages.mjs";
import { chatStreamToAntigravity } from "../src/antigravity-chat-bridge.mjs";
import { trackSourceResponse } from "../src/source-response.mjs";

function sseResponse(chunks, headers = { "content-type": "text/event-stream" }) {
  const wire = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(wire, { status: 200, headers });
}

function parseAnthropicSse(text) {
  return text
    .split("\n\n")
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => {
      const lines = block.split("\n");
      const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
      const data = lines.find(line => line.startsWith("data:"))?.slice(5).trim();
      return { event, data: data ? JSON.parse(data) : null };
    });
}

test("createChatToolCallSlotResolver isolates reused indices, missing indices, and enforces limits", () => {
  // 1. Reused raw index with distinct IDs allocates distinct slots and rebinds continuations.
  const reused = createChatToolCallSlotResolver();
  assert.equal(reused({ index: 0, id: "call_a" }), 0);
  assert.equal(reused({ index: 0 }), 0);
  assert.equal(reused({ index: 0, id: "call_a" }), 0);
  assert.equal(reused({ index: 0, id: "call_b" }), 1);
  assert.equal(reused({ index: 0 }), 1);

  // 2. Late-arriving ID attaches to an unlabelled slot before a later distinct ID forks a new slot.
  const lateId = createChatToolCallSlotResolver();
  assert.equal(lateId({ index: 0 }), 0);
  assert.equal(lateId({ index: 0, id: "call_late" }), 0);
  assert.equal(lateId({ index: 0, id: "call_late" }), 0);
  assert.equal(lateId({ index: 0, id: "call_next" }), 1);

  // 3. Distinct raw indices with identical upstream IDs remain isolated.
  const sameIdDifferentIndex = createChatToolCallSlotResolver();
  assert.equal(sameIdDifferentIndex({ index: 0, id: "fc_0" }), 0);
  assert.equal(sameIdDifferentIndex({ index: 1, id: "fc_0" }), 1);

  // 4. Missing index (undefined / null) matches by upstream ID or falls back to lastSlot.
  const missing = createChatToolCallSlotResolver();
  assert.equal(missing({ id: "call_a" }), 0);
  assert.equal(missing({}), 0);
  assert.equal(missing({ index: null, id: "call_b" }), 1);
  assert.equal(missing({ index: undefined }), 1);
  assert.equal(missing({ id: "call_a" }), 0);
  assert.equal(missing({}), 0);

  // 5. Missing index + missing ID on the very first fragment allocates slot 0 and reuses it.
  const anonymous = createChatToolCallSlotResolver();
  assert.equal(anonymous({}), 0);
  assert.equal(anonymous({}), 0);

  // 6. requireIndex rejects missing indices.
  const strict = createChatToolCallSlotResolver({ requireIndex: true });
  assert.throws(() => strict({ id: "call_a" }), { statusCode: 502, code: "upstream_tool_index_invalid" });
  assert.throws(() => strict({ index: null, id: "call_a" }), { statusCode: 502, code: "upstream_tool_index_invalid" });

  // 7. Explicit invalid indices and non-object fragments are rejected.
  const checked = createChatToolCallSlotResolver({ maxSlots: 2, maxRawIndex: 3 });
  for (const bad of [null, "bad", { index: -1 }, { index: NaN }, { index: 1.5 }, { index: Infinity }, { index: "0" }, { index: 4 }]) {
    assert.throws(() => checked(bad), { statusCode: 502, code: "upstream_tool_index_invalid" });
  }

  // 8. maxSlots cap applies even when reusing index 0.
  assert.equal(checked({ index: 0, id: "c1" }), 0);
  assert.equal(checked({ index: 0, id: "c2" }), 1);
  assert.throws(() => checked({ index: 0, id: "c3" }), { statusCode: 502, code: "upstream_tool_calls_limit" });
});

test("Chat-to-Responses isolates parallel tool calls with reused index 0 and missing indices", async () => {
  const reusedChunks = [
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  const reusedEvents = [];
  const reusedOk = await forwardToChat(
    { model: "gpt-4o", messages: [], tools: [{ type: "function", function: { name: "read_file" } }] },
    async (event, data) => reusedEvents.push({ event, data }),
    () => {},
    (status, message) => assert.fail(`unexpected error ${status}: ${message}`),
    { chatCompletionsFn: async () => sseResponse(reusedChunks) },
  );
  assert.equal(reusedOk, true);
  const reusedOutput = reusedEvents.find(({ event }) => event === "response.completed").data.response.output;
  assert.equal(reusedOutput.length, 2);
  assert.deepEqual(reusedOutput.map(item => [item.call_id, item.name, JSON.parse(item.arguments)]), [
    ["call_a", "read_file", { path: "a.txt" }],
    ["call_b", "read_file", { path: "b.txt" }],
  ]);

  const missingIndexChunks = [
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ id: "call_a", type: "function", function: { name: "lookup", arguments: '{"k":' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ function: { arguments: '"first"}' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: null, id: "call_b", type: "function", function: { name: "lookup", arguments: '{"k":' } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ function: { arguments: '"second"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  const missingEvents = [];
  const missingOk = await forwardToChat(
    { model: "gpt-4o", messages: [], tools: [{ type: "function", function: { name: "lookup" } }] },
    async (event, data) => missingEvents.push({ event, data }),
    () => {},
    (status, message) => assert.fail(`unexpected error ${status}: ${message}`),
    { chatCompletionsFn: async () => sseResponse(missingIndexChunks) },
  );
  assert.equal(missingOk, true);
  const missingOutput = missingEvents.find(({ event }) => event === "response.completed").data.response.output;
  assert.deepEqual(missingOutput.map(item => [item.call_id, item.name, JSON.parse(item.arguments)]), [
    ["call_a", "lookup", { k: "first" }],
    ["call_b", "lookup", { k: "second" }],
  ]);

  // Invalid explicit indices still fail closed.
  for (const badIndex of [-1, 1.5, "bad", 256]) {
    const events = [];
    let failure = null;
    const ok = await forwardToChat(
      { model: "gpt-4o", messages: [] },
      async (event, data) => events.push({ event, data }),
      () => {},
      (status, message, error) => { failure = { status, message, code: error?.code }; },
      { chatCompletionsFn: async () => sseResponse([{ choices: [{ delta: { tool_calls: [{ index: badIndex, id: "call_bad", function: { name: "lookup", arguments: "{}" } }] } }] }]) },
    );
    assert.equal(ok, false);
    assert.equal(failure?.status, 502);
    assert.equal(failure?.code, "upstream_tool_index_invalid");
    assert.equal(events.some(({ event }) => event === "response.completed"), false);
  }
});

test("Copilot Chat-to-Messages isolates parallel tool calls with reused index 0, missing indices, and enforces index/slot caps", async () => {
  const baseBody = {
    model: "gpt-4o",
    stream: true,
    max_tokens: 128,
    messages: [{ role: "user", content: "run both" }],
    tools: [{ name: "read_file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  };

  // 1. Reused index: 0 with two distinct IDs.
  const reusedChunks = [
    { id: "chatcmpl_1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { id: "chatcmpl_1", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] },
    { id: "chatcmpl_1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { id: "chatcmpl_1", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  const reusedResp = await copilotMessages({ async chatCompletions() { return sseResponse(reusedChunks); } }, baseBody, {}, "chat");
  assert.equal(reusedResp.status, 200);
  const reusedEvents = parseAnthropicSse(await reusedResp.text());
  const reusedStarts = reusedEvents.filter(e => e.event === "content_block_start").map(e => e.data.content_block);
  const reusedDeltas = reusedEvents.filter(e => e.event === "content_block_delta").map(e => JSON.parse(e.data.delta.partial_json));
  assert.deepEqual(reusedStarts.map(b => [b.type, b.id, b.name]), [
    ["tool_use", "call_a", "read_file"],
    ["tool_use", "call_b", "read_file"],
  ]);
  assert.deepEqual(reusedDeltas, [{ path: "a.txt" }, { path: "b.txt" }]);
  assert.equal(reusedEvents.find(e => e.event === "message_delta").data.delta.stop_reason, "tool_use");

  // 2. Missing index with distinct IDs and continuation deltas without ID.
  const missingChunks = [
    { id: "chatcmpl_2", choices: [{ delta: { tool_calls: [{ id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { id: "chatcmpl_2", choices: [{ delta: { tool_calls: [{ function: { arguments: '"one.txt"}' } }] } }] },
    { id: "chatcmpl_2", choices: [{ delta: { tool_calls: [{ index: null, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { id: "chatcmpl_2", choices: [{ delta: { tool_calls: [{ function: { arguments: '"two.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  const missingResp = await copilotMessages({ async chatCompletions() { return sseResponse(missingChunks); } }, baseBody, {}, "chat");
  assert.equal(missingResp.status, 200);
  const missingEvents = parseAnthropicSse(await missingResp.text());
  assert.deepEqual(
    missingEvents.filter(e => e.event === "content_block_start").map(e => e.data.content_block.id),
    ["call_a", "call_b"],
  );
  assert.deepEqual(
    missingEvents.filter(e => e.event === "content_block_delta").map(e => JSON.parse(e.data.delta.partial_json)),
    [{ path: "one.txt" }, { path: "two.txt" }],
  );

  // 3. Explicit invalid index (-1, non-integer, string, 128) and >128 calls fail with reply_invalid.
  for (const badIndex of [-1, 1.5, "0", 128]) {
    const badResp = await copilotMessages({
      async chatCompletions() {
        return sseResponse([{ id: "chatcmpl_bad", choices: [{ delta: { tool_calls: [{ index: badIndex, id: "call_bad", function: { name: "read_file", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]);
      },
    }, baseBody, {}, "chat");
    const badEvents = parseAnthropicSse(await badResp.text());
    assert.equal(badEvents.at(-1).event, "error");
    assert.equal(badEvents.at(-1).data.error.code, "ccdx_copilot_messages_reply_invalid");
    assert.equal(badEvents.some(e => e.event === "message_stop"), false);
  }

  const tooManyToolCalls = Array.from({ length: 129 }, (_v, i) => ({
    index: 0, id: `call_${i}`, type: "function", function: { name: "read_file", arguments: "{}" },
  }));
  const overCapResp = await copilotMessages({
    async chatCompletions() {
      return sseResponse([{ id: "chatcmpl_cap", choices: [{ delta: { tool_calls: tooManyToolCalls }, finish_reason: "tool_calls" }] }]);
    },
  }, baseBody, {}, "chat");
  const overCapEvents = parseAnthropicSse(await overCapResp.text());
  assert.equal(overCapEvents.at(-1).event, "error");
  assert.equal(overCapEvents.at(-1).data.error.code, "ccdx_copilot_messages_reply_invalid");
});

test("Copilot Chat-to-Messages allows empty choices only for max_tokens: 1 and rejects ordinary empty choices", async () => {
  const released = [];
  const makeTrackedClient = (payload) => ({
    async chatCompletions() {
      const response = Response.json(payload);
      trackSourceResponse(response, {
        released: false,
        release(success) { released.push(success); },
        observe() {},
        streamFailure() {},
      });
      return response;
    },
  });
  const emptyChoicesPayload = {
    id: "chatcmpl_probe",
    choices: [],
    usage: { prompt_tokens: 12, completion_tokens: 0 },
  };
  const client = makeTrackedClient(emptyChoicesPayload);

  // max_tokens: 1 with empty choices returns a valid max_tokens Anthropic message and accepts the source lease.
  const probe = await copilotMessages(client, {
    model: "gpt-4o",
    max_tokens: 1,
    messages: [{ role: "user", content: "ping" }],
  }, {}, "chat");
  assert.equal(probe.status, 200);
  const body = await probe.json();
  assert.equal(body.id, "chatcmpl_probe");
  assert.equal(body.type, "message");
  assert.equal(body.role, "assistant");
  assert.equal(body.model, "gpt-4o");
  assert.equal(body.stop_reason, "max_tokens");
  assert.equal(body.stop_sequence, null);
  assert.deepEqual(body.content, []);
  assert.deepEqual(body.usage, { input_tokens: 12, output_tokens: 0 });
  assert.deepEqual(released, [true]);

  // Ordinary max_tokens !== 1 with empty choices still fails with 502 reply_invalid and fails the source lease.
  for (const maxTokens of [100, 2, undefined]) {
    await assert.rejects(
      copilotMessages(client, {
        model: "gpt-4o",
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        messages: [{ role: "user", content: "ping" }],
      }, {}, "chat"),
      err => err.statusCode === 502 && err.code === "ccdx_copilot_messages_reply_invalid",
    );
  }
  assert.deepEqual(released, [true, false, false, false]);

  // max_tokens: 1 with missing/non-array choices still fails with 502 reply_invalid.
  await assert.rejects(
    copilotMessages(makeTrackedClient({ id: "chatcmpl_no_choices" }), {
      model: "gpt-4o",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    }, {}, "chat"),
    err => err.statusCode === 502 && err.code === "ccdx_copilot_messages_reply_invalid",
  );

  // max_tokens: 1 with an upstream error payload and empty choices still returns the upstream error.
  const errored = await copilotMessages(makeTrackedClient({
    error: { type: "rate_limit_error", message: "rate limited" },
    choices: [],
  }), {
    model: "gpt-4o",
    max_tokens: 1,
    messages: [{ role: "user", content: "ping" }],
  }, {}, "chat");
  assert.equal(errored.status, 429);
  assert.equal((await errored.json()).error.type, "rate_limit_error");
});

test("Antigravity Chat-to-Gemini isolates parallel tool calls with reused index 0, missing indices, and enforces invalid index / cap checks", async () => {
  const originalNames = new Map([["read_file", "read_file"]]);

  // 1. Reused index: 0 with distinct IDs, split JSON arguments, and per-slot argument delta guard.
  const reusedChunks = [
    { choices: [{ delta: { reasoning_opaque: "opaque_1", tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' + "\n".repeat(15) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' + "\n".repeat(15) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  let opaqueSeen = null;
  const reusedCalls = [];
  for await (const frame of chatStreamToAntigravity(sseResponse(reusedChunks), originalNames, {
    onOpaque: (value, ids) => { opaqueSeen = { value, ids }; },
  })) {
    for (const part of frame.response?.candidates?.[0]?.content?.parts || []) {
      if (part.functionCall) reusedCalls.push(part.functionCall);
    }
  }
  assert.deepEqual(reusedCalls, [
    { id: "call_a", name: "read_file", args: { path: "a.txt" } },
    { id: "call_b", name: "read_file", args: { path: "b.txt" } },
  ]);
  assert.deepEqual(opaqueSeen, { value: "opaque_1", ids: ["call_a", "call_b"] });

  // 2. Missing index with distinct IDs and continuation deltas without ID.
  const missingChunks = [
    { choices: [{ delta: { tool_calls: [{ id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '"first.txt"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: null, id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '"second.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ];
  const missingCalls = [];
  for await (const frame of chatStreamToAntigravity(sseResponse(missingChunks), originalNames)) {
    for (const part of frame.response?.candidates?.[0]?.content?.parts || []) {
      if (part.functionCall) missingCalls.push(part.functionCall);
    }
  }
  assert.deepEqual(missingCalls, [
    { id: "call_a", name: "read_file", args: { path: "first.txt" } },
    { id: "call_b", name: "read_file", args: { path: "second.txt" } },
  ]);

  // 3. Explicit invalid indices still rejected with 502.
  for (const badIndex of [-1, 1.5, "0", 256]) {
    await assert.rejects(async () => {
      for await (const _ of chatStreamToAntigravity(
        sseResponse([{ choices: [{ delta: { tool_calls: [{ index: badIndex, id: "call_bad", function: { name: "read_file", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]),
        originalNames,
      )) { /* drain */ }
    }, err => err.statusCode === 502 && /Invalid upstream Chat tool index/.test(err.message));
  }

  // 4. Exceeding 256 slots on reused index 0 is rejected with 502.
  const tooMany = Array.from({ length: 257 }, (_v, i) => ({
    index: 0, id: `call_${i}`, type: "function", function: { name: "read_file", arguments: "{}" },
  }));
  await assert.rejects(async () => {
    for await (const _ of chatStreamToAntigravity(
      sseResponse([{ choices: [{ delta: { tool_calls: tooMany }, finish_reason: "tool_calls" }] }]),
      originalNames,
    )) { /* drain */ }
  }, err => err.statusCode === 502 && /Too many upstream Chat tool calls/.test(err.message));
});
