import assert from "node:assert/strict";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { copilotResponsesMessages } from "../src/copilot-messages-responses.mjs";
import { copilotMessages } from "../src/copilot-messages.mjs";
import { admissionStreamError, extractUpstreamError, sanitizeUpstreamError, translateUpstreamErrorResponse } from "../src/copilot-messages-errors.mjs";
import { isUpstreamErrorBodyTimedOut } from "../src/http-transport.mjs";
import { createSourceAdmission, sourceLimitFeedback } from "../src/source-admission.mjs";
import { buildMessagesUsageRecord } from "../src/usage-store.mjs";

const encoder = new TextEncoder();

function sseFrame(event, data) {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseSseEvents(text) {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map(chunk => {
      const dataLine = chunk.split("\n").find(line => line.startsWith("data: "));
      return dataLine ? JSON.parse(dataLine.slice(6)) : null;
    })
    .filter(Boolean);
}

function collectStreamResult(events) {
  const blocks = [];
  let current = null;
  let stopReason = null;
  let stopSequence = undefined;
  let startUsage = null;
  let usage = null;
  for (const event of events) {
    if (event.type === "message_start") {
      startUsage = event.message?.usage ?? null;
    } else if (event.type === "content_block_start") {
      current = event.content_block.type === "text"
        ? { type: "text", text: event.content_block.text || "" }
        : event.content_block.type === "tool_use"
          ? { ...event.content_block, inputJson: "" }
          : { ...event.content_block };
      blocks.push(current);
    } else if (event.type === "content_block_delta" && current && event.delta?.type === "text_delta") {
      current.text += event.delta.text;
    } else if (event.type === "content_block_delta" && current && event.delta?.type === "input_json_delta") {
      current.inputJson += event.delta.partial_json;
    } else if (event.type === "content_block_stop") {
      if (current?.type === "tool_use") {
        current.input = JSON.parse(current.inputJson || "{}");
        delete current.inputJson;
      }
      current = null;
    } else if (event.type === "message_delta") {
      stopReason = event.delta?.stop_reason ?? null;
      stopSequence = event.delta?.stop_sequence;
      usage = event.usage ?? null;
    }
  }
  return { blocks, stopReason, stopSequence, startUsage, usage };
}

function streamResponse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("copilotResponsesMessages validates stop_sequences and never forwards them to upstream Responses", async () => {
  const sentBodies = [];
  const client = {
    async responses(native) {
      sentBodies.push(native);
      return Response.json({
        id: "resp_ok",
        status: "completed",
        output: [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    },
  };

  for (const stop_sequences of [undefined, null, [], ["\n"], [" ", "\n\n", "\n"]]) {
    const res = await copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: "hi" }],
      ...(stop_sequences !== undefined ? { stop_sequences } : {}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stop_reason, "end_turn");
    assert.equal(body.stop_sequence, null);
  }
  for (const sent of sentBodies) {
    assert.equal("stop_sequences" in sent, false);
    assert.equal("stop" in sent, false);
  }

  const invalidCases = [
    "END",
    123,
    {},
    [""],
    [1],
    [null],
    ["ok", ""],
    ["a".repeat(4097)],
    Array.from({ length: 257 }, (_, i) => `s${i}`),
  ];
  for (const stop_sequences of invalidCases) {
    await assert.rejects(
      copilotResponsesMessages(client, {
        model: "mai-code-2.1",
        messages: [{ role: "user", content: "hi" }],
        stop_sequences,
      }),
      error => error.statusCode === 400
        && error.code === "ccdx_copilot_messages_stop_sequences_invalid"
        && error.errorType === "invalid_request_error"
        && error.param === "stop_sequences",
    );
  }
});

test("copilotResponsesMessages non-streaming enforces stop_sequences deterministically across edge cases", async () => {
  const makeClient = responsePayload => ({
    async responses() {
      return Response.json(responsePayload);
    },
  });

  // Earliest end index wins; equal end index breaks ties by earliest start.
  const cases = [
    {
      name: "single stop sequence truncates suffix",
      text: "hello\nworld",
      stop_sequences: ["\n"],
      expectedText: "hello",
      expectedSeq: "\n",
    },
    {
      name: "earliest end wins over longer overlapping sequence",
      text: "alpha\n\nbeta",
      stop_sequences: ["\n\n", "\n"],
      expectedText: "alpha",
      expectedSeq: "\n",
    },
    {
      name: "equal end index prefers earliest start",
      text: "xxabcyy",
      stop_sequences: ["bc", "abc"],
      expectedText: "xx",
      expectedSeq: "abc",
    },
    {
      name: "match at index 0 returns empty content",
      text: "STOP everything",
      stop_sequences: ["STOP"],
      expectedText: null,
      expectedSeq: "STOP",
    },
    {
      name: "non-matching stop sequence leaves response untouched",
      text: "nothing to stop here",
      stop_sequences: ["</done>", "\n\n"],
      expectedText: "nothing to stop here",
      expectedSeq: null,
      expectedStopReason: "end_turn",
    },
  ];

  for (const tc of cases) {
    const client = makeClient({
      id: "resp_case",
      status: "completed",
      output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: tc.text }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const res = await copilotResponsesMessages(client, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: "hi" }],
      stop_sequences: tc.stop_sequences,
    });
    const body = await res.json();
    assert.equal(body.stop_reason, tc.expectedStopReason ?? "stop_sequence", tc.name);
    assert.equal(body.stop_sequence, tc.expectedSeq, tc.name);
    if (tc.expectedText === null) {
      assert.deepEqual(body.content, [], tc.name);
    } else {
      assert.deepEqual(body.content, [{ type: "text", text: tc.expectedText }], tc.name);
    }
  }

  // Drops trailing tool_use when text before it matches a stop sequence; preserves preceding redacted_thinking.
  const toolAndReasoningClient = makeClient({
    id: "resp_tool",
    status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", encrypted_content: "cipher_abc" },
      { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "yes</ans>extra" }] },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "Bash", arguments: "{\"cmd\":\"ls\"}" },
    ],
    usage: { input_tokens: 12, output_tokens: 7 },
  });
  const toolRes = await copilotResponsesMessages(toolAndReasoningClient, {
    model: "mai-code-2.1",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    stop_sequences: ["</ans>"],
  });
  const toolBody = await toolRes.json();
  assert.equal(toolBody.stop_reason, "stop_sequence");
  assert.equal(toolBody.stop_sequence, "</ans>");
  assert.equal(toolBody.content.length, 2);
  assert.equal(toolBody.content[0].type, "redacted_thinking");
  assert.deepEqual(toolBody.content[1], { type: "text", text: "yes" });

  // Upgrades incomplete(max_output_tokens) to stop_sequence when a stop sequence was already reached.
  const maxTokensClient = makeClient({
    id: "resp_max",
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "prefix\ncutoff" }] }],
    usage: { input_tokens: 20, output_tokens: 64 },
  });
  const maxTokensRes = await copilotResponsesMessages(maxTokensClient, {
    model: "mai-code-2.1",
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
    stop_sequences: ["\n"],
  });
  const maxTokensBody = await maxTokensRes.json();
  assert.equal(maxTokensBody.stop_reason, "stop_sequence");
  assert.equal(maxTokensBody.stop_sequence, "\n");
  assert.deepEqual(maxTokensBody.content, [{ type: "text", text: "prefix" }]);

  // Refusal text is never rewritten into stop_sequence.
  const refusalClient = makeClient({
    id: "resp_refuse",
    status: "completed",
    output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "refusal", refusal: "Cannot comply\nPolicy." }] }],
    usage: { input_tokens: 5, output_tokens: 4 },
  });
  const refusalRes = await copilotResponsesMessages(refusalClient, {
    model: "mai-code-2.1",
    messages: [{ role: "user", content: "hi" }],
    stop_sequences: ["\n"],
  });
  const refusalBody = await refusalRes.json();
  assert.equal(refusalBody.stop_reason, "refusal");
  assert.equal(refusalBody.stop_sequence, null);
  assert.deepEqual(refusalBody.content, [{ type: "text", text: "Cannot comply\nPolicy." }]);
});

