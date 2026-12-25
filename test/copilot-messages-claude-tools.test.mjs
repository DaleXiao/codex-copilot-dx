import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { createAdapterHandler } from "../src/adapter.mjs";
import { startClaudeGateway } from "../src/claude-gateway.mjs";
import { readClientGatewayKeys } from "../src/client-gateway-keys.mjs";
import { createConversationSourceGuard } from "../src/conversation-source-guard.mjs";
import { copilotMessages } from "../src/copilot-messages.mjs";
import { copilotResponsesMessages, safeBlockTypeToken, safePdfFilename } from "../src/copilot-messages-responses.mjs";
import { createLocalPrivacy } from "../src/local-privacy.mjs";
import { createMessagesHistoryTransfer } from "../src/messages-history-transfer.mjs";
import { createProviderRuntime } from "../src/provider-runtime.mjs";
import { createGithubProvider } from "../src/providers/github.mjs";

const encoder = new TextEncoder();

function sseFrame(data) {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
}

function fragmentedStream(frames, chunkSize = 19) {
  const full = Buffer.concat(frames.map(frame => Buffer.from(frame)));
  return new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < full.length; offset += chunkSize) {
        controller.enqueue(full.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function readSdkStreamMessage(response, model = "mai-code-2.1") {
  const sdk = new Anthropic({
    ["api" + "Key"]: "synthetic-sdk-fixture",
    maxRetries: 0,
    fetch: async () => response,
  });
  return sdk.messages.stream({
    model,
    max_tokens: 64,
    messages: [{ role: "user", content: "probe" }],
  }).finalMessage();
}

test("copilotResponsesMessages and copilotMessages support Claude App ToolSearch defer_loading and tool_reference lifecycle", async () => {
  const responsesSeen = [];
  const responsesClient = {
    async responses(native) {
      responsesSeen.push(native);
      return Response.json({
        id: "resp_ts",
        status: "completed",
        output: [{ type: "message", id: "m_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 12, output_tokens: 3 },
      });
    },
  };

  const toolSearchDef = {
    name: "ToolSearch",
    description: "Fetches full schema definitions for deferred tools.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  };
  const bashDef = {
    name: "Bash",
    description: "Executes shell commands.",
    input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  };
  const placeholderDef = {
    name: "DeferredToolPlaceholder",
    description: "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    defer_loading: true,
  };
  const webSearchClientDef = {
    name: "WebSearch",
    description: "Search the web.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    defer_loading: true,
  };
  const webFetchClientDef = {
    name: "WebFetch",
    description: "Fetch a URL.",
    input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    defer_loading: true,
  };

  // Turn 1: Unloaded deferred tools (including DeferredToolPlaceholder) are omitted from upstream tools.
  const turn1 = await copilotResponsesMessages(responsesClient, {
    model: "mai-code-2.1",
    tools: [bashDef, toolSearchDef, placeholderDef],
    messages: [{ role: "user", content: "Search the latest Copilot CLI docs" }],
  });
  assert.equal(turn1.status, 200);
  assert.deepEqual(responsesSeen[0].tools.map(t => t.name), ["Bash", "ToolSearch"]);

  // Turn 2: tool_reference blocks inside tool_result load WebSearch and WebFetch while keeping placeholder omitted.
  const turn2Messages = [
    { role: "user", content: "Search the latest Copilot CLI docs" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "call_ts_1", name: "ToolSearch", input: { query: "select:WebSearch,WebFetch" } }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call_ts_1",
        content: [
          { type: "tool_reference", tool_name: "WebSearch" },
          { type: "tool_reference", tool_name: "WebFetch" },
        ],
      }],
    },
  ];
  const turn2 = await copilotResponsesMessages(responsesClient, {
    model: "mai-code-2.1",
    tools: [bashDef, toolSearchDef, webSearchClientDef, webFetchClientDef, placeholderDef],
    messages: turn2Messages,
  });
  assert.equal(turn2.status, 200);
  assert.deepEqual(responsesSeen[1].tools.map(t => t.name), ["Bash", "ToolSearch", "WebSearch", "WebFetch"]);
  const fnOut = responsesSeen[1].input.find(item => item.type === "function_call_output");
  assert.deepEqual(fnOut, {
    type: "function_call_output",
    call_id: "call_ts_1",
    output: [
      { type: "input_text", text: "Tool reference: WebSearch" },
      { type: "input_text", text: "Tool reference: WebFetch" },
    ],
  });

  // Compacted history where earlier ToolSearch tool_result was summarized away, but WebSearch was already used.
  const compactedTurn = await copilotResponsesMessages(responsesClient, {
    model: "mai-code-2.1",
    tools: [bashDef, webSearchClientDef, placeholderDef],
    messages: [
      { role: "user", content: "[Summary of earlier turns]" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_ws_1", name: "WebSearch", input: { query: "Copilot CLI" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ws_1", content: "Web search results..." }] },
    ],
  });
  assert.equal(compactedTurn.status, 200);
  assert.deepEqual(responsesSeen[2].tools.map(t => t.name), ["Bash", "WebSearch"]);

  // Chat route also supports defer_loading + tool_reference cleanly.
  const chatSeen = [];
  const chatClient = {
    async chatCompletions(payload) {
      chatSeen.push(payload);
      return Response.json({
        id: "chat_ts",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
    },
  };
  const chatTurn = await copilotMessages(chatClient, {
    model: "gemini-4-carbon",
    tools: [bashDef, toolSearchDef, webSearchClientDef, webFetchClientDef, placeholderDef],
    messages: turn2Messages,
  }, {}, "chat");
  assert.equal(chatTurn.status, 200);
  assert.deepEqual(chatSeen[0].tools.map(t => t.function.name), ["Bash", "ToolSearch", "WebSearch", "WebFetch"]);
  const toolMsg = chatSeen[0].messages.find(m => m.role === "tool");
  assert.equal(toolMsg.content, "Tool reference: WebSearch\nTool reference: WebFetch");
});

test("ToolSearch validates defer_loading, tool_reference placement, and unloaded tool_choice on both routes", async () => {
  const responsesClient = {
    async responses() {
      return Response.json({
        id: "resp_empty_tools",
        status: "completed",
        output: [{ type: "message", id: "m_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 4, output_tokens: 1 },
      });
    },
  };
  const chatClient = {
    async chatCompletions() {
      return Response.json({
        id: "chat_empty_tools",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 4, completion_tokens: 1 },
      });
    },
  };

  const deferredOnly = [{
    name: "DeferredToolPlaceholder",
    input_schema: { type: "object", properties: {} },
    defer_loading: true,
  }];

  // auto tool_choice with only unloaded deferred tools succeeds and omits tools/tool_choice cleanly.
  const okAuto = await copilotResponsesMessages(responsesClient, {
    model: "mai-code-2.1",
    tools: deferredOnly,
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(okAuto.status, 200);

  // Non-boolean defer_loading fails validation.
  for (const badDefer of ["true", 1, null, {}]) {
    await assert.rejects(
      copilotResponsesMessages(responsesClient, {
        model: "mai-code-2.1",
        tools: [{ name: "Bash", input_schema: { type: "object" }, defer_loading: badDefer }],
        messages: [{ role: "user", content: "hi" }],
      }),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_unsupported",
    );
    await assert.rejects(
      copilotMessages(chatClient, {
        model: "gemini-4-carbon",
        tools: [{ name: "Bash", input_schema: { type: "object" }, defer_loading: badDefer }],
        messages: [{ role: "user", content: "hi" }],
      }, {}, "chat"),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_unsupported",
    );
  }

  // Invalid schema on an unloaded deferred tool still fails fast.
  await assert.rejects(
    copilotResponsesMessages(responsesClient, {
      model: "mai-code-2.1",
      tools: [{ name: "BadDeferred", input_schema: "not-an-object", defer_loading: true }],
      messages: [{ role: "user", content: "hi" }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_unsupported",
  );

  // tool_choice targeting an unloaded deferred tool or "any" with zero active tools is rejected.
  for (const choice of [{ type: "tool", name: "DeferredToolPlaceholder" }, { type: "any" }]) {
    await assert.rejects(
      copilotResponsesMessages(responsesClient, {
        model: "mai-code-2.1",
        tools: deferredOnly,
        tool_choice: choice,
        messages: [{ role: "user", content: "hi" }],
      }),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_choice_unsupported",
    );
    await assert.rejects(
      copilotMessages(chatClient, {
        model: "gemini-4-carbon",
        tools: deferredOnly,
        tool_choice: choice,
        messages: [{ role: "user", content: "hi" }],
      }, {}, "chat"),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_choice_unsupported",
    );
  }

  // Malformed tool_reference without tool_name inside tool_result -> 400 content_invalid.
  await assert.rejects(
    copilotResponsesMessages(responsesClient, {
      model: "mai-code-2.1",
      tools: [{ name: "ToolSearch", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "find tools" },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "ToolSearch", input: { query: "web" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "tool_reference", tool_name: "   " }] }] },
      ],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
  );

  // Top-level tool_reference outside tool_result -> 400 content_unsupported.
  await assert.rejects(
    copilotResponsesMessages(responsesClient, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [{ type: "tool_reference", tool_name: "WebSearch" }] }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_unsupported",
  );
});

test("copilotResponsesMessages bridges web_search_20250305 identically across unary JSON and @anthropic-ai/sdk MessageStream", async () => {
  const longEncryptedSearchId = "I0n4XND2t2ZpyKgTXg4nfk0mMhHehGXYkwfRbkLsk6cYEub0g3/gGKTsCxXxOgs==";
  const responsePayload = {
    id: "resp_ws_1",
    status: "completed",
    output: [
      {
        type: "reasoning",
        id: "rs_ws_1",
        encrypted_content: "enc_reasoning_blob_1",
      },
      {
        type: "web_search_call",
        id: longEncryptedSearchId,
        status: "completed",
        action: {
          type: "search",
          query: "GitHub Copilot CLI documentation",
          queries: ["GitHub Copilot CLI documentation"],
          sources: [
            { type: "url", url: "https://docs.github.com/en/copilot/how-tos/copilot-cli" },
            { type: "url", url: "https://docs.github.com/en/copilot/reference/cli-command-reference" },
            { type: "url", url: "javascript:alert(1)" },
          ],
        },
      },
      {
        type: "message",
        id: "msg_ws_1",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "See the official GitHub Copilot CLI guide and command reference.",
          annotations: [{
            type: "url_citation",
            url: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
            title: "Use GitHub Copilot CLI - GitHub Docs",
            start_index: 8,
            end_index: 42,
          }],
        }],
      },
    ],
    usage: {
      input_tokens: 150,
      input_tokens_details: { cached_tokens: 50 },
      output_tokens: 45,
    },
  };

  const seenBodies = [];
  let clock = 1000;
  const client = {
    async responses(native) {
      seenBodies.push(native);
      if (!native.stream) return Response.json(responsePayload);
      return fragmentedStream([
        sseFrame({ type: "response.output_item.added", output_index: 0, item: { id: "rs_ws_1", type: "reasoning" } }),
        sseFrame({ type: "response.output_item.done", output_index: 0, item: responsePayload.output[0] }),
        sseFrame({ type: "response.output_item.added", output_index: 1, item: { id: longEncryptedSearchId, type: "web_search_call", status: "in_progress" } }),
        sseFrame({ type: "response.web_search_call.in_progress", output_index: 1, item_id: longEncryptedSearchId }),
        sseFrame({ type: "response.web_search_call.searching", output_index: 1, item_id: longEncryptedSearchId }),
        sseFrame({ type: "response.web_search_call.completed", output_index: 1, item_id: longEncryptedSearchId }),
        sseFrame({ type: "response.output_item.done", output_index: 1, item: responsePayload.output[1] }),
        sseFrame({ type: "response.output_item.added", output_index: 2, item: { id: "msg_ws_1", type: "message", role: "assistant", content: [] } }),
        sseFrame({ type: "response.output_text.delta", item_id: "msg_ws_1", output_index: 2, content_index: 0, delta: "See the official GitHub Copilot " }),
        sseFrame({ type: "response.output_text.delta", item_id: "msg_ws_1", output_index: 2, content_index: 0, delta: "CLI guide and command reference." }),
        sseFrame({ type: "response.output_item.done", output_index: 2, item: responsePayload.output[2] }),
        sseFrame({ type: "response.completed", response: responsePayload }),
      ], 23);
    },
  };

  const requestBody = {
    model: "mai-code-2.1",
    max_tokens: 16000,
    tools: [{
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 8,
      allowed_domains: ["Docs.GitHub.com"],
      user_location: {
        type: "approximate",
        city: "Seattle",
        region: "Washington",
        country: "US",
        timezone: "America/Los_Angeles",
      },
    }],
    tool_choice: { type: "tool", name: "web_search" },
    messages: [{ role: "user", content: "Perform a web search for the query: GitHub Copilot CLI documentation" }],
  };

  const unaryRes = await copilotResponsesMessages(client, { ...requestBody, stream: false });
  assert.equal(unaryRes.status, 200);
  const unaryMsg = await unaryRes.json();

  const streamRes = await copilotResponsesMessages(client, { ...requestBody, stream: true }, { now: () => (clock += 2000), keepaliveMs: 5000 });
  assert.equal(streamRes.status, 200);
  const streamedMsg = await readSdkStreamMessage(streamRes, "mai-code-2.1");

  for (const sent of seenBodies) {
    assert.deepEqual(sent.include, ["reasoning.encrypted_content", "web_search_call.action.sources"]);
    assert.equal(sent.max_tool_calls, 8);
    assert.deepEqual(sent.tool_choice, { type: "web_search" });
    assert.deepEqual(sent.tools, [{
      type: "web_search",
      filters: { allowed_domains: ["docs.github.com"] },
      user_location: {
        type: "approximate",
        city: "Seattle",
        region: "Washington",
        country: "US",
        timezone: "America/Los_Angeles",
      },
    }]);
  }

  assert.equal(unaryMsg.stop_reason, "end_turn");
  assert.equal(streamedMsg.stop_reason, "end_turn");
  assert.deepEqual(unaryMsg.usage, {
    input_tokens: 100,
    cache_read_input_tokens: 50,
    output_tokens: 45,
    server_tool_use: { web_search_requests: 1 },
  });
  assert.deepEqual(streamedMsg.usage, unaryMsg.usage);
  assert.deepEqual(streamedMsg.content, unaryMsg.content);

  assert.equal(unaryMsg.content.length, 4);
  assert.equal(unaryMsg.content[0].type, "redacted_thinking");
  assert.equal(unaryMsg.content[1].type, "server_tool_use");
  assert.match(unaryMsg.content[1].id, /^srvtoolu_[A-Za-z0-9_]+$/);
  assert.equal(unaryMsg.content[1].name, "web_search");
  assert.deepEqual(unaryMsg.content[1].input, { query: "GitHub Copilot CLI documentation" });
  assert.deepEqual(unaryMsg.content[2], {
    type: "web_search_tool_result",
    tool_use_id: unaryMsg.content[1].id,
    content: [
      {
        type: "web_search_result",
        title: "Use GitHub Copilot CLI - GitHub Docs",
        url: "https://docs.github.com/en/copilot/how-tos/copilot-cli",
        encrypted_content: "",
        page_age: null,
      },
      {
        type: "web_search_result",
        title: "docs.github.com/en/copilot/reference/cli-command-reference",
        url: "https://docs.github.com/en/copilot/reference/cli-command-reference",
        encrypted_content: "",
        page_age: null,
      },
    ],
  });
  assert.deepEqual(unaryMsg.content[3], {
    type: "text",
    text: "See the official GitHub Copilot CLI guide and command reference.",
  });
});

test("copilotResponsesMessages preserves block order around pre-search text, stop_sequences, citation fallback, and incomplete searches", async () => {
  // 1. Live text_1 -> web_search_call -> deferred text_2 with stop_sequence in text_2.
  const payload = {
    id: "resp_order",
    status: "completed",
    output: [
      { type: "message", id: "m_pre", role: "assistant", content: [{ type: "output_text", text: "Searching now." }] },
      {
        type: "web_search_call",
        id: "ws_order_1",
        status: "completed",
        action: { queries: ["fallback query"], sources: [] },
      },
      {
        type: "message",
        id: "m_post",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "Answer before stop</END>trailing ignored",
          annotations: [{ type: "url_citation", url: "https://example.com/guide", title: "Example Guide" }],
        }],
      },
    ],
    usage: { input_tokens: 20, output_tokens: 15 },
  };
  const client = {
    async responses(native) {
      if (!native.stream) return Response.json(payload);
      return fragmentedStream([
        sseFrame({ type: "response.output_text.delta", item_id: "m_pre", output_index: 0, content_index: 0, delta: "Searching now." }),
        sseFrame({ type: "response.output_item.done", output_index: 0, item: payload.output[0] }),
        sseFrame({ type: "response.output_item.added", output_index: 1, item: { id: "ws_order_1", type: "web_search_call", status: "in_progress" } }),
        sseFrame({ type: "response.output_item.done", output_index: 1, item: payload.output[1] }),
        sseFrame({ type: "response.output_text.delta", item_id: "m_post", output_index: 2, content_index: 0, delta: "Answer before stop</END>trailing ignored" }),
        sseFrame({ type: "response.output_item.done", output_index: 2, item: payload.output[2] }),
        sseFrame({ type: "response.completed", response: payload }),
      ], 31);
    },
  };
  const req = {
    model: "mai-code-2-flash",
    stop_sequences: ["</END>"],
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: "search" }],
  };
  const unary = await (await copilotResponsesMessages(client, { ...req, stream: false })).json();
  const streamed = await readSdkStreamMessage(await copilotResponsesMessages(client, { ...req, stream: true }), "mai-code-2-flash");

  assert.deepEqual(streamed.content, unary.content);
  assert.deepEqual(unary.content.map(b => b.type), ["text", "server_tool_use", "web_search_tool_result", "text"]);
  assert.equal(unary.content[0].text, "Searching now.");
  assert.deepEqual(unary.content[1].input, { query: "fallback query" });
  assert.equal(unary.content[2].content[0].title, "Example Guide");
  assert.equal(unary.content[3].text, "Answer before stop");
  assert.equal(unary.stop_reason, "stop_sequence");
  assert.equal(unary.stop_sequence, "</END>");
  assert.deepEqual(unary.usage.server_tool_use, { web_search_requests: 1 });
  assert.deepEqual(streamed.usage, unary.usage);

  // 2. Incomplete max_output_tokens skips in_progress web_search_call so no orphan server_tool_use is emitted.
  const incompleteRes = await copilotResponsesMessages({
    async responses() {
      return Response.json({
        id: "resp_inc",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "web_search_call", id: "ws_inc", status: "in_progress", action: { query: "cut off" } }],
        usage: { input_tokens: 10, output_tokens: 20 },
      });
    },
  }, {
    model: "mai-code-2.1",
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: "search" }],
  });
  const incompleteBody = await incompleteRes.json();
  assert.equal(incompleteBody.stop_reason, "max_tokens");
  assert.deepEqual(incompleteBody.content, []);
  assert.equal(incompleteBody.usage.server_tool_use, undefined);
});

