import assert from "node:assert/strict";
import test from "node:test";
import { copilotResponsesMessages } from "../src/copilot-messages-responses.mjs";
import { createSourceAdmission } from "../src/source-admission.mjs";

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
  let usage = null;
  for (const event of events) {
    if (event.type === "content_block_start") {
      current = event.content_block.type === "text"
        ? { type: "text", text: event.content_block.text || "" }
        : { ...event.content_block };
      blocks.push(current);
    } else if (event.type === "content_block_delta" && current && event.delta?.type === "text_delta") {
      current.text += event.delta.text;
    } else if (event.type === "content_block_stop") {
      current = null;
    } else if (event.type === "message_delta") {
      stopReason = event.delta?.stop_reason ?? null;
      stopSequence = event.delta?.stop_sequence;
      usage = event.usage ?? null;
    }
  }
  return { blocks, stopReason, stopSequence, usage };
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

test("copilotResponsesMessages streaming handles stop_sequences in deferred reasoning mode (early stop and completed)", async () => {
  // 1. Early stop during deferred reasoning deltas cancels upstream and omits unverified intermediate redacted_thinking.
  let cancelled = false;
  const earlyRes = await copilotResponsesMessages({
    async responses() {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(sseFrame("response.output_item.added", {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "reasoning", id: "rs_1", encrypted_content: "intermediate_cipher" },
          }));
          controller.enqueue(sseFrame("response.output_text.delta", {
            type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "answer ",
          }));
          controller.enqueue(sseFrame("response.output_text.delta", {
            type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "is 42</do",
          }));
          controller.enqueue(sseFrame("response.output_text.delta", {
            type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "ne>ignored",
          }));
        },
        cancel() {
          cancelled = true;
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "reason" }],
    stop_sequences: ["</done>"],
  });
  const earlyParsed = collectStreamResult(parseSseEvents(await earlyRes.text()));
  assert.equal(cancelled, true);
  assert.deepEqual(earlyParsed.blocks, [{ type: "text", text: "answer is 42" }]);
  assert.equal(earlyParsed.stopReason, "stop_sequence");
  assert.equal(earlyParsed.stopSequence, "</done>");

  // 2. Completed event arriving without delta match preserves final verified redacted_thinking, usage, and truncates text.
  const completedRes = await copilotResponsesMessages({
    async responses() {
      return streamResponse([
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "reasoning", id: "rs_1", encrypted_content: "intermediate_cipher" },
        }),
        sseFrame("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_reason_done",
            status: "completed",
            output: [
              { type: "reasoning", id: "rs_1", encrypted_content: "final_cipher" },
              { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "kept</done>dropped" }] },
            ],
            usage: { input_tokens: 15, output_tokens: 9 },
          },
        }),
      ]);
    },
  }, {
    model: "mai-code-2.1",
    stream: true,
    messages: [{ role: "user", content: "reason completed" }],
    stop_sequences: ["</done>"],
  });
  const completedParsed = collectStreamResult(parseSseEvents(await completedRes.text()));
  assert.equal(completedParsed.blocks.length, 2);
  assert.equal(completedParsed.blocks[0].type, "redacted_thinking");
  assert.deepEqual(completedParsed.blocks[1], { type: "text", text: "kept" });
  assert.equal(completedParsed.stopReason, "stop_sequence");
  assert.equal(completedParsed.stopSequence, "</done>");
  assert.deepEqual(completedParsed.usage, { input_tokens: 15, output_tokens: 9 });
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