test("copilotResponsesMessages streaming stops immediately on match, cancels upstream, and settles admission slot as success", async () => {
  for (const sourceBodyManaged of [false, true]) {
    const order = [];
    let firstController;
    let upstreamCalls = 0;
    const admission = createSourceAdmission({ initialLimit: 1, now: () => 1_000_000 });
    const rawClient = {
      async responses() {
        upstreamCalls++;
        if (upstreamCalls === 1) {
          return new Response(new ReadableStream({
            start(controller) {
              firstController = controller;
              controller.enqueue(sseFrame("response.output_text.delta", {
                type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "hello",
              }));
            },
            cancel() {
              order.push("upstream cancel");
            },
          }), { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        order.push("next dispatch");
        return streamResponse([
          sseFrame("response.completed", {
            type: "response.completed",
            response: {
              id: "resp_2", status: "completed",
              output: [{ type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "second" }] }],
              usage: { input_tokens: 2, output_tokens: 1 },
            },
          }),
        ]);
      },
    };
    const admittedClient = admission.wrap(rawClient, () => ({
      source: "github",
      account: `acct-stop-${sourceBodyManaged}`,
    }));

    const firstRes = await copilotResponsesMessages(admittedClient, {
      model: "mai-code-2.1",
      stream: true,
      messages: [{ role: "user", content: "first" }],
      stop_sequences: ["\n"],
    }, { sourceBodyManaged });
    while (!firstController) await new Promise(resolve => setImmediate(resolve));

    const secondPromise = copilotResponsesMessages(admittedClient, {
      model: "mai-code-2.1",
      stream: true,
      messages: [{ role: "user", content: "second" }],
    }, { sourceBodyManaged });
    while (admission.snapshot()[0].queued !== 1) await new Promise(resolve => setImmediate(resolve));

    // Read the first chunk before the newline arrives — single-char stop sequence has zero holdback.
    const reader = firstRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    while (!collected.includes("\"hello\"")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      collected += decoder.decode(value, { stream: true });
    }

    // Now send the newline + trailing tokens WITHOUT closing upstream stream.
    firstController.enqueue(sseFrame("response.output_text.delta", {
      type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: " world\nshould not appear",
    }));
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    collected += decoder.decode();

    const parsed = collectStreamResult(parseSseEvents(collected));
    assert.deepEqual(parsed.blocks, [{ type: "text", text: "hello world" }]);
    assert.equal(parsed.stopReason, "stop_sequence");
    assert.equal(parsed.stopSequence, "\n");
    // Missing upstream usage must never be fabricated as measured 0/0.
    assert.deepEqual(parsed.startUsage, {});
    assert.deepEqual(parsed.usage, {});
    assert.equal(buildMessagesUsageRecord({ model: "mai-code-2.1", usage: { ...parsed.startUsage, ...parsed.usage } }), null);
    const sdkClient = new Anthropic({
      ["api" + "Key"]: "synthetic-sdk-fixture",
      maxRetries: 0,
      fetch: async () => new Response(collected, { headers: { "content-type": "text/event-stream" } }),
    });
    const sdkMsg = await sdkClient.messages.stream({
      model: "mai-code-2.1",
      max_tokens: 64,
      messages: [{ role: "user", content: "first" }],
    }).finalMessage();
    assert.deepEqual(sdkMsg.content, [{ type: "text", text: "hello world" }]);
    assert.equal(sdkMsg.stop_reason, "stop_sequence");
    assert.equal(sdkMsg.stop_sequence, "\n");
    assert.equal(sdkMsg.usage.input_tokens, undefined);
    assert.equal(sdkMsg.usage.output_tokens, undefined);
    assert.equal(buildMessagesUsageRecord({ model: "mai-code-2.1", usage: sdkMsg.usage }), null);

    const secondRes = await secondPromise;
    const secondParsed = collectStreamResult(parseSseEvents(await secondRes.text()));
    assert.deepEqual(secondParsed.blocks, [{ type: "text", text: "second" }]);
    assert.deepEqual(
      order,
      ["upstream cancel", "next dispatch"],
      `Expected upstream cancel before next dispatch (sourceBodyManaged=${sourceBodyManaged})`,
    );
    const snap = admission.snapshot()[0];
    assert.equal(snap.active, 0);
    assert.equal(snap.model_limits.length, 0);
    assert.ok(snap.limit >= 1);
    admission.close();
  }
});

test("copilotResponsesMessages streaming handles split multi-char sequences, surrogate pairs, index-0 matches, multi-block transitions, and errors", async () => {
  // 1. Partial-prefix false alarm + surrogate pair boundary preservation + completion flush.
  const surrogateChunks = [
    sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "hi 😀ab" }),
    sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "</en" }),
    sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "x" }),
    sseFrame("response.completed", {
      type: "response.completed",
      response: {
        id: "resp_surrogate",
        status: "completed",
        output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "hi 😀ab</enx" }] }],
        usage: { input_tokens: 6, output_tokens: 4 },
      },
    }),
  ];
  const surrogateRes = await copilotResponsesMessages({ async responses() { return streamResponse(surrogateChunks); } }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "emoji" }],
    stop_sequences: ["</end>"],
  });
  const surrogateEvents = parseSseEvents(await surrogateRes.text());
  for (const event of surrogateEvents) {
    if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
      // Every individual text_delta must be well-formed UTF-16 (no split surrogate pair).
      assert.equal(event.delta.text.isWellFormed(), true, `Split surrogate in delta: ${JSON.stringify(event.delta.text)}`);
    }
  }
  const surrogateParsed = collectStreamResult(surrogateEvents);
  assert.deepEqual(surrogateParsed.blocks, [{ type: "text", text: "hi 😀ab</enx" }]);
  assert.equal(surrogateParsed.stopReason, "end_turn");
  assert.equal(surrogateParsed.stopSequence, null);

  // 2. Match at index 0 emits no empty text block.
  const index0Res = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "</" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "end>after" }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "idx0" }],
    stop_sequences: ["</end>"],
  });
  const index0Events = parseSseEvents(await index0Res.text());
  assert.equal(index0Events.some(event => event.type === "content_block_start"), false);
  const index0Parsed = collectStreamResult(index0Events);
  assert.deepEqual(index0Parsed.blocks, []);
  assert.equal(index0Parsed.stopReason, "stop_sequence");
  assert.equal(index0Parsed.stopSequence, "</end>");

  // 3. Multi-block transition flushes pending tail of block 0 before matching in block 1.
  const multiBlockRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "hi" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 1, delta: "thereSTOPmore" }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "multi" }],
    stop_sequences: ["STOP"],
  });
  const multiParsed = collectStreamResult(parseSseEvents(await multiBlockRes.text()));
  assert.deepEqual(multiParsed.blocks, [
    { type: "text", text: "hi" },
    { type: "text", text: "there" },
  ]);
  assert.equal(multiParsed.stopReason, "stop_sequence");
  assert.equal(multiParsed.stopSequence, "STOP");

  // 4. Upstream error flushes buffered pending text before emitting error event.
  const errorRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "partial" }),
        sseFrame("response.failed", {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: "Upstream stopped" } },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "err" }],
    stop_sequences: ["STOP_MARKER"],
  });
  const errorEvents = parseSseEvents(await errorRes.text());
  const errorParsed = collectStreamResult(errorEvents);
  assert.deepEqual(errorParsed.blocks, [{ type: "text", text: "partial" }]);
  assert.equal(errorEvents.at(-1).type, "error");
});