test("WebSearch maps failed calls to web_search_tool_result_error and never borrows unattributable citations across JSON and SSE", async () => {
  // 1. Failed first search followed by succeeded second search (with sources + final citation) across JSON and SSE.
  const failedThenOk = {
    id: "resp_fail_then_ok",
    status: "completed",
    output: [
      {
        type: "web_search_call",
        id: "ws_failed_1",
        status: "failed",
        action: { type: "search", query: "first failing query" },
      },
      {
        type: "web_search_call",
        id: "ws_ok_2",
        status: "completed",
        action: {
          type: "search",
          query: "second working query",
          sources: [{ type: "url", url: "https://second.example/guide" }],
        },
      },
      {
        type: "message",
        id: "msg_after_fail",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "Found via the second search.",
          annotations: [{
            type: "url_citation",
            url: "https://second.example/guide",
            title: "Second Search Guide",
          }],
        }],
      },
    ],
    usage: { input_tokens: 40, output_tokens: 18 },
  };
  const makeClient = payload => ({
    async responses(native) {
      if (!native.stream) return Response.json(payload);
      const frames = [];
      for (const [outputIndex, item] of payload.output.entries()) {
        if (item.type === "web_search_call") {
          frames.push(sseFrame({ type: "response.output_item.added", output_index: outputIndex, item: { id: item.id, type: "web_search_call", status: "in_progress" } }));
          frames.push(sseFrame({ type: "response.output_item.done", output_index: outputIndex, item }));
        } else if (item.type === "message") {
          frames.push(sseFrame({ type: "response.output_item.added", output_index: outputIndex, item: { id: item.id, type: "message", role: "assistant", content: [] } }));
          frames.push(sseFrame({ type: "response.output_text.delta", item_id: item.id, output_index: outputIndex, content_index: 0, delta: item.content[0].text }));
          frames.push(sseFrame({ type: "response.output_item.done", output_index: outputIndex, item }));
        }
      }
      frames.push(sseFrame({ type: "response.completed", response: payload }));
      return fragmentedStream(frames, 29);
    },
  });

  const req = {
    model: "mai-code-2.1",
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: "search twice" }],
  };

  const unary1 = await (await copilotResponsesMessages(makeClient(failedThenOk), { ...req, stream: false })).json();
  const streamed1 = await readSdkStreamMessage(await copilotResponsesMessages(makeClient(failedThenOk), { ...req, stream: true }), "mai-code-2.1");
  assert.deepEqual(streamed1.content, unary1.content);
  assert.deepEqual(streamed1.usage, unary1.usage);
  assert.equal(unary1.content.length, 5);
  assert.equal(unary1.content[0].type, "server_tool_use");
  assert.deepEqual(unary1.content[0].input, { query: "first failing query" });
  assert.deepEqual(unary1.content[1], {
    type: "web_search_tool_result",
    tool_use_id: unary1.content[0].id,
    content: { type: "web_search_tool_result_error", error_code: "unavailable" },
  });
  assert.equal(unary1.content[2].type, "server_tool_use");
  assert.deepEqual(unary1.content[2].input, { query: "second working query" });
  assert.deepEqual(unary1.content[3], {
    type: "web_search_tool_result",
    tool_use_id: unary1.content[2].id,
    content: [{
      type: "web_search_result",
      title: "Second Search Guide",
      url: "https://second.example/guide",
      encrypted_content: "",
      page_age: null,
    }],
  });
  assert.deepEqual(unary1.content[4], { type: "text", text: "Found via the second search." });
  assert.deepEqual(unary1.usage.server_tool_use, { web_search_requests: 1 });

  // 2. Failed first search (with known error code) + completed second search without action.sources:
  //    first returns error, second gets the sole-completed-search citation fallback.
  const failedThenFallback = {
    id: "resp_fail_then_fallback",
    status: "completed",
    output: [
      {
        type: "web_search_call",
        id: "ws_fail_rate",
        status: "failed",
        error: { code: "too_many_requests" },
        action: { type: "search", query: "rate limited query" },
      },
      {
        type: "web_search_call",
        id: "ws_ok_fallback",
        status: "completed",
        action: { type: "search", query: "fallback query", sources: [] },
      },
      {
        type: "message",
        id: "msg_after_fallback",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "Fallback worked.",
          annotations: [{
            type: "url_citation",
            url: "https://fallback.example/doc",
            title: "Fallback Doc",
          }],
        }],
      },
    ],
    usage: { input_tokens: 30, output_tokens: 10 },
  };
  const unary2 = await (await copilotResponsesMessages(makeClient(failedThenFallback), { ...req, stream: false })).json();
  const streamed2 = await readSdkStreamMessage(await copilotResponsesMessages(makeClient(failedThenFallback), { ...req, stream: true }), "mai-code-2.1");
  assert.deepEqual(streamed2.content, unary2.content);
  assert.deepEqual(unary2.content[1].content, { type: "web_search_tool_result_error", error_code: "too_many_requests" });
  assert.deepEqual(unary2.content[3].content, [{
    type: "web_search_result",
    title: "Fallback Doc",
    url: "https://fallback.example/doc",
    encrypted_content: "",
    page_age: null,
  }]);
  assert.deepEqual(unary2.usage.server_tool_use, { web_search_requests: 1 });

  // 3. Two completed searches where the first has empty sources and the second provides sources cited later:
  //    the first must stay empty instead of borrowing unattributable citations from the final message.
  const twoCompleted = {
    id: "resp_two_completed",
    status: "completed",
    output: [
      {
        type: "web_search_call",
        id: "ws_empty_1",
        status: "completed",
        action: { type: "search", query: "no matches", sources: [] },
      },
      {
        type: "web_search_call",
        id: "ws_sources_2",
        status: "completed",
        action: {
          type: "search",
          query: "matched query",
          sources: [{ type: "url", url: "https://second.example/exact" }],
        },
      },
      {
        type: "message",
        id: "msg_two",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "Answer citing the second search.",
          annotations: [{
            type: "url_citation",
            url: "https://second.example/exact",
            title: "Exact Match",
          }],
        }],
      },
    ],
    usage: { input_tokens: 45, output_tokens: 12 },
  };
  const unary3 = await (await copilotResponsesMessages(makeClient(twoCompleted), { ...req, stream: false })).json();
  const streamed3 = await readSdkStreamMessage(await copilotResponsesMessages(makeClient(twoCompleted), { ...req, stream: true }), "mai-code-2.1");
  assert.deepEqual(streamed3.content, unary3.content);
  assert.deepEqual(unary3.content[1].content, []);
  assert.deepEqual(unary3.content[3].content, [{
    type: "web_search_result",
    title: "Exact Match",
    url: "https://second.example/exact",
    encrypted_content: "",
    page_age: null,
  }]);
  assert.deepEqual(unary3.usage.server_tool_use, { web_search_requests: 2 });

  // 4. Non-terminal in_progress web_search_call inside a completed response is rejected with 502 reply_invalid.
  await assert.rejects(
    copilotResponsesMessages(makeClient({
      id: "resp_bad_status",
      status: "completed",
      output: [{ type: "web_search_call", id: "ws_stuck", status: "in_progress", action: { query: "stuck" } }],
      usage: { input_tokens: 10, output_tokens: 5 },
    }), { ...req, stream: false }),
    err => err.statusCode === 502 && err.code === "ccdx_copilot_messages_reply_invalid",
  );
});

