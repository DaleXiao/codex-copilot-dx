import test from "node:test";
import assert from "node:assert/strict";
import {
  forwardToChat,
  omitToolChoiceWithoutTools,
  requestHasCallableTools,
  responsesToChat,
} from "../src/responses-bridge.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { isZeroTotalChatUsage } from "../src/usage-normalization.mjs";
import { chatStreamToAntigravity, mergeChatUsage } from "../src/antigravity-chat-bridge.mjs";
import { copilotMessages } from "../src/copilot-messages.mjs";
import { readCompactionSummary } from "../src/context-compaction-wire.mjs";

const sseResponse = (chunks) => new Response(
  chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join(""),
  { status: 200, headers: { "Content-Type": "text/event-stream" } },
);

test("omitToolChoiceWithoutTools drops auto tool_choice and parallel_tool_calls only when no callable tools exist", () => {
  const emptyTools = { model: "gpt-5", input: "hi", tools: [], tool_choice: "auto", parallel_tool_calls: true };
  const stripped = omitToolChoiceWithoutTools(emptyTools);
  assert.equal("tool_choice" in stripped, false);
  assert.equal("parallel_tool_calls" in stripped, false);
  assert.deepEqual(stripped.tools, []);
  assert.equal(emptyTools.tool_choice, "auto");

  const keepNoneOnResponses = { model: "gpt-5", input: "hi", tools: [], tool_choice: "none" };
  assert.equal(omitToolChoiceWithoutTools(keepNoneOnResponses), keepNoneOnResponses);
  assert.equal("tool_choice" in omitToolChoiceWithoutTools(keepNoneOnResponses, { dropNone: true }), false);

  const keepRequired = { model: "gpt-5", input: "hi", tools: [], tool_choice: "required" };
  assert.equal(omitToolChoiceWithoutTools(keepRequired), keepRequired);

  const withTopLevelTools = {
    model: "gpt-5",
    input: "hi",
    tools: [{ type: "function", name: "shell" }],
    tool_choice: "auto",
    parallel_tool_calls: true,
  };
  assert.equal(requestHasCallableTools(withTopLevelTools), true);
  assert.equal(omitToolChoiceWithoutTools(withTopLevelTools), withTopLevelTools);

  for (const type of ["additional_tools", "tool_search_output"]) {
    const withInputTools = {
      model: "gpt-5",
      input: [{ type, tools: [{ type: "function", name: "lookup" }] }],
      tool_choice: "auto",
      parallel_tool_calls: true,
    };
    assert.equal(requestHasCallableTools(withInputTools), true);
    assert.equal(omitToolChoiceWithoutTools(withInputTools), withInputTools);

    const withEmptyInputTools = {
      model: "gpt-5",
      input: [{ type, tools: [] }],
      tool_choice: "auto",
    };
    assert.equal(requestHasCallableTools(withEmptyInputTools), false);
    assert.equal("tool_choice" in omitToolChoiceWithoutTools(withEmptyInputTools), false);
  }
});