test("copilotResponsesMessages preserves reasoning order and terminal usage on stop_sequences across JSON and streaming", async () => {
  const terminalResponse = {
    id: "resp_mai_reasoning_stop",
    status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "final_verified_cipher" },
      { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "answer is 42</done>ignored tail" }] },
    ],
    usage: { input_tokens: 30, output_tokens: 8 },
  };

  // Baseline non-streaming JSON response for the exact same completed MAI payload.
  const jsonRes = await copilotResponsesMessages({
    async responses() {
      return Response.json(terminalResponse);
    },
  }, {
    model: "mai-code-2.1",
    stream: false,
    messages: [{ role: "user", content: "reason" }],
    stop_sequences: ["</done>"],
  });
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.stop_reason, "stop_sequence");
  assert.equal(jsonBody.stop_sequence, "</done>");
  assert.deepEqual(jsonBody.usage, { input_tokens: 30, output_tokens: 8 });
  assert.equal(jsonBody.content.length, 2);
  assert.equal(jsonBody.content[0].type, "redacted_thinking");
  assert.deepEqual(jsonBody.content[1], { type: "text", text: "answer is 42" });

  // Both pending-reasoning patterns: (a) reasoning added without intermediate ciphertext,
  // and (b) reasoning added+done with intermediate ciphertext that differs from final state.
  // Usage is supplied ONLY at the terminal response.completed event.
  const streamPatterns = [
    {
      name: "pending reasoning without intermediate ciphertext",
      chunks: [
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "reasoning", id: "rs_1", summary: [] },
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "answer is 42</done>ignored",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: " tail",
        }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ],
    },
    {
      name: "intermediate ciphertext replaced by verified final reasoning at completion",
      chunks: [
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "intermediate_cipher" },
        }),
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "intermediate_cipher" },
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "answer ",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "is 42</do",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "ne>ignored",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: " tail",
        }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ],
    },
  ];

  for (const { name, chunks } of streamPatterns) {
    const streamRes = await copilotResponsesMessages({ async responses() { return streamResponse(chunks); } }, {
      model: "mai-code-2.1",
      stream: true,
      messages: [{ role: "user", content: "reason" }],
      stop_sequences: ["</done>"],
    });
    const wire = await streamRes.text();
    const parsed = collectStreamResult(parseSseEvents(wire));
    assert.deepEqual(parsed.blocks, jsonBody.content, name);
    assert.equal(parsed.stopReason, jsonBody.stop_reason, name);
    assert.equal(parsed.stopSequence, jsonBody.stop_sequence, name);
    assert.deepEqual(parsed.usage, { input_tokens: 30, output_tokens: 8 }, name);

    const record = buildMessagesUsageRecord({ model: "mai-code-2.1", usage: { ...parsed.startUsage, ...parsed.usage } });
    assert.equal(record.usage.input_tokens, 30, name);
    assert.equal(record.usage.output_tokens, 8, name);

    const sdkClient = new Anthropic({
      ["api" + "Key"]: "synthetic-sdk-fixture",
      maxRetries: 0,
      fetch: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
    });
    const sdkMsg = await sdkClient.messages.stream({
      model: "mai-code-2.1",
      max_tokens: 64,
      messages: [{ role: "user", content: "reason" }],
    }).finalMessage();
    assert.deepEqual(sdkMsg.content, jsonBody.content, name);
    assert.equal(sdkMsg.stop_reason, "stop_sequence", name);
    assert.equal(sdkMsg.stop_sequence, "</done>", name);
    assert.deepEqual(sdkMsg.usage, { input_tokens: 30, output_tokens: 8 }, name);
  }

  // Earlier text + reasoning + deferred text stop preserves exact block order and terminal usage.
  const orderedRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m0", content_index: 0, delta: "intro" }),
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "reasoning", id: "rs_mid", summary: [], encrypted_content: "intermediate_mid" },
        }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "body</done>drop" }),
        sseFrame("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_ordered",
            status: "completed",
            output: [
              { type: "message", id: "m0", role: "assistant", content: [{ type: "output_text", text: "intro" }] },
              { type: "reasoning", id: "rs_mid", summary: [], encrypted_content: "final_mid" },
              { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "body</done>drop" }] },
            ],
            usage: { input_tokens: 30, output_tokens: 8 },
          },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "ordered" }],
    stop_sequences: ["</done>"],
  });
  const orderedParsed = collectStreamResult(parseSseEvents(await orderedRes.text()));
  assert.deepEqual(orderedParsed.blocks.map(block => block.type), ["text", "redacted_thinking", "text"]);
  assert.equal(orderedParsed.blocks[0].text, "intro");
  assert.equal(orderedParsed.blocks[2].text, "body");
  assert.equal(orderedParsed.stopReason, "stop_sequence");
  assert.equal(orderedParsed.stopSequence, "</done>");
  assert.deepEqual(orderedParsed.usage, { input_tokens: 30, output_tokens: 8 });

  // Earlier function_call followed by text matching stop_sequences preserves the tool_use block in order
  // and keeps stop_reason="tool_use" so the Claude client executes the pending tool call.
  const toolBeforeTextRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup" },
        }),
        sseFrame("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{\"q\":\"ok\"}",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "done</done>extra",
        }),
        sseFrame("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_tool_before_text",
            status: "completed",
            output: [
              { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{\"q\":\"ok\"}" },
              { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "done</done>extra" }] },
            ],
            usage: { input_tokens: 18, output_tokens: 6 },
          },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    tools: [{ name: "lookup", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "tool then text" }],
    stop_sequences: ["</done>"],
  });
  const toolBeforeTextParsed = collectStreamResult(parseSseEvents(await toolBeforeTextRes.text()));
  assert.deepEqual(toolBeforeTextParsed.blocks, [
    { type: "tool_use", id: "call_1", name: "lookup", input: { q: "ok" } },
    { type: "text", text: "done" },
  ]);
  assert.equal(toolBeforeTextParsed.stopReason, "tool_use");
  assert.equal(toolBeforeTextParsed.stopSequence, null);
  assert.deepEqual(toolBeforeTextParsed.usage, { input_tokens: 18, output_tokens: 6 });

  // Upstream failure after deferred stop match flushes ONLY pre-stop text (no post-stop leak, no message_stop).
  const failedDeferredRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "intermediate_cipher" },
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "kept</done>leaked1",
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "leaked2",
        }),
        sseFrame("response.failed", {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: "Upstream stopped" } },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "deferred fail" }],
    stop_sequences: ["</done>"],
  });
  const failedDeferredEvents = parseSseEvents(await failedDeferredRes.text());
  const failedDeferredParsed = collectStreamResult(failedDeferredEvents);
  assert.deepEqual(failedDeferredParsed.blocks, [{ type: "text", text: "kept" }]);
  assert.equal(failedDeferredEvents.some(event => event.type === "message_stop"), false);
  assert.equal(failedDeferredEvents.at(-1).type, "error");

  // Explicit upstream zero counts are preserved while missing upstream usage remains empty.
  const explicitZeroRes = await copilotResponsesMessages({
    async responses() {
      return Response.json({
        id: "resp_zero",
        status: "completed",
        output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "STOP" }] }],
        usage: { input_tokens: 1, output_tokens: 0 },
      });
    },
  }, {
    model: "mai-code-2.1",
    stream: false,
    messages: [{ role: "user", content: "zero" }],
    stop_sequences: ["STOP"],
  });
  assert.deepEqual((await explicitZeroRes.json()).usage, { input_tokens: 1, output_tokens: 0 });
});