test("WebSearch enforces blocked_domains policy, validates tool parameters, and rejects undeclared upstream web_search_call", async () => {
  const noopResponses = {
    async responses() {
      throw new Error("should not call upstream");
    },
  };

  // blocked_domains must never be silently ignored.
  await assert.rejects(
    copilotResponsesMessages(noopResponses, {
      model: "mai-code-2.1",
      tools: [{ type: "web_search_20250305", name: "web_search", blocked_domains: ["internal.corp"] }],
      messages: [{ role: "user", content: "search" }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_web_search_policy_unsupported" && err.param === "tools",
  );

  const invalidToolDefs = [
    [{ type: "web_search_20250305", name: "wrong_name" }],
    [{ type: "web_search_20250305", name: "web_search", allowed_domains: ["docs.github.com"], blocked_domains: ["evil.com"] }],
    [{ type: "web_search_20250305", name: "web_search", allowed_domains: ["https://docs.github.com"] }],
    [{ type: "web_search_20250305", name: "web_search", max_uses: 0 }],
    [{ type: "web_search_20250305", name: "web_search", max_uses: 2.5 }],
    [{ type: "web_search_20250305", name: "web_search", user_location: { type: "exact", city: "NYC" } }],
    [
      { type: "web_search_20250305", name: "web_search" },
      { type: "web_search_20250305", name: "web_search" },
    ],
    [
      { type: "web_search_20250305", name: "web_search" },
      { name: "web_search", input_schema: { type: "object" } },
    ],
  ];
  for (const tools of invalidToolDefs) {
    await assert.rejects(
      copilotResponsesMessages(noopResponses, {
        model: "mai-code-2.1",
        tools,
        messages: [{ role: "user", content: "search" }],
      }),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_unsupported",
    );
  }

  // Copilot Chat route explicitly rejects server-side web_search_20250305.
  await assert.rejects(
    copilotMessages({ async chatCompletions() { throw new Error("unreachable"); } }, {
      model: "gemini-4-carbon",
      tools: [{ type: "web_search_20250305", name: "web_search" }],
      messages: [{ role: "user", content: "search" }],
    }, {}, "chat"),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_unsupported",
  );

  // Undeclared upstream web_search_call is rejected with 502 reply_invalid.
  await assert.rejects(
    copilotResponsesMessages({
      async responses() {
        return Response.json({
          id: "resp_spoof",
          status: "completed",
          output: [{ type: "web_search_call", id: "ws_1", status: "completed", action: { query: "q", sources: [] } }],
        });
      },
    }, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: "no search declared" }],
    }),
    err => err.statusCode === 502 && err.code === "ccdx_copilot_messages_reply_invalid",
  );
});