test("API provider omits tool_choice: auto and parallel_tool_calls on no-tool Responses requests and keeps them when tools exist", async () => {
  const captured = [];
  const provider = createApiProvider({
    config: {
      id: "relay",
      base_url: "https://relay.example.test/v1",
      endpoints: { responses: "https://relay.example.test/v1/responses" },
      key_env: "TEST_RELAY_KEY",
      auth_header: "authorization",
      models: [{ id: "gpt-5", protocols: ["responses"] }],
    },
    env: { TEST_RELAY_KEY: "sk-test-key" },
    networkFactory: async () => ({
      healthy: () => true,
      close: () => {},
      async fetch(_url, init) {
        captured.push(JSON.parse(init.body));
        return Response.json({ id: "resp_1", object: "response", status: "completed", output: [] });
      },
    }),
  });
  try {
    await provider.client.responses({
      model: "gpt-5",
      input: "summarize",
      tools: [],
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
    await provider.client.responses({
      model: "gpt-5",
      input: [{ type: "tool_search_output", tools: [{ type: "function", name: "search" }] }],
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
    assert.equal("tool_choice" in captured[0], false);
    assert.equal("parallel_tool_calls" in captured[0], false);
    assert.equal(captured[1].tool_choice, "auto");
    assert.equal(captured[1].parallel_tool_calls, true);
  } finally {
    provider.close();
  }
});

test("responsesToChat defers user messages and trailing developer notices injected between tool calls and outputs", () => {
  const body = {
    model: "gpt-5",
    input: [
      { type: "message", role: "user", content: "run two tools" },
      { type: "function_call", call_id: "c1", name: "read", arguments: "{\"a\":1}" },
      { type: "function_call", call_id: "c2", name: "stat", arguments: "{\"b\":2}" },
      { type: "function_call_output", call_id: "c1", output: "ok-1" },
      { type: "message", role: "user", content: "<codex_internal_context>goal cleared</codex_internal_context>" },
      { type: "message", role: "developer", content: "status snapshot" },
      { type: "function_call_output", call_id: "c2", output: "ok-2" },
      { type: "message", role: "assistant", content: "done" },
    ],
  };
  const chat = responsesToChat(body);
  assert.deepEqual(
    chat.messages.map((message) => message.tool_call_id ? `tool:${message.tool_call_id}` : `${message.role}:${message.content ?? "calls"}`),
    [
      "user:run two tools",
      "assistant:calls",
      "tool:c1",
      "tool:c2",
      "user:<codex_internal_context>goal cleared</codex_internal_context>",
      "developer:status snapshot",
      "assistant:done",
    ],
  );
  // Original input array is never mutated.
  assert.equal(body.input[4].role, "user");

  // Developer/system notice arriving BEFORE user steering (and standalone developer notice)
  // must also be deferred while preserving relative order so call and result stay adjacent.
  const devFirst = {
    model: "gpt-5",
    input: [
      { type: "message", role: "user", content: "run tool" },
      { type: "function_call", call_id: "c1", name: "read", arguments: "{\"a\":1}" },
      { type: "message", role: "developer", content: "notice first" },
      { type: "message", role: "user", content: "user steering second" },
      { type: "function_call_output", call_id: "c1", output: "ok-1" },
      { type: "message", role: "assistant", content: "done" },
    ],
  };
  assert.deepEqual(
    responsesToChat(devFirst).messages.map((message) => message.tool_call_id ? `tool:${message.tool_call_id}` : `${message.role}:${message.content ?? "calls"}`),
    [
      "user:run tool",
      "assistant:calls",
      "tool:c1",
      "developer:notice first",
      "user:user steering second",
      "assistant:done",
    ],
  );

  const devOnly = {
    model: "gpt-5",
    input: [
      { type: "function_call", call_id: "c2", name: "stat", arguments: "{}" },
      { type: "message", role: "developer", content: "standalone notice" },
      { type: "function_call_output", call_id: "c2", output: "ok-2" },
    ],
  };
  assert.deepEqual(
    responsesToChat(devOnly).messages.map((message) => message.tool_call_id ? `tool:${message.tool_call_id}` : `${message.role}:${message.content ?? "calls"}`),
    [
      "assistant:calls",
      "tool:c2",
      "developer:standalone notice",
    ],
  );
});

test("responsesToChat does not defer turns after unanswered calls and preserves reused call_id ordering", () => {
  const unanswered = {
    model: "gpt-5",
    input: [
      { type: "function_call", call_id: "orphan", name: "read", arguments: "{}" },
      { type: "message", role: "user", content: "next turn" },
      { type: "message", role: "assistant", content: "reply" },
    ],
  };
  assert.deepEqual(
    responsesToChat(unanswered).messages.map((message) => message.role),
    ["assistant", "user", "assistant"],
  );

  // When a call_id is reused, the later result belongs to the second call only,
  // so the earlier unanswered call must not defer the user turn between them.
  const reused = {
    model: "gpt-5",
    input: [
      { type: "function_call", call_id: "dup", name: "a", arguments: "{}" },
      { type: "message", role: "user", content: "between calls" },
      { type: "function_call", call_id: "dup", name: "b", arguments: "{}" },
      { type: "message", role: "user", content: "mid second call" },
      { type: "function_call_output", call_id: "dup", output: "result-b" },
    ],
  };
  assert.deepEqual(
    responsesToChat(reused).messages.map((message) => message.tool_call_id ? `tool:${message.tool_call_id}` : `${message.role}:${message.content ?? "calls"}`),
    [
      "assistant:calls",
      "user:between calls",
      "assistant:calls",
      "tool:dup",
      "user:mid second call",
    ],
  );
});

test("isZeroTotalChatUsage ignores zero-total placeholder chunks across Chat stream consumers", async () => {
  assert.equal(isZeroTotalChatUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), true);
  assert.equal(
    isZeroTotalChatUsage({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      prompt_tokens_details: { cached_tokens: 1200 },
    }),
    true,
  );
  assert.equal(isZeroTotalChatUsage({ prompt_tokens: 0, completion_tokens: 0 }), true);
  assert.equal(isZeroTotalChatUsage({ prompt_tokens: 50, completion_tokens: 0, total_tokens: 50 }), false);
  assert.equal(isZeroTotalChatUsage({ prompt_tokens: 0, completion_tokens: 10, total_tokens: 10 }), false);
  assert.equal(isZeroTotalChatUsage({ prompt_tokens: 120 }), false);

  // mergeChatUsage keeps previous real usage when a trailing zero-total chunk arrives.
  const realUsage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 };
  assert.deepEqual(
    mergeChatUsage(realUsage, {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      prompt_tokens_details: { cached_tokens: 80 },
    }),
    realUsage,
  );
  assert.equal(mergeChatUsage(null, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), null);

  // forwardToChat ignores intermediate and trailing zero-total placeholder usage chunks.
  const events = [];
  const chatChunks = [
    { id: "c1", model: "gpt-4o", choices: [{ delta: { role: "assistant", content: "hi" } }] },
    {
      id: "c1",
      model: "gpt-4o",
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 99 } },
    },
    { id: "c1", model: "gpt-4o", choices: [], usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 } },
    { id: "c1", model: "gpt-4o", choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
    "[DONE]",
  ];
  const ok = await forwardToChat(
    { model: "gpt-4o", messages: [{ role: "user", content: "hello" }] },
    async (event, data) => { events.push({ event, data }); },
    () => {},
    () => assert.fail("unexpected error"),
    { chatCompletionsFn: async () => sseResponse(chatChunks) },
  );
  assert.equal(ok, true);
  const completed = events.find((entry) => entry.event === "response.completed")?.data.response;
  assert.deepEqual(completed?.usage, { input_tokens: 120, output_tokens: 18, total_tokens: 138 });

  // chatStreamToAntigravity ignores zero-total placeholder usage chunks.
  const observed = [];
  for await (const _chunk of chatStreamToAntigravity(sseResponse(chatChunks), new Map(), {
    onUsage: (_event, merged) => { observed.push(merged); },
  })) {}
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0], { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 });

  // copilotMessages ignores zero-total placeholder usage chunks.
  const msgResp = await copilotMessages(
    { chatCompletions: async () => sseResponse(chatChunks) },
    { model: "claude-sonnet-4", stream: true, max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
  );
  const msgText = await msgResp.text();
  assert.match(msgText, /"input_tokens":120/);
  assert.match(msgText, /"output_tokens":18/);

  // readCompactionSummary ignores zero-total placeholder usage chunks on chat streams.
  const compactionUsages = [];
  const summary = await readCompactionSummary(sseResponse(chatChunks), "chat", {
    onUsage: (u) => { compactionUsages.push(u); },
  });
  assert.equal(summary.text, "hi");
  assert.equal(summary.usage.input_tokens, 120);
  assert.equal(summary.usage.output_tokens, 18);
  assert.ok(compactionUsages.length > 0);
  assert.equal(compactionUsages.every((entry) => entry.input_tokens === 120 && entry.output_tokens === 18), true);
});