test("copilotResponsesMessages streaming and non-streaming produce identical results across arbitrary chunk splits", async () => {
  const scenarios = [
    { text: "hello\n\nworld", stop_sequences: ["\n\n", "\n"] },
    { text: "xxabcyy", stop_sequences: ["bc", "abc"] },
    { text: "aaabbbccc", stop_sequences: ["ab", "abc", "bb"] },
    { text: "prefix</end>suffix", stop_sequences: ["</end>", "</e>"] },
    { text: "</end>immediate", stop_sequences: ["</end>"] },
    { text: "no match </en almost", stop_sequences: ["</end>"] },
    { text: "emoji 😀🛑STOP tail", stop_sequences: ["🛑STOP"] },
  ];

  for (const { text, stop_sequences } of scenarios) {
    const jsonRes = await copilotResponsesMessages({
      async responses() {
        return Response.json({
          id: "resp_eq",
          status: "completed",
          output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text }] }],
          usage: { input_tokens: 3, output_tokens: 3 },
        });
      },
    }, {
      model: "mai-code-2.1",
      messages: [{ role: "user", content: "eq" }],
      stop_sequences,
    });
    const expected = await jsonRes.json();

    // Split by code points (never splitting surrogate pairs across upstream JSON deltas) into chunks of size 1, 2, and 3.
    const codePoints = Array.from(text);
    for (const chunkSize of [1, 2, 3]) {
      const chunks = [];
      for (let i = 0; i < codePoints.length; i += chunkSize) {
        chunks.push(sseFrame("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: "m1",
          content_index: 0,
          delta: codePoints.slice(i, i + chunkSize).join(""),
        }));
      }
      chunks.push(sseFrame("response.completed", {
        type: "response.completed",
        response: {
          id: "resp_eq",
          status: "completed",
          output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text }] }],
          usage: { input_tokens: 3, output_tokens: 3 },
        },
      }));
      const streamRes = await copilotResponsesMessages({ async responses() { return streamResponse(chunks); } }, {
        model: "mai-code-2.1",
        stream: true,
        messages: [{ role: "user", content: "eq" }],
        stop_sequences,
      });
      const actual = collectStreamResult(parseSseEvents(await streamRes.text()));
      assert.deepEqual(actual.blocks, expected.content, `chunkSize=${chunkSize} text=${JSON.stringify(text)}`);
      assert.equal(actual.stopReason, expected.stop_reason, `chunkSize=${chunkSize} text=${JSON.stringify(text)}`);
      assert.equal(actual.stopSequence, expected.stop_sequence, `chunkSize=${chunkSize} text=${JSON.stringify(text)}`);
    }
  }
});

test("copilotResponsesMessages prioritizes tool_use over trailing stop_sequence in both streaming and non-streaming turns", async () => {
  const payload = {
    id: "resp_tool_stop",
    status: "completed",
    output: [
      { type: "function_call", id: "fc_1", call_id: "call_lookup", name: "lookup", arguments: '{"q":"status"}' },
      { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "checkingSTOPignored" }] },
    ],
    usage: { input_tokens: 15, output_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
  };
  const tools = [{ name: "lookup", input_schema: { type: "object" } }];

  const unaryRes = await copilotResponsesMessages({ async responses() { return Response.json(payload); } }, {
    model: "mai-code-2.1",
    messages: [{ role: "user", content: "check" }],
    tools,
    stop_sequences: ["STOP"],
  });
  assert.equal(unaryRes.status, 200);
  const unaryBody = await unaryRes.json();
  assert.equal(unaryBody.stop_reason, "tool_use");
  assert.equal(unaryBody.stop_sequence, null);
  assert.deepEqual(unaryBody.content, [
    { type: "tool_use", id: "call_lookup", name: "lookup", input: { q: "status" } },
    { type: "text", text: "checking" },
  ]);
  assert.deepEqual(unaryBody.usage, { input_tokens: 15, output_tokens: 6, cache_read_input_tokens: 0 });

  const streamRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", {
          type: "response.output_item.added", output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_lookup", name: "lookup" },
        }),
        sseFrame("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done", item_id: "fc_1", arguments: '{"q":"status"}',
        }),
        sseFrame("response.output_text.delta", {
          type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "checkingSTOPignored",
        }),
        sseFrame("response.completed", { type: "response.completed", response: payload }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "check" }],
    tools,
    stop_sequences: ["STOP"],
  });
  const streamed = collectStreamResult(parseSseEvents(await streamRes.text()));
  assert.equal(streamed.stopReason, "tool_use");
  assert.equal(streamed.stopSequence, null);
  assert.deepEqual(streamed.blocks, unaryBody.content);
  assert.deepEqual(streamed.usage, { input_tokens: 15, output_tokens: 6, cache_read_input_tokens: 0 });

  // The returned assistant turn can be cleanly continued after executing the tool call.
  const followUpRes = await copilotResponsesMessages({
    async responses() {
      return Response.json({
        id: "resp_followup",
        status: "completed",
        output: [{ type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "all good" }] }],
        usage: { input_tokens: 20, output_tokens: 2 },
      });
    },
  }, {
    model: "mai-code-2.1",
    messages: [
      { role: "user", content: "check" },
      { role: "assistant", content: unaryBody.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_lookup", content: "healthy" }] },
    ],
    tools,
  });
  assert.equal(followUpRes.status, 200);
});