test("Multi-turn server_tool_use and web_search_tool_result history replays cleanly and rejects orphan server calls", async () => {
  const responsesInputs = [];
  const responsesClient = {
    async responses(native) {
      responsesInputs.push(native.input);
      return Response.json({
        id: "resp_hist",
        status: "completed",
        output: [{ type: "message", id: "m_h", role: "assistant", content: [{ type: "output_text", text: "follow-up answer" }] }],
        usage: { input_tokens: 20, output_tokens: 4 },
      });
    },
  };
  const chatPayloads = [];
  const chatClient = {
    async chatCompletions(payload) {
      chatPayloads.push(payload);
      return Response.json({
        id: "chat_hist",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "follow-up answer" } }],
        usage: { prompt_tokens: 20, completion_tokens: 4 },
      });
    },
  };

  const historyMessages = [
    { role: "user", content: "Search Copilot CLI" },
    {
      role: "assistant",
      content: [
        { type: "server_tool_use", id: "srvtoolu_abc", name: "web_search", input: { query: "Copilot CLI" } },
        {
          type: "web_search_tool_result",
          tool_use_id: "srvtoolu_abc",
          content: [{ type: "web_search_result", title: "Copilot CLI", url: "https://docs.github.com/copilot", encrypted_content: "", page_age: null }],
        },
        { type: "server_tool_use", id: "srvtoolu_err", name: "web_search", input: { query: "rate limited" } },
        {
          type: "web_search_tool_result",
          tool_use_id: "srvtoolu_err",
          content: { type: "web_search_tool_result_error", error_code: "too_many_requests" },
        },
        { type: "text", text: "Here is what I found." },
      ],
    },
    { role: "user", content: "Tell me more about flags." },
  ];

  assert.equal((await copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", messages: historyMessages })).status, 200);
  const assistantInput = responsesInputs[0][1];
  assert.equal(assistantInput.role, "assistant");
  assert.match(assistantInput.content[0].text, /Copilot CLI.*https:\/\/docs\.github\.com\/copilot/s);
  assert.match(assistantInput.content[1].text, /too_many_requests/);
  assert.equal(assistantInput.content[2].text, "Here is what I found.");

  assert.equal((await copilotMessages(chatClient, { model: "gemini-4-carbon", messages: historyMessages }, {}, "chat")).status, 200);
  assert.match(chatPayloads[0].messages[1].content, /https:\/\/docs\.github\.com\/copilot/);
  assert.match(chatPayloads[0].messages[1].content, /Here is what I found\./);

  // Orphan server_tool_use without web_search_tool_result -> 400 tool_results.
  await assert.rejects(
    copilotResponsesMessages(responsesClient, {
      model: "mai-code-2.1",
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_orphan", name: "web_search", input: { query: "q" } }] },
        { role: "user", content: "next" },
      ],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_results",
  );
});

test("Claude HTTP gateway end-to-end supports ToolSearch and WebSearch SSE on /anthropic/v1/messages and Local Privacy token restoration", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-copilot-tools-"));
  const privacyHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-claude-copilot-privacy-"));
  const env = { CCDX_M365: "0" };
  let modelState = "ready";
  const secretTerm = "ghp_" + "a".repeat(36);
  const mockPrivacyModel = {
    snapshot: () => ({ state: modelState }),
    installed: async () => true,
    download: async () => {},
    load: async () => { modelState = "ready"; },
    find: async texts => texts.map(() => []),
    stop: () => {},
    remove: async () => {},
    close() {},
    busy: () => false,
  };
  const githubRegistry = {
    models: {
      data: [{
        id: "mai-code-2.1",
        supported_endpoints: ["/responses"],
        capabilities: { supports: { tools: true, adaptive_thinking: true } },
      }],
    },
  };
  const seenUpstream = [];
  const githubClient = {
    async responses(native) {
      seenUpstream.push(native);
      const rawText = JSON.stringify(native.input);
      const placeholderMatch = rawText.match(/\{\{CCDX_[a-f0-9]+\}\}/);
      const tokenOrTerm = placeholderMatch ? placeholderMatch[0] : secretTerm;
      if (native.tools?.some(tool => tool.type === "web_search")) {
        const completed = {
          id: "resp_gw_ws",
          status: "completed",
          output: [
            {
              type: "web_search_call",
              id: "enc+id/with==slashes",
              status: "completed",
              action: {
                type: "search",
                query: `${tokenOrTerm} architecture`,
                sources: [{ type: "url", url: "https://docs.example.com/nebula", title: `${tokenOrTerm} Design Doc` }],
              },
            },
            {
              type: "message",
              id: "msg_gw_ws",
              role: "assistant",
              content: [{ type: "output_text", text: `Summary for ${tokenOrTerm}.` }],
            },
          ],
          usage: { input_tokens: 30, output_tokens: 12 },
        };
        return fragmentedStream([
          sseFrame({ type: "response.output_item.added", output_index: 0, item: { id: "enc+id/with==slashes", type: "web_search_call", status: "in_progress" } }),
          sseFrame({ type: "response.output_item.done", output_index: 0, item: completed.output[0] }),
          sseFrame({ type: "response.output_text.delta", item_id: "msg_gw_ws", output_index: 1, content_index: 0, delta: `Summary for ${tokenOrTerm}.` }),
          sseFrame({ type: "response.output_item.done", output_index: 1, item: completed.output[1] }),
          sseFrame({ type: "response.completed", response: completed }),
        ], 29);
      }
      return fragmentedStream([
        sseFrame({ type: "response.output_text.delta", item_id: "msg_gw_ts", output_index: 0, content_index: 0, delta: "Calling WebSearch next." }),
        sseFrame({
          type: "response.completed",
          response: {
            id: "resp_gw_ts",
            status: "completed",
            output: [{ type: "message", id: "msg_gw_ts", role: "assistant", content: [{ type: "output_text", text: "Calling WebSearch next." }] }],
            usage: { input_tokens: 25, output_tokens: 6 },
          },
        }),
      ], 25);
    },
  };

  let handler;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const runtime = createProviderRuntime({
    home,
    env,
    corePort: server.address().port,
    githubRegistry,
    githubClient,
    secretStore: { close() {} },
    inspectDesktop: async () => false,
    configureClaude: () => ({ app: "configured" }),
    restoreClaude: () => ({ preserved: 0 }),
  });

  const privacy = createLocalPrivacy({ home: privacyHome, env, model: mockPrivacyModel });
  await privacy.action({ action: "enable", revision: privacy.snapshot().revision });
  for (let i = 0; i < 40 && privacy.snapshot().action_pending; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(privacy.snapshot().enabled, true);

  const githubProvider = createGithubProvider({ client: githubClient, registry: githubRegistry });
  const gwKey = "synthetic-claude-gateway-fixture";
  const privacyGateway = await startClaudeGateway({
    port: 0,
    ["api" + "Key"]: gwKey,
    provider: {
      id: "github",
      profileId: () => "codex",
      models: () => [{ id: "mai-code-2.1", name: "MAI Code 2.1" }],
      client: githubProvider.client,
    },
    privacy,
    privacyClient: "claude_app",
    desktopAliases: true,
    messagesSystemMode: "legacy",
    record() {},
  });

  handler = createAdapterHandler({ providerRuntime: runtime, dashboardOptions: { home, env } });
  t.after(async () => {
    await privacyGateway.close();
    privacy.close();
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(privacyHome, { recursive: true, force: true });
  });

  await runtime.manageConnections({
    operation: "client",
    id: "claude_app",
    enabled: true,
    allowed: ["github"],
    deployments: [{ source: "github", model: "mai-code-2.1" }],
  });
  const key = readClientGatewayKeys({ home, env }).claude_app;
  const postAdapter = body => fetch(`${base}/anthropic/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });

  // 1. ToolSearch tool_reference + WebSearch requests through full /anthropic/v1/messages connection router.
  const tsRes = await postAdapter({
    model: "mai-code-2.1",
    max_tokens: 1024,
    stream: true,
    tools: [
      { name: "ToolSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } },
      { name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } }, defer_loading: true },
      { name: "DeferredToolPlaceholder", input_schema: { type: "object", properties: {} }, defer_loading: true },
    ],
    messages: [
      { role: "user", content: "Search docs" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_ts", name: "ToolSearch", input: { query: "select:WebSearch" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_ts", content: [{ type: "tool_reference", tool_name: "WebSearch" }] }] },
    ],
  });
  assert.equal(tsRes.status, 200, tsRes.status !== 200 ? await tsRes.clone().text() : undefined);
  const tsFinal = await readSdkStreamMessage(tsRes, "mai-code-2.1");
  assert.equal(tsFinal.content[0].text, "Calling WebSearch next.");
  assert.deepEqual(seenUpstream[0].tools.map(tool => tool.name), ["ToolSearch", "WebSearch"]);

  const adapterWsRes = await postAdapter({
    model: "mai-code-2.1",
    max_tokens: 4096,
    stream: true,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }],
    messages: [{ role: "user", content: "Perform a web search for the query: Nebula architecture" }],
  });
  assert.equal(adapterWsRes.status, 200, adapterWsRes.status !== 200 ? await adapterWsRes.clone().text() : undefined);
  const adapterWsFinal = await readSdkStreamMessage(adapterWsRes, "mai-code-2.1");
  assert.equal(adapterWsFinal.content[0].type, "server_tool_use");
  assert.equal(adapterWsFinal.content[1].type, "web_search_tool_result");
  assert.deepEqual(adapterWsFinal.usage.server_tool_use, { web_search_requests: 1 });

  // 2. Built-in WebSearch server tool sub-request through Claude HTTP gateway with Local Privacy masking + restoration.
  const wsRes = await fetch(`http://127.0.0.1:${privacyGateway.port}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      Authorization: `Bearer ${gwKey}`,
    },
    body: JSON.stringify({
      model: "mai-code-2.1",
      max_tokens: 4096,
      stream: true,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }],
      messages: [{ role: "user", content: `Perform a web search for the query: ${secretTerm} architecture` }],
    }),
  });
  assert.equal(wsRes.status, 200, wsRes.status !== 200 ? await wsRes.clone().text() : undefined);
  assert.equal(JSON.stringify(seenUpstream[2]).includes(secretTerm), false, "secret must be masked upstream");
  assert.match(JSON.stringify(seenUpstream[2]), /\{\{CCDX_[a-f0-9]+\}\}/);
  const wsFinal = await readSdkStreamMessage(wsRes, "mai-code-2.1");
  assert.equal(wsFinal.content[0].type, "server_tool_use");
  assert.deepEqual(wsFinal.content[0].input, { query: `${secretTerm} architecture` });
  assert.equal(wsFinal.content[1].type, "web_search_tool_result");
  assert.equal(wsFinal.content[1].content[0].title, `${secretTerm} Design Doc`);
  assert.equal(wsFinal.content[2].text, `Summary for ${secretTerm}.`);
  assert.deepEqual(wsFinal.usage.server_tool_use, { web_search_requests: 1 });
});

test("copilotResponsesMessages converts Anthropic document blocks (text, content, base64 PDF & UTF-8 text) in user and tool_result turns", async () => {
  const seen = [];
  const client = {
    async responses(native) {
      seen.push(native);
      return Response.json({
        id: "resp_doc",
        status: "completed",
        output: [{ type: "message", id: "m_doc", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 20, output_tokens: 4 },
      });
    },
  };

  const pdfB64 = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF").toString("base64");
  const utf8TextB64 = Buffer.from("Hello 世界 🚀\nLine 2", "utf8").toString("base64");
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

  const res1 = await copilotResponsesMessages(client, {
    model: "mai-code-2.1",
    tools: [{ name: "FetchAttachment", input_schema: { type: "object", properties: { id: { type: "string" } } } }],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "Architecture Spec",
            context: "Attached from repo root",
            citations: { enabled: true },
            source: { type: "text", media_type: "text/plain", data: "System overview text." },
          },
          {
            type: "document",
            title: null,
            context: null,
            source: { type: "text", media_type: "text/markdown", data: "# Plain markdown" },
          },
          {
            type: "document",
            title: "Visual Notes",
            source: {
              type: "content",
              content: [
                { type: "text", text: "Figure 1 caption" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
              ],
            },
          },
          {
            type: "document",
            title: "Quarterly Report.PDF",
            source: { type: "base64", media_type: "application/pdf", data: pdfB64 },
          },
          {
            type: "document",
            title: "../../etc/passwd",
            context: "Finance summary PDF",
            source: { type: "base64", media_type: "APPLICATION/PDF", data: pdfB64 },
          },
          {
            type: "document",
            title: "notes.md",
            source: { type: "base64", media_type: "text/markdown; charset=UTF-8", data: utf8TextB64 },
          },
          {
            type: "document",
            source: { type: "base64", media_type: "text/plain", data: "" },
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_doc_1", name: "FetchAttachment", input: { id: "att-1" } }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call_doc_1",
          content: [
            {
              type: "document",
              title: "Tool Text Doc",
              source: { type: "text", media_type: "text/plain", data: "Inside tool result." },
            },
            {
              type: "document",
              source: {
                type: "content",
                content: [
                  { type: "text", text: "Nested text" },
                  { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
                ],
              },
            },
            {
              type: "document",
              title: "Tool Spec",
              source: { type: "base64", media_type: "application/pdf", data: pdfB64 },
            },
            {
              type: "document",
              source: { type: "base64", media_type: "text/plain", data: utf8TextB64 },
            },
          ],
        }],
      },
    ],
  });
  assert.equal(res1.status, 200);
  const userContent = seen[0].input[0].content;
  assert.deepEqual(userContent, [
    { type: "input_text", text: "Document: Architecture Spec\nContext: Attached from repo root\n\nSystem overview text." },
    { type: "input_text", text: "# Plain markdown" },
    { type: "input_text", text: "Document: Visual Notes" },
    { type: "input_text", text: "Figure 1 caption" },
    { type: "input_image", image_url: `data:image/png;base64,${pngB64}`, detail: "auto" },
    { type: "input_file", filename: "Quarterly Report.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
    { type: "input_text", text: "Document: ../../etc/passwd\nContext: Finance summary PDF" },
    { type: "input_file", filename: "etc_passwd.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
    { type: "input_text", text: "Document: notes.md\n\nHello 世界 🚀\nLine 2" },
    { type: "input_text", text: "" },
  ]);

  const fnOut = seen[0].input.find(item => item.type === "function_call_output");
  assert.deepEqual(fnOut, {
    type: "function_call_output",
    call_id: "call_doc_1",
    output: [
      { type: "input_text", text: "Document: Tool Text Doc\n\nInside tool result." },
      { type: "input_text", text: "Nested text" },
      { type: "input_image", image_url: `data:image/png;base64,${pngB64}`, detail: "auto" },
      { type: "input_file", filename: "Tool Spec.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
      { type: "input_text", text: "Hello 世界 🚀\nLine 2" },
    ],
  });

  // safePdfFilename covers traversal, control characters, non-ASCII, empty stems, and length bounds.
  assert.equal(safePdfFilename(undefined), "document.pdf");
  assert.equal(safePdfFilename(""), "document.pdf");
  assert.equal(safePdfFilename("..."), "document.pdf");
  assert.equal(safePdfFilename(".pdf"), "document.pdf");
  assert.equal(safePdfFilename("中文文档.pdf"), "document.pdf");
  assert.equal(safePdfFilename("bad\r\nheader\0.pdf"), "badheader.pdf");
  assert.equal(safePdfFilename("../../etc/passwd"), "etc_passwd.pdf");
  assert.equal(safePdfFilename("a".repeat(250) + ".pdf"), `${"a".repeat(120)}.pdf`);
});

test("copilotResponsesMessages validates document sources and blocks remote URLs, invalid base64/UTF-8, oversized PDFs, and deep nesting", async () => {
  let calls = 0;
  const client = {
    async responses() {
      calls += 1;
      throw new Error("should not call upstream");
    },
  };

  // Remote URL document source is rejected cleanly (matches CCDX no-SSRF image URL policy) without leaking URL.
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [{ type: "document", source: { type: "url", url: "http://169.254.169.254/latest/meta-data" } }] }],
    }),
    err => err.statusCode === 400
      && err.code === "ccdx_copilot_messages_content_unsupported"
      && err.blockType === "document"
      && !err.message.includes("169.254.169.254"),
  );

  // Unsupported document source type (e.g. Anthropic Files API file_id) and unsupported base64 media_type.
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_secret_123" } }] }],
    }),
    err => err.statusCode === 400
      && err.code === "ccdx_copilot_messages_content_unsupported"
      && err.sourceType === "file"
      && !err.message.includes("file_secret_123"),
  );
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/zip", data: "UEsDBA==" } }] }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_unsupported",
  );
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "text/plain; charset=iso-8859-1", data: "SGVsbG8=" } }] }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_unsupported",
  );

  // Invalid base64, empty PDF, non-canonical padding bits, data URL injection, invalid UTF-8, and >32MiB PDF.
  for (const badDoc of [
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "not-valid-base64!" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AB==" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "data:application/pdf;base64,JVBERi0=" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA".repeat(Math.ceil((32 * 1024 * 1024) / 3) + 1) } },
    { type: "document", source: { type: "base64", media_type: "text/plain", data: Buffer.from([0xff, 0xfe, 0xfd]).toString("base64") } },
    { type: "document", source: { type: "text", data: 123 } },
    { type: "document", source: { type: "content", content: 42 } },
    { type: "document", title: 99, source: { type: "text", data: "hi" } },
    { type: "document", source: null },
  ]) {
    await assert.rejects(
      copilotResponsesMessages(client, {
        model: "mai-code-2.1",
        messages: [{ role: "user", content: [badDoc] }],
      }),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
    );
  }

  // Excessive nested document recursion is rejected safely.
  let nested = { type: "text", text: "leaf" };
  for (let i = 0; i < 6; i++) {
    nested = { type: "document", source: { type: "content", content: [nested] } };
  }
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: [nested] }],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
  );

  // tool_reference nested inside document.source.content inside tool_result stays rejected.
  await assert.rejects(
    copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      tools: [{ name: "Lookup", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool_use", id: "c_nested_ref", name: "Lookup", input: {} }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "c_nested_ref",
            content: [{
              type: "document",
              source: { type: "content", content: [{ type: "tool_reference", tool_name: "Lookup" }] },
            }],
          }],
        },
      ],
    }),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_unsupported" && err.blockType === "tool_reference",
  );

  assert.equal(calls, 0);
});