test("copilotResponsesMessages ignores malformed trailing tool calls after a stop sequence across unary, deferred, and active streams", async () => {
  const completedWithBadTail = {
    id: "resp_bad_tail",
    status: "completed",
    output: [
      { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "okSTOPtail" }] },
      { type: "function_call", id: "fc_bad", call_id: "call_bad", name: "lookup", arguments: "{" },
    ],
    usage: { input_tokens: 8, output_tokens: 4 },
  };
  const tools = [{ name: "lookup", input_schema: { type: "object" } }];

  // 1. Unary
  const unaryRes = await copilotResponsesMessages({ async responses() { return Response.json(completedWithBadTail); } }, {
    model: "mai-code-2.1",
    messages: [{ role: "user", content: "go" }],
    tools,
    stop_sequences: ["STOP"],
  });
  assert.equal(unaryRes.status, 200);
  const unaryBody = await unaryRes.json();
  assert.equal(unaryBody.stop_reason, "stop_sequence");
  assert.equal(unaryBody.stop_sequence, "STOP");
  assert.deepEqual(unaryBody.content, [{ type: "text", text: "ok" }]);

  // 2. Deferred streaming (preceded by encrypted reasoning)
  const deferredPayload = {
    ...completedWithBadTail,
    output: [
      { type: "reasoning", id: "rs_1", encrypted_content: "cipher_1" },
      ...completedWithBadTail.output,
    ],
  };
  const deferredRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
        sseFrame("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "cipher_1" } }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "okSTOPtail" }),
        sseFrame("response.completed", { type: "response.completed", response: deferredPayload }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "go" }],
    tools,
    stop_sequences: ["STOP"],
  });
  const deferred = collectStreamResult(parseSseEvents(await deferredRes.text()));
  assert.equal(deferred.stopReason, "stop_sequence");
  assert.equal(deferred.stopSequence, "STOP");
  assert.equal(deferred.blocks.length, 2);
  assert.equal(deferred.blocks[0].type, "redacted_thinking");
  assert.deepEqual(deferred.blocks[1], { type: "text", text: "ok" });

  // 3. Active streaming
  const activeRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "okSTOPtail" }),
        sseFrame("response.completed", { type: "response.completed", response: completedWithBadTail }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "go" }],
    tools,
    stop_sequences: ["STOP"],
  });
  const active = collectStreamResult(parseSseEvents(await activeRes.text()));
  assert.equal(active.stopReason, "stop_sequence");
  assert.equal(active.stopSequence, "STOP");
  assert.deepEqual(active.blocks, [{ type: "text", text: "ok" }]);
});

test("copilotResponsesMessages recovers done-only text after reasoning on failure/EOF without duplicating delta or completed text", async () => {
  // output_text.done followed by output_item.done (no delta) then response.failed -> text recovered once
  const failedDoneOnly = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
        sseFrame("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "cipher_1" } }),
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m1", output_index: 1, content_index: 0, text: "done-only reply" }),
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "done-only reply" }] },
        }),
        sseFrame("response.failed", { type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  const failedEvents = parseSseEvents(await failedDoneOnly.text());
  const failedParsed = collectStreamResult(failedEvents);
  assert.deepEqual(failedParsed.blocks, [{ type: "text", text: "done-only reply" }]);
  assert.equal(failedEvents.at(-1)?.type, "error");

  // output_item.done-only followed by abrupt EOF -> text recovered once
  const eofDoneOnly = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_2", encrypted_content: "cipher_2" } }),
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: { type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "eof item text" }] },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  const eofEvents = parseSseEvents(await eofDoneOnly.text());
  assert.deepEqual(collectStreamResult(eofEvents).blocks, [{ type: "text", text: "eof item text" }]);
  assert.equal(eofEvents.at(-1)?.type, "error");

  // Normal delta + done + failed must not duplicate text
  const deltaThenDone = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_3", encrypted_content: "cipher_3" } }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m3", output_index: 1, content_index: 0, delta: "already streamed" }),
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m3", output_index: 1, content_index: 0, text: "already streamed" }),
        sseFrame("response.failed", { type: "response.failed", response: { error: { code: "server_error", message: "late fail" } } }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  assert.deepEqual(collectStreamResult(parseSseEvents(await deltaThenDone.text())).blocks, [{ type: "text", text: "already streamed" }]);
});

test("extractUpstreamError preserves outer diagnostics on nested bare string errors and admissionStreamError keeps quota precedence", async () => {
  const nested = extractUpstreamError({
    type: "response.failed",
    code: "vendor_busy",
    message: "slow down",
    response: { error: "rate_limit_exceeded" },
  });
  assert.equal(nested.code, "vendor_busy");
  assert.equal(nested.message, "slow down");
  assert.equal(nested.type, "rate_limit_exceeded");

  const sanitized = sanitizeUpstreamError(nested);
  assert.equal(sanitized.status, 429);
  assert.equal(sanitized.error.type, "rate_limit_error");
  assert.equal(sanitized.error.code, "vendor_busy");
  assert.equal(sanitized.error.message, "slow down");

  const nestedAdmission = admissionStreamError(nested);
  assert.equal(nestedAdmission.upstream_code, "rate_limit_exceeded");

  // Pure nested bare error without outer diagnostics still works identically.
  const bareOnly = extractUpstreamError({
    type: "response.failed",
    response: { error: "rate_limit_exceeded" },
  });
  assert.equal(bareOnly.code, "rate_limit_exceeded");
  assert.equal(bareOnly.message, "rate_limit_exceeded");
  assert.equal(bareOnly.type, undefined);

  // Quota evidence must never be downgraded by a lower-priority rate_limit code.
  const quotaErr = {
    details: { error_code: "quota_exhausted", scope: "account" },
    upstream_code: "rate_limit_exceeded",
    message: "Account quota exhausted",
  };
  const normalizedQuota = admissionStreamError(quotaErr);
  assert.equal(normalizedQuota.details.error_code, "quota_exhausted");
  const feedback = sourceLimitFeedback(429, new Headers(), { error: normalizedQuota }, 1_000_000);
  assert.deepEqual(feedback, { kind: "quota", scope: "source", delay: 300000 });

  // Custom non-exact quota code must also beat exact rate_limit_exceeded.
  const customQuota = admissionStreamError({
    details: { error_code: "org_quota_limit", scope: "account" },
    upstream_code: "rate_limit_exceeded",
  });
  assert.equal(customQuota.details.error_code, "quota_exceeded");
  assert.equal(sourceLimitFeedback(429, new Headers(), { error: customQuota }, 1_000_000).delay, 300000);

  // End-to-end: streaming response.failed with quota_exhausted + rate_limit_exceeded applies 300s source cooldown.
  let now = 1_000_000;
  const admission = createSourceAdmission({ initialLimit: 1, now: () => now });
  const admittedClient = admission.wrap({
    async responses() {
      return streamResponse([
        sseFrame("response.failed", {
          type: "response.failed",
          response: {
            error: {
              details: { error_code: "quota_exhausted", scope: "account" },
              upstream_code: "rate_limit_exceeded",
              message: "Account quota exhausted",
            },
          },
        }),
      ]);
    },
  }, () => ({ source: "github", account: "acct-quota-precedence" }));
  const failedQuotaRes = await copilotResponsesMessages(admittedClient, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  await failedQuotaRes.text();
  const snap = admission.snapshot().find(entry => entry.source === "github");
  assert.equal(snap.reason, "quota");
  assert.equal(snap.retry_after_ms, 300000);
});

test("done-only stop sequence freezes later text deltas and reconciles identically to JSON", async () => {
  const terminalResponse = {
    id: "resp_done_stop_freeze",
    status: "completed",
    output: [
      { type: "message", id: "m_a", role: "assistant", content: [{ type: "output_text", text: "Alpha prefixSTOPtail" }] },
      { type: "message", id: "m_b", role: "assistant", content: [{ type: "output_text", text: "Beta should never leak" }] },
    ],
    usage: { input_tokens: 12, output_tokens: 8 },
  };
  const reqBody = {
    model: "mai-code-2.1",
    stop_sequences: ["STOP"],
    messages: [{ role: "user", content: "hi" }],
  };

  // Non-streaming JSON baseline
  const jsonRes = await copilotResponsesMessages({
    async responses() { return Response.json(terminalResponse); },
  }, { ...reqBody, stream: false });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.deepEqual(jsonBody.content, [{ type: "text", text: "Alpha prefix" }]);
  assert.equal(jsonBody.stop_reason, "stop_sequence");
  assert.equal(jsonBody.stop_sequence, "STOP");

  // Streaming: output_text.done on A (with stop) while deferText=false, then delta on B, then completed
  const streamFromTextDone = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m_a", output_index: 0, content_index: 0, text: "Alpha prefixSTOPtail" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 1, content_index: 0, delta: "Beta should never leak" }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const textDoneEvents = parseSseEvents(await streamFromTextDone.text());
  const textDoneParsed = collectStreamResult(textDoneEvents);
  assert.equal(textDoneEvents.some(event => event.type === "error"), false);
  assert.deepEqual(textDoneParsed.blocks, jsonBody.content);
  assert.equal(textDoneParsed.stopReason, jsonBody.stop_reason);
  assert.equal(textDoneParsed.stopSequence, jsonBody.stop_sequence);

  // Streaming: output_item.done on A (with stop) while deferText=false, then delta on B + malformed trailing tool chunk, then completed
  const streamFromItemDone = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "message", id: "m_a", role: "assistant", content: [{ type: "output_text", text: "Alpha prefixSTOPtail" }] },
        }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 1, content_index: 0, delta: "Beta should never leak" }),
        sseFrame("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", delta: "{bad" }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const itemDoneEvents = parseSseEvents(await streamFromItemDone.text());
  const itemDoneParsed = collectStreamResult(itemDoneEvents);
  assert.equal(itemDoneEvents.some(event => event.type === "error"), false);
  assert.deepEqual(itemDoneParsed.blocks, jsonBody.content);
  assert.equal(itemDoneParsed.stopReason, jsonBody.stop_reason);
  assert.equal(itemDoneParsed.stopSequence, jsonBody.stop_sequence);

  // Streaming: already-streamed A prefix (with holdback) + A done revealing stop + B delta + completed
  const streamPartialThenDone = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_a", output_index: 0, content_index: 0, delta: "Alpha prefixST" }),
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m_a", output_index: 0, content_index: 0, text: "Alpha prefixSTOPtail" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 1, content_index: 0, delta: "Beta should never leak" }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const partialDoneEvents = parseSseEvents(await streamPartialThenDone.text());
  const partialDoneParsed = collectStreamResult(partialDoneEvents);
  assert.equal(partialDoneEvents.some(event => event.type === "error"), false);
  assert.deepEqual(partialDoneParsed.blocks, jsonBody.content);
  assert.equal(partialDoneParsed.stopReason, jsonBody.stop_reason);
  assert.equal(partialDoneParsed.stopSequence, jsonBody.stop_sequence);

  // Streaming: done-only A (without stop) followed by delta B preserves [A, B] order instead of emitting B before A
  const orderedTerminal = {
    id: "resp_done_then_delta_order",
    status: "completed",
    output: [
      { type: "message", id: "m_a", role: "assistant", content: [{ type: "output_text", text: "First A" }] },
      { type: "message", id: "m_b", role: "assistant", content: [{ type: "output_text", text: "Second B" }] },
    ],
    usage: { input_tokens: 10, output_tokens: 6 },
  };
  const orderedStream = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m_a", output_index: 0, content_index: 0, text: "First A" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 1, content_index: 0, delta: "Second B" }),
        sseFrame("response.completed", { type: "response.completed", response: orderedTerminal }),
      ]);
    },
  }, { model: "mai-code-2.1", stream: true, messages: [{ role: "user", content: "hi" }] });
  const orderedParsed = collectStreamResult(parseSseEvents(await orderedStream.text()));
  assert.deepEqual(orderedParsed.blocks, [
    { type: "text", text: "First A" },
    { type: "text", text: "Second B" },
  ]);
  assert.equal(orderedParsed.stopReason, "end_turn");
});

test("done stop boundary reconciles against nonempty deferred text behind reasoning on error, EOF, and trailing malformed tool chunks", async () => {
  const terminalResponse = {
    id: "resp_deferred_done_stop",
    status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", encrypted_content: "cipher_deferred" },
      { type: "message", id: "m_a", role: "assistant", content: [{ type: "output_text", text: "Alpha prefixHALT tail" }] },
      { type: "message", id: "m_b", role: "assistant", content: [{ type: "output_text", text: "Beta after boundary" }] },
    ],
    usage: { input_tokens: 15, output_tokens: 9 },
  };
  const reqBody = {
    model: "mai-code-2.1",
    stop_sequences: ["HALT"],
    messages: [{ role: "user", content: "hi" }],
  };

  // 1. Pending reasoning defers A delta ("Alpha prefixHA"), A done supplies "Alpha prefixHALT tail",
  //    B delta arrives, then upstream fails -> emits ONLY "Alpha prefix" and preserves the upstream error.
  const failedRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_a", output_index: 1, content_index: 0, delta: "Alpha prefixHA" }),
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m_a", output_index: 1, content_index: 0, text: "Alpha prefixHALT tail" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 2, content_index: 0, delta: "Beta after boundary" }),
        sseFrame("response.failed", { type: "response.failed", response: { error: { code: "server_error", message: "upstream boom" } } }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const failedEvents = parseSseEvents(await failedRes.text());
  const failedParsed = collectStreamResult(failedEvents);
  assert.deepEqual(failedParsed.blocks, [{ type: "text", text: "Alpha prefix" }]);
  assert.equal(failedEvents.at(-1)?.type, "error");
  assert.match(failedEvents.at(-1)?.error?.message || "", /upstream boom/);

  // 2. Same sequence with a malformed trailing tool-argument event before valid response.completed
  //    -> ignores trailing event and reconciles to "Alpha prefix" with stop_reason=stop_sequence.
  const completedRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_a", output_index: 1, content_index: 0, delta: "Alpha prefixHA" }),
        sseFrame("response.output_text.done", { type: "response.output_text.done", item_id: "m_a", output_index: 1, content_index: 0, text: "Alpha prefixHALT tail" }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 2, content_index: 0, delta: "Beta after boundary" }),
        sseFrame("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", delta: "{bad" }),
        sseFrame("response.completed", { type: "response.completed", response: terminalResponse }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const completedEvents = parseSseEvents(await completedRes.text());
  const completedParsed = collectStreamResult(completedEvents);
  assert.equal(completedEvents.some(event => event.type === "error"), false);
  assert.deepEqual(completedParsed.blocks.filter(block => block.type === "text"), [{ type: "text", text: "Alpha prefix" }]);
  assert.equal(completedParsed.stopReason, "stop_sequence");
  assert.equal(completedParsed.stopSequence, "HALT");

  // 3. Same boundary delivered via response.output_item.done (assistant message) followed by B delta and abrupt EOF.
  const itemDoneEofRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_a", output_index: 1, content_index: 0, delta: "Alpha prefixHA" }),
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: { type: "message", id: "m_a", role: "assistant", content: [{ type: "output_text", text: "Alpha prefixHALT tail" }] },
        }),
        sseFrame("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_b", output_index: 2, content_index: 0, delta: "Beta after boundary" }),
      ]);
    },
  }, { ...reqBody, stream: true });
  const itemDoneEofEvents = parseSseEvents(await itemDoneEofRes.text());
  assert.deepEqual(collectStreamResult(itemDoneEofEvents).blocks, [{ type: "text", text: "Alpha prefix" }]);
  assert.equal(itemDoneEofEvents.at(-1)?.type, "error");
});