test("copilotMessages Chat route converts text, content, and UTF-8 base64 document blocks and cleanly rejects PDF and remote URL documents", async () => {
  const seen = [];
  const client = {
    async chatCompletions(payload) {
      seen.push(payload);
      return Response.json({
        id: "chat_doc",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 15, completion_tokens: 3 },
      });
    },
  };

  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const utf8B64 = Buffer.from("UTF-8 file body: café", "utf8").toString("base64");
  const pdfB64 = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");

  const ok = await copilotMessages(client, {
    model: "gemini-4-carbon",
    tools: [{ name: "ReadDoc", input_schema: { type: "object" } }],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "Spec.txt",
            context: "User attachment",
            source: { type: "text", media_type: "text/plain", data: "Plain document body." },
          },
          {
            type: "document",
            title: "Mixed Content",
            source: {
              type: "content",
              content: [
                { type: "text", text: "Caption" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
              ],
            },
          },
          {
            type: "document",
            source: { type: "base64", media_type: "text/plain; charset=utf-8", data: utf8B64 },
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_chat_doc", name: "ReadDoc", input: {} }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call_chat_doc",
          content: [
            {
              type: "document",
              title: "Tool Doc",
              source: { type: "text", media_type: "text/plain", data: "Tool doc text" },
            },
            {
              type: "document",
              source: { type: "content", content: [{ type: "text", text: "Part A" }, { type: "text", text: "Part B" }] },
            },
            {
              type: "document",
              source: { type: "base64", media_type: "text/markdown", data: utf8B64 },
            },
          ],
        }],
      },
    ],
  }, {}, "chat");
  assert.equal(ok.status, 200);
  assert.deepEqual(seen[0].messages[0], {
    role: "user",
    content: [
      { type: "text", text: "Document: Spec.txt\nContext: User attachment\n\nPlain document body." },
      { type: "text", text: "Document: Mixed Content" },
      { type: "text", text: "Caption" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${pngB64}` } },
      { type: "text", text: "UTF-8 file body: café" },
    ],
  });
  assert.deepEqual(seen[0].messages[2], {
    role: "tool",
    tool_call_id: "call_chat_doc",
    content: "Document: Tool Doc\n\nTool doc text\nPart A\nPart B\nUTF-8 file body: café",
  });

  // Chat route rejects PDF documents cleanly with a clear safe message without leaking title or bytes.
  await assert.rejects(
    copilotMessages(client, {
      model: "gemini-4-carbon",
      messages: [{
        role: "user",
        content: [{ type: "document", title: "SECRET_SALARY_PDF", source: { type: "base64", media_type: "application/pdf", data: pdfB64 } }],
      }],
    }, {}, "chat"),
    err => err.statusCode === 400
      && err.code === "ccdx_copilot_messages_content_unsupported"
      && /PDF document blocks are not supported on this Copilot Chat route/i.test(err.message)
      && !err.message.includes("SECRET_SALARY_PDF")
      && !err.message.includes(pdfB64),
  );

  // Chat route rejects remote URL document sources cleanly without leaking URL.
  await assert.rejects(
    copilotMessages(client, {
      model: "gemini-4-carbon",
      messages: [{
        role: "user",
        content: [{ type: "document", source: { type: "url", url: "https://internal.corp/secret.pdf" } }],
      }],
    }, {}, "chat"),
    err => err.statusCode === 400
      && err.code === "ccdx_copilot_messages_content_unsupported"
      && !err.message.includes("internal.corp"),
  );

  // Image nested inside document.source.content inside tool_result on Chat route is rejected with tool_result_unsupported.
  await assert.rejects(
    copilotMessages(client, {
      model: "gemini-4-carbon",
      tools: [{ name: "ReadDoc", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "read" },
        { role: "assistant", content: [{ type: "tool_use", id: "call_img_doc", name: "ReadDoc", input: {} }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "call_img_doc",
            content: [{
              type: "document",
              source: { type: "content", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } }] },
            }],
          }],
        },
      ],
    }, {}, "chat"),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_tool_result_unsupported",
  );
});

test("copilotResponsesMessages and copilotMessages convert Anthropic search_result blocks in user and tool_result turns", async () => {
  const responsesSeen = [];
  const chatSeen = [];
  const responsesClient = {
    async responses(native) {
      responsesSeen.push(native);
      return Response.json({
        id: "resp_sr",
        status: "completed",
        output: [{ type: "message", id: "m_sr", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    },
  };
  const chatClient = {
    async chatCompletions(payload) {
      chatSeen.push(payload);
      return Response.json({
        id: "chat_sr",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
    },
  };

  const searchBlock = {
    type: "search_result",
    title: "Copilot CLI Reference",
    source: "https://docs.github.com/copilot/cli",
    citations: { enabled: true },
    content: [
      { type: "text", text: "First snippet paragraph." },
      { type: "text", text: "Second snippet paragraph." },
    ],
  };
  const minimalSearchBlock = {
    type: "search_result",
    title: "",
    source: "kb://internal-doc",
    content: [],
  };
  const expectedFull = "Search result: Copilot CLI Reference\nSource: https://docs.github.com/copilot/cli\n\nFirst snippet paragraph.\n\nSecond snippet paragraph.";
  const expectedMinimal = "Search result\nSource: kb://internal-doc";

  const req = {
    tools: [{ name: "SearchKB", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [searchBlock, minimalSearchBlock] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_sr_1", name: "SearchKB", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sr_1", content: [searchBlock] }] },
    ],
  };

  assert.equal((await copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", ...req })).status, 200);
  assert.deepEqual(responsesSeen[0].input[0].content, [
    { type: "input_text", text: expectedFull },
    { type: "input_text", text: expectedMinimal },
  ]);
  assert.deepEqual(responsesSeen[0].input[2], {
    type: "function_call_output",
    call_id: "call_sr_1",
    output: [{ type: "input_text", text: expectedFull }],
  });

  assert.equal((await copilotMessages(chatClient, { model: "gemini-4-carbon", ...req }, {}, "chat")).status, 200);
  assert.deepEqual(chatSeen[0].messages[0], {
    role: "user",
    content: [
      { type: "text", text: expectedFull },
      { type: "text", text: expectedMinimal },
    ],
  });
  assert.deepEqual(chatSeen[0].messages[2], {
    role: "tool",
    tool_call_id: "call_sr_1",
    content: expectedFull,
  });

  // Malformed search_result blocks fail with 400 content_invalid on both routes.
  for (const bad of [
    { type: "search_result", title: "Bad", source: "https://example.com" },
    { type: "search_result", title: "Bad", source: "https://example.com", content: [{ type: "image", source: {} }] },
    { type: "search_result", title: 123, source: "https://example.com", content: [] },
    { type: "search_result", title: "Bad", source: { url: "https://example.com" }, content: [] },
  ]) {
    await assert.rejects(
      copilotResponsesMessages(responsesClient, { model: "mai-code-2.1", messages: [{ role: "user", content: [bad] }] }),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
    );
    await assert.rejects(
      copilotMessages(chatClient, { model: "gemini-4-carbon", messages: [{ role: "user", content: [bad] }] }, {}, "chat"),
      err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
    );
  }
});

test("copilotMessages Chat route replays assistant thinking and redacted_thinking history cleanly while rejecting them in user turns", async () => {
  const seen = [];
  const client = {
    async chatCompletions(payload) {
      seen.push(payload);
      return Response.json({
        id: "chat_think",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "continued" } }],
        usage: { prompt_tokens: 18, completion_tokens: 4 },
      });
    },
  };

  const res = await copilotMessages(client, {
    model: "gemini-4-carbon",
    tools: [{ name: "Lookup", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "Turn 1" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Step-by-step reasoning", signature: "sig_turn1" },
          { type: "redacted_thinking", data: "opaque_encrypted_blob" },
          { type: "text", text: "Answer 1" },
        ],
      },
      { role: "user", content: "Turn 2" },
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "opaque_tool_thought" },
          { type: "tool_use", id: "call_th_1", name: "Lookup", input: { q: "x" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_th_1", content: "found" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Thinking-only assistant message", signature: "sig_only" },
        ],
      },
      { role: "user", content: "Turn 3" },
    ],
  }, {}, "chat");
  assert.equal(res.status, 200);
  assert.deepEqual(seen[0].messages, [
    { role: "user", content: [{ type: "text", text: "Turn 1" }] },
    { role: "assistant", content: "Answer 1" },
    { role: "user", content: [{ type: "text", text: "Turn 2" }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_th_1", type: "function", function: { name: "Lookup", arguments: '{"q":"x"}' } }],
    },
    { role: "tool", tool_call_id: "call_th_1", content: "found" },
    { role: "user", content: [{ type: "text", text: "Turn 3" }] },
  ]);

  // Malformed assistant thinking / redacted_thinking types still fail with content_invalid.
  await assert.rejects(
    copilotMessages(client, {
      model: "gemini-4-carbon",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "thinking", thinking: 123 }] },
      ],
    }, {}, "chat"),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
  );
  await assert.rejects(
    copilotMessages(client, {
      model: "gemini-4-carbon",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "redacted_thinking", data: 123 }] },
      ],
    }, {}, "chat"),
    err => err.statusCode === 400 && err.code === "ccdx_copilot_messages_content_invalid",
  );

  // thinking / redacted_thinking in user messages remains rejected with safe diagnostic block type.
  for (const kind of ["thinking", "redacted_thinking"]) {
    await assert.rejects(
      copilotMessages(client, {
        model: "gemini-4-carbon",
        messages: [{ role: "user", content: [{ type: kind, thinking: "SECRET", data: "SECRET" }] }],
      }, {}, "chat"),
      err => err.statusCode === 400
        && err.code === "ccdx_copilot_messages_content_unsupported"
        && err.blockType === kind
        && err.message.includes(`(${kind})`)
        && !err.message.includes("SECRET"),
    );
  }
});

test("Unsupported content blocks include sanitized bounded blockType diagnostics and never leak user payloads on Responses and Chat routes", async () => {
  const noopResponses = { async responses() { throw new Error("unreachable"); } };
  const noopChat = { async chatCompletions() { throw new Error("unreachable"); } };

  assert.equal(safeBlockTypeToken("mcp_tool_use"), "mcp_tool_use");
  assert.equal(safeBlockTypeToken("custom.v1-block"), "custom.v1-block");
  assert.equal(safeBlockTypeToken("bad type with spaces"), "unknown");
  assert.equal(safeBlockTypeToken("line1\r\nline2"), "unknown");
  assert.equal(safeBlockTypeToken("a".repeat(49)), "unknown");
  assert.equal(safeBlockTypeToken("ghp_" + "a".repeat(36)), "unknown");
  assert.equal(safeBlockTypeToken(""), "unknown");
  assert.equal(safeBlockTypeToken(null), "unknown");

  const secretPayload = "TOP_SECRET_USER_TEXT_998877";
  const cases = [
    { block: { type: "mcp_tool_use", name: "secret_tool", input: { text: secretPayload } }, expected: "mcp_tool_use" },
    { block: { type: "custom.v1-block", text: secretPayload }, expected: "custom.v1-block" },
    { block: { type: `bad block ${secretPayload}`, text: secretPayload }, expected: "unknown" },
    { block: { type: "z".repeat(60), text: secretPayload }, expected: "unknown" },
    { block: { type: "ghp_" + "a".repeat(36), text: secretPayload }, expected: "unknown" },
    { block: { type: 42, text: secretPayload }, expected: "unknown" },
    { block: null, expected: "unknown" },
  ];

  for (const { block, expected } of cases) {
    for (const [label, invoke] of [
      ["responses user", () => copilotResponsesMessages(noopResponses, { model: "mai-code-2.1", messages: [{ role: "user", content: [block] }] })],
      ["chat user", () => copilotMessages(noopChat, { model: "gemini-4-carbon", messages: [{ role: "user", content: [block] }] }, {}, "chat")],
      ["responses tool_result", () => copilotResponsesMessages(noopResponses, {
        model: "mai-code-2.1",
        tools: [{ name: "Lookup", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "tool_use", id: "call_bad_tr", name: "Lookup", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_bad_tr", content: [block] }] },
        ],
      })],
      ["chat tool_result", () => copilotMessages(noopChat, {
        model: "gemini-4-carbon",
        tools: [{ name: "Lookup", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "tool_use", id: "call_bad_tr", name: "Lookup", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_bad_tr", content: [block] }] },
        ],
      }, {}, "chat")],
    ]) {
      await assert.rejects(
        invoke(),
        err => {
          assert.equal(err.statusCode, 400, label);
          assert.equal(err.code, "ccdx_copilot_messages_content_unsupported", label);
          assert.equal(err.param, "messages", label);
          assert.equal(err.blockType, expected, label);
          assert.ok(err.message.includes(`(${expected})`), `${label}: ${err.message}`);
          assert.equal(err.message.includes(secretPayload), false, `${label} leaked payload`);
          assert.equal(err.message.includes("ghp_"), false, `${label} leaked token`);
          assert.ok(err.message.length <= 240, `${label} exceeded gateway diagnostic cap`);
          return true;
        },
      );
    }

    // Assistant unsupported blocks also report sanitized blockType without leaking payloads.
    for (const [label, invoke] of [
      ["responses assistant", () => copilotResponsesMessages(noopResponses, { model: "mai-code-2.1", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [block] }] })],
      ["chat assistant", () => copilotMessages(noopChat, { model: "gemini-4-carbon", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [block] }] }, {}, "chat")],
    ]) {
      await assert.rejects(
        invoke(),
        err => {
          assert.equal(err.statusCode, 400, label);
          assert.equal(err.code, "ccdx_copilot_messages_assistant_content_unsupported", label);
          assert.equal(err.param, "messages", label);
          assert.equal(err.blockType, expected, label);
          assert.ok(err.message.includes(`(${expected})`), `${label}: ${err.message}`);
          assert.equal(err.message.includes(secretPayload), false, `${label} leaked payload`);
          assert.equal(err.message.includes("ghp_"), false, `${label} leaked token`);
          assert.ok(err.message.length <= 240, `${label} exceeded gateway diagnostic cap`);
          return true;
        },
      );
    }
  }
});

test("Messages history transfer accepts search_result blocks in user and tool_result turns and rejects unsupported nested content or source-owned state", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-search-result-transfer-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const headers = { "x-conversation-id": "search-result-session" };
  let guard = createConversationSourceGuard(options);
  let transfer = createMessagesHistoryTransfer(options);
  const prepare = (profile, body) => guard("generic-native-client", profile, body, headers, "b".repeat(64), {
    profiles: ["source-one", "source-two"],
    prepare: input => transfer.prepare(input),
  });

  const userSearchBlock = {
    type: "search_result",
    source: "https://docs.example.com/search-result",
    title: "Search Guide",
    citations: { enabled: true },
    content: [{ type: "text", text: "Result excerpt", cache_control: { type: "ephemeral" } }],
  };
  const toolSearchBlock = {
    type: "search_result",
    source: "https://docs.example.com/tool-search",
    title: "Tool Search Guide",
    content: [{ type: "text", text: "Tool result excerpt" }],
  };

  // Seed conversation on source-one.
  const seed = await prepare("source-one", {
    model: "model-one",
    messages: [{ role: "user", content: [structuredClone(userSearchBlock)] }],
  });
  await seed?.commit();
  seed?.release();

  // Switch to source-two with search_result in both a user message and a completed tool_result.
  const switched = {
    model: "model-two",
    messages: [
      { role: "user", content: [structuredClone(userSearchBlock)] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "source-one thought", signature: "sig-one" },
          { type: "tool_use", id: "call_sr_1", name: "Lookup", input: { query: "guide" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_sr_1", content: [structuredClone(toolSearchBlock)] }],
      },
      { role: "assistant", content: [{ type: "text", text: "Summary from search results." }] },
      { role: "user", content: "Follow up" },
    ],
  };
  const originalSwitched = structuredClone(switched);
  const expectedSearchUser = structuredClone(switched.messages[0]);
  const expectedSearchTool = structuredClone(switched.messages[2]);
  const plan = await prepare("source-two", switched);
  assert.deepEqual(switched.messages[0], expectedSearchUser);
  assert.deepEqual(switched.messages[2], expectedSearchTool);
  assert.deepEqual(switched.messages[1].content, [{ type: "tool_use", id: "call_sr_1", name: "Lookup", input: { query: "guide" } }]);
  await plan.commit();
  plan.release();

  // Follow-up turn on source-two with changed nested cache_control preserves the signed prefix and current thinking.
  guard = createConversationSourceGuard(options);
  transfer = createMessagesHistoryTransfer(options);
  const continued = structuredClone(originalSwitched);
  delete continued.messages[0].content[0].content[0].cache_control;
  continued.messages.push(
    { role: "assistant", content: [{ type: "thinking", thinking: "source-two thought", signature: "sig-two" }, { type: "tool_use", id: "call_sr_2", name: "Lookup", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_sr_2", content: [structuredClone(toolSearchBlock)] }] },
  );
  const contPlan = await prepare("source-two", continued);
  assert.equal(continued.messages.at(-2).content[0].signature, "sig-two");
  contPlan.release();

  // Unsupported nested content or invalid search_result shapes fail closed with 409 content_unsupported on source switch.
  const unsupportedSearchBlocks = [
    { type: "search_result", title: "Bad nested image", source: "https://example.com", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
    { type: "search_result", title: "Bad nested document", source: "https://example.com", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } }] },
    { type: "search_result", title: "Bad nested thinking", source: "https://example.com", content: [{ type: "thinking", thinking: "hidden", signature: "sig" }] },
    { type: "search_result", title: "Non-array content", source: "https://example.com", content: "plain string" },
    { type: "search_result", title: 123, source: "https://example.com", content: [{ type: "text", text: "ok" }] },
    { type: "search_result", title: "Bad source", source: { url: "https://example.com" }, content: [{ type: "text", text: "ok" }] },
  ];
  for (const badBlock of unsupportedSearchBlocks) {
    const userCase = {
      model: "model-one",
      messages: [
        { role: "user", content: [structuredClone(badBlock)] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: "switch" },
      ],
    };
    await assert.rejects(
      async () => prepare("source-one", userCase),
      err => err.statusCode === 409 && err.code === "ccdx_history_transfer_content_unsupported",
    );

    const toolCase = {
      model: "model-one",
      messages: [
        { role: "user", content: [structuredClone(userSearchBlock)] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_bad", name: "Lookup", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_bad", content: [structuredClone(badBlock)] }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: "switch" },
      ],
    };
    await assert.rejects(
      async () => prepare("source-one", toolCase),
      err => err.statusCode === 409 && err.code === "ccdx_history_transfer_content_unsupported",
    );
  }

  // Source-owned state anywhere inside search_result still fails closed with 409 rebuild_required.
  const forbiddenStateSearchBlocks = [
    { type: "search_result", title: "Remote file", source: "https://example.com", file_id: "file_123", content: [{ type: "text", text: "ok" }] },
    { type: "search_result", title: "Nested container", source: "https://example.com", content: [{ type: "text", text: "ok", container_id: "ctr_123" }] },
    { type: "search_result", title: "Encrypted", source: "https://example.com", citations: { encrypted_content: "opaque" }, content: [{ type: "text", text: "ok" }] },
    { type: "search_result", title: "Compaction", source: "https://example.com", content: [{ type: "compaction", encrypted_content: "opaque" }] },
  ];
  for (const stateBlock of forbiddenStateSearchBlocks) {
    const userState = {
      model: "model-one",
      messages: [
        { role: "user", content: [structuredClone(stateBlock)] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: "switch" },
      ],
    };
    await assert.rejects(
      async () => prepare("source-one", userState),
      err => err.statusCode === 409 && err.code === "ccdx_history_transfer_rebuild_required",
    );

    const toolState = {
      model: "model-one",
      messages: [
        { role: "user", content: [structuredClone(userSearchBlock)] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_state", name: "Lookup", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_state", content: [structuredClone(stateBlock)] }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: "switch" },
      ],
    };
    await assert.rejects(
      async () => prepare("source-one", toolState),
      err => err.statusCode === 409 && err.code === "ccdx_history_transfer_rebuild_required",
    );
  }
});