test("extractUpstreamError merges outer diagnostics on nested object errors and enforces quota precedence over outer vendor or rate-limit codes", () => {
  // 1. Nested response.error with outer quota code, message, and details outranking inner rate_limit_exceeded.
  const nestedResponsePayload = {
    type: "response.failed",
    code: "quota_exhausted",
    message: "Monthly quota exhausted",
    details: { error_code: "quota_exhausted", scope: "org" },
    response: {
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Too many requests",
        details: { error_code: "rate_limit_exceeded", retry_after: 5 },
      },
    },
  };
  const extractedNested = extractUpstreamError(nestedResponsePayload);
  assert.equal(extractedNested.code, "quota_exhausted");
  assert.equal(extractedNested.upstream_code, "rate_limit_exceeded");
  assert.equal(extractedNested.details.error_code, "quota_exhausted");
  assert.equal(extractedNested.details.scope, "org");
  assert.equal(extractedNested.details.retry_after, 5);
  assert.equal(extractedNested.message, "Monthly quota exhausted (Too many requests)");
  // Input objects are never mutated.
  assert.equal(nestedResponsePayload.response.error.code, "rate_limit_exceeded");
  assert.equal(nestedResponsePayload.response.error.details.error_code, "rate_limit_exceeded");

  const sanitizedNested = sanitizeUpstreamError(extractedNested, { status: 429 });
  assert.equal(sanitizedNested.status, 429);
  assert.equal(sanitizedNested.error.type, "rate_limit_error");
  assert.equal(sanitizedNested.error.code, "quota_exhausted");
  assert.match(sanitizedNested.error.message, /Monthly quota exhausted/);
  assert.equal(sourceLimitFeedback(429, new Headers(), { error: admissionStreamError(extractedNested) }, 1_000_000).delay, 300000);

  // 2. Nested payload.error fills missing code/message/param/limit/details from outer envelope.
  const nestedTopPayload = {
    type: "error",
    code: "context_length_exceeded",
    error_type: "invalid_request_error",
    message: "Prompt exceeds context window",
    param: "messages",
    limit: 200000,
    details: { request_scope: "turn" },
    error: { type: "error" },
  };
  const extractedTop = extractUpstreamError(nestedTopPayload);
  assert.equal(extractedTop.code, "context_length_exceeded");
  assert.equal(extractedTop.type, "invalid_request_error");
  assert.equal(extractedTop.message, "Prompt exceeds context window");
  assert.equal(extractedTop.param, "messages");
  assert.equal(extractedTop.limit, 200000);
  assert.deepEqual(extractedTop.details, { request_scope: "turn" });

  // 3. Explicit outer vendor code vs nested quota conflict: quota wins in public error and source admission.
  const vendorVsQuota = extractUpstreamError({
    type: "response.failed",
    code: "vendor_busy",
    message: "Upstream busy",
    response: {
      error: {
        code: "insufficient_quota",
        message: "Out of credits",
      },
    },
  });
  assert.equal(vendorVsQuota.code, "insufficient_quota");
  assert.equal(vendorVsQuota.upstream_code, "vendor_busy");
  const sanitizedVendorVsQuota = sanitizeUpstreamError(vendorVsQuota, { status: 429 });
  assert.equal(sanitizedVendorVsQuota.error.type, "rate_limit_error");
  assert.equal(sanitizedVendorVsQuota.error.code, "insufficient_quota");

  const directQuotaConflict = sanitizeUpstreamError({
    code: "vendor_busy",
    details: { error_code: "quota_exhausted", scope: "account" },
    message: "Quota exhausted",
  }, { status: 429 });
  assert.equal(directQuotaConflict.error.type, "rate_limit_error");
  assert.equal(directQuotaConflict.error.code, "quota_exhausted");

  // 4. Bare string quota error with outer explicit vendor code promotes quota too.
  const bareQuota = extractUpstreamError({
    type: "response.failed",
    code: "vendor_busy",
    message: "Credits depleted",
    response: { error: "insufficient_quota" },
  });
  assert.equal(bareQuota.code, "insufficient_quota");
  assert.equal(bareQuota.upstream_code, "vendor_busy");
  assert.equal(sanitizeUpstreamError(bareQuota, { status: 429 }).error.code, "insufficient_quota");

  // 5. Lower-priority nested model rate-limit scope/reset text never hijacks account-quota cooldown via admissionStreamError.
  const outerQuotaInner1s = extractUpstreamError({
    code: "insufficient_quota",
    message: "Account quota exhausted",
    error: {
      code: "rate_limit_exceeded",
      details: { scope: "model" },
      message: "Model rate limit resets in 1s",
    },
  });
  assert.equal(outerQuotaInner1s.code, "insufficient_quota");
  assert.equal(outerQuotaInner1s.details, undefined);
  assert.deepEqual(
    sourceLimitFeedback(429, new Headers(), { error: admissionStreamError(outerQuotaInner1s) }, 1_000_000),
    { kind: "quota", scope: "source", delay: 300000 },
  );
});

test("GitHub Copilot Chat and Responses bridges time out stalled error bodies, release admission early on 429 and 503, and settle source slots", async () => {
  for (const [mode, status, retryAfter, expectedType] of [
    ["chat", 503, "7", "overloaded_error"],
    ["responses", 503, "8", "overloaded_error"],
    ["chat", 429, "14", "rate_limit_error"],
    ["responses", 429, "16", "rate_limit_error"],
  ]) {
    let cancelled = false;
    const events = [];
    const admission = createSourceAdmission({ initialLimit: 1 });
    const makeStalled = () => new Response(new ReadableStream({
      pull() {
        events.push("body_pull");
        return new Promise(() => {});
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status, headers: { "Retry-After": retryAfter } });
    const rawClient = {
      async chatCompletions() { return makeStalled(); },
      async responses() { return makeStalled(); },
    };
    const client = admission.wrap(rawClient, () => ({ source: "github", account: `acct-${mode}-${status}` }));
    const res = mode === "chat"
      ? await copilotMessages(client, {
        model: "claude-opus-5.5",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }, {
        sourceBodyManaged: true,
        errorBodyTimeoutMs: 25,
        onUpstreamErrorHeaders(code) { events.push(`error_headers:${code}`); },
      }, "chat")
      : await copilotResponsesMessages(client, {
        model: "mai-code-2.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }, {
        sourceBodyManaged: true,
        errorBodyTimeoutMs: 25,
        onUpstreamErrorHeaders(code) { events.push(`error_headers:${code}`); },
      });

    assert.equal(res.status, status);
    assert.equal(res.headers.get("retry-after"), retryAfter);
    assert.equal(isUpstreamErrorBodyTimedOut(res), true);
    assert.equal(cancelled, true);
    assert.deepEqual(events, [`error_headers:${status}`, "body_pull"]);
    const body = await res.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.type, expectedType);
    assert.equal(body.error.code, "ccdx_upstream_error_body_timeout");
    const snap = admission.snapshot().find(entry => entry.source === "github");
    assert.equal(snap.active, 0);
    admission.close();
  }

  // Immediate empty upstream errors stay distinguishable from body timeouts across both bridges.
  for (const [mode, status, rawBody, retryAfter, expectedType] of [
    ["chat", 503, "", "9", "overloaded_error"],
    ["responses", 503, "", "10", "overloaded_error"],
    ["chat", 429, "   \n ", "12", "rate_limit_error"],
    ["responses", 429, "", "15", "rate_limit_error"],
  ]) {
    const admission = createSourceAdmission({ initialLimit: 1 });
    const makeEmpty = () => new Response(rawBody, { status, headers: { "Retry-After": retryAfter } });
    const client = admission.wrap({
      async chatCompletions() { return makeEmpty(); },
      async responses() { return makeEmpty(); },
    }, () => ({ source: "github", account: `acct-empty-${mode}-${status}` }));
    const res = mode === "chat"
      ? await copilotMessages(client, {
        model: "claude-opus-5.5",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }, { sourceBodyManaged: true }, "chat")
      : await copilotResponsesMessages(client, {
        model: "mai-code-2.1",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }, { sourceBodyManaged: true });

    assert.equal(res.status, status);
    assert.equal(res.headers.get("retry-after"), retryAfter);
    assert.equal(isUpstreamErrorBodyTimedOut(res), false);
    const body = await res.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.type, expectedType);
    assert.equal(body.error.code, "ccdx_upstream_empty_error_body");
    assert.equal(admission.snapshot().find(entry => entry.source === "github").active, 0);
    admission.close();
  }

  // Wrapped bridges preserve outer quota precedence and 300s default cooldown even when nested rate-limit text says "resets in 1s".
  const largePadding = "x".repeat(5000);
  for (const [label, mode, payload, delivery] of [
    ["chat-429-early", "chat", {
      code: "insufficient_quota",
      message: "Account quota exhausted",
      error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" },
    }, "http429"],
    ["responses-429-early", "responses", {
      type: "response.failed",
      code: "insufficient_quota",
      message: "Account quota exhausted",
      response: { error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" } },
    }, "http429"],
    ["chat-429-large-body", "chat", {
      code: "insufficient_quota",
      message: "Account quota exhausted",
      padding: largePadding,
      error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" },
    }, "http429"],
    ["responses-429-large-body", "responses", {
      type: "response.failed",
      code: "insufficient_quota",
      message: "Account quota exhausted",
      padding: largePadding,
      response: { error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" } },
    }, "http429"],
    ["chat-sse-failure", "chat", {
      code: "insufficient_quota",
      message: "Account quota exhausted",
      error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" },
    }, "sse"],
    ["responses-sse-failure", "responses", {
      type: "response.failed",
      code: "insufficient_quota",
      message: "Account quota exhausted",
      response: { error: { code: "rate_limit_exceeded", details: { scope: "model" }, message: "Model rate limit resets in 1s" } },
    }, "sse"],
  ]) {
    let clock = 2_000_000;
    let calls = 0;
    const admission = createSourceAdmission({ initialLimit: 1, now: () => clock });
    const makeUpstream = () => {
      calls++;
      if (delivery === "sse") {
        return mode === "chat"
          ? streamResponse([encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)])
          : streamResponse([sseFrame("response.failed", payload)]);
      }
      return Response.json(payload, { status: 429 });
    };
    const rawClient = {
      async chatCompletions() { return makeUpstream(); },
      async responses() { return makeUpstream(); },
    };
    const client = admission.wrap(rawClient, () => ({ source: "github", account: `acct-quota-${label}` }));
    const res = mode === "chat"
      ? await copilotMessages(client, {
        model: "claude-opus-5.5",
        stream: delivery === "sse",
        messages: [{ role: "user", content: "hi" }],
      }, { sourceBodyManaged: true }, "chat")
      : await copilotResponsesMessages(client, {
        model: "mai-code-2.1",
        stream: delivery === "sse",
        messages: [{ role: "user", content: "hi" }],
      }, { sourceBodyManaged: true });

    if (delivery === "sse") {
      assert.equal(res.status, 200, label);
      const events = parseSseEvents(await res.text());
      const errorEvent = events.find(event => event.type === "error");
      assert.equal(errorEvent?.error?.type, "rate_limit_error", label);
      assert.equal(errorEvent?.error?.code, "insufficient_quota", label);
    } else {
      assert.equal(res.status, 429, label);
      const body = await res.json();
      assert.equal(body.error.type, "rate_limit_error", label);
      assert.equal(body.error.code, "insufficient_quota", label);
    }
    const snap = admission.snapshot().find(entry => entry.source === "github");
    assert.equal(snap.active, 0, label);
    assert.equal(snap.reason, "quota", label);
    assert.equal(snap.retry_after_ms, 300000, label);
    assert.ok(snap.model_limits.every(item => item.reason === "unknown"), label);

    // Cooldown is source-scoped: another model on the same source stays blocked locally without calling upstream.
    await assert.rejects(
      mode === "chat"
        ? copilotMessages(client, {
          model: "claude-sonnet-4.5",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        }, { sourceBodyManaged: true }, "chat")
        : copilotResponsesMessages(client, {
          model: "gpt-5.4",
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        }, { sourceBodyManaged: true }),
      error => error.statusCode === 429 && error.code === "ccdx_source_limited" && error.retryAfterMs === 300000,
      label,
    );
    assert.equal(calls, 1, label);
    admission.close();
  }

  // Direct helper test: translateUpstreamErrorResponse respects custom errorBodyTimeoutMs.
  const stalled = new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), {
    status: 502,
    headers: { "x-request-id": "req_stalled_502" },
  });
  const translated = await translateUpstreamErrorResponse(stalled, { errorBodyTimeoutMs: 20 });
  assert.equal(translated.status, 502);
  assert.equal(translated.headers.get("x-request-id"), "req_stalled_502");
  assert.equal(isUpstreamErrorBodyTimedOut(translated), true);
  const translatedBody = await translated.json();
  assert.equal(translatedBody.error.type, "api_error");
  assert.equal(translatedBody.error.code, "ccdx_upstream_error_body_timeout");
});
