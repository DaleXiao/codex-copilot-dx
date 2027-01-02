import { test } from "node:test";
import assert from "node:assert/strict";
import { createResponseSseTransformer } from "../src/responses-sse.mjs";
import { ToolArgumentDeltaGuard } from "../src/stream-contract.mjs";
import { isFastMessagesDeltaBytes, matchFastResponsesTextDeltaBytes } from "../src/sse-json-fast.mjs";

function createState(overrides = {}) {
  return {
    completed: null,
    incomplete: null,
    failure: null,
    sawTerminal: false,
    sawOutput: false,
    response: {},
    model: "gpt-5.6-sol",
    lastSequence: -1,
    forwardedSequence: -1,
    toolArgumentGuard: new ToolArgumentDeltaGuard(),
    messageIds: new Map(),
    ...overrides,
  };
}

function sseFrame(event, { eventName = event.type, ending = "\n", prefixLines = [] } = {}) {
  const lines = [
    ...prefixLines,
    ...(eventName ? [`event: ${eventName}`] : []),
    `data: ${JSON.stringify(event)}`,
  ];
  return Buffer.from(lines.join(ending) + ending + ending);
}

function withJsonParseCounter(fn) {
  const original = JSON.parse;
  let calls = 0;
  JSON.parse = function countedParse(...args) {
    calls += 1;
    return original.apply(this, args);
  };
  try {
    const value = fn(() => calls);
    return { value, calls };
  } finally {
    JSON.parse = original;
  }
}

test("steady-state output_text.delta and reasoning_summary_text.delta bypass JSON.parse with exact sequence, bytes, and completed state", () => {
  const state = createState();
  const transformer = createResponseSseTransformer(state);

  const added = {
    type: "response.output_item.added",
    sequence_number: 1,
    output_index: 0,
    item: { type: "message", id: "msg_stable", role: "assistant", status: "in_progress", content: [] },
  };
  const firstDelta = {
    type: "response.output_text.delta",
    sequence_number: 2,
    output_index: 0,
    content_index: 0,
    item_id: "msg_stable",
    delta: "first",
    logprobs: [],
  };
  const steadyFrames = [
    sseFrame({
      type: "response.output_text.delta",
      sequence_number: 3,
      output_index: 0,
      content_index: 0,
      item_id: "msg_stable",
      delta: 'escaped \\n "quote" \\u2014',
      logprobs: [],
    }),
    // item_id before output_index, CRLF, extra SSE metadata, mismatched event: line, regressing sequence_number
    sseFrame({
      type: "response.output_text.delta",
      item_id: "msg_stable",
      output_index: 0,
      sequence_number: 1,
      delta: "reordered-keys",
    }, { eventName: "response.ignored", ending: "\r\n", prefixLines: [": keep", "id: pkt-4"] }),
    // Unbound output_index (not in state.messageIds) still fast-paths safely
    sseFrame({
      type: "response.output_text.delta",
      sequence_number: 10,
      output_index: 2,
      delta: "unbound-index",
    }, { eventName: null }),
    // Reasoning summary delta fast-paths even with different item_id and without output_index
    sseFrame({
      type: "response.reasoning_summary_text.delta",
      sequence_number: 15,
      output_index: 0,
      summary_index: 0,
      item_id: "rs_other_id",
      delta: "thinking step 1",
    }),
    sseFrame({
      type: "response.reasoning_summary_text.delta",
      sequence_number: 12,
      delta: "thinking step 2",
    }),
  ];
  const completed = {
    type: "response.completed",
    sequence_number: 16,
    response: {
      id: "resp_fast",
      status: "completed",
      output: [{ type: "message", id: "msg_stable", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
    },
  };

  const wire = Buffer.concat([
    sseFrame(added),
    sseFrame(firstDelta),
    ...steadyFrames,
    sseFrame(completed),
  ]);

  const { value: output, calls } = withJsonParseCounter(() => {
    const out = transformer.push(wire);
    const tail = transformer.finish();
    return tail ? Buffer.concat([out, tail]) : out;
  });

  // Only output_item.added, first delta (commits sawTiming + sawOutput), and response.completed parse JSON.
  assert.equal(calls, 3);
  assert.deepEqual(output, wire);
  assert.equal(state.lastSequence, 16);
  assert.equal(state.forwardedSequence, 16);
  assert.equal(state.sawTerminal, true);
  assert.equal(state.completed?.response?.id, "resp_fast");

  // Same stream fed in arbitrary 13-byte chunks (every frame crosses chunk boundaries via eventBuffer)
  const splitState = createState();
  const splitTransformer = createResponseSseTransformer(splitState);
  const { value: splitOut, calls: splitCalls } = withJsonParseCounter(() => {
    const parts = [];
    for (let offset = 0; offset < wire.length; offset += 13) {
      const piece = splitTransformer.push(wire.subarray(offset, Math.min(wire.length, offset + 13)));
      if (piece) parts.push(piece);
    }
    const tail = splitTransformer.finish();
    if (tail) parts.push(tail);
    return Buffer.concat(parts);
  });
  assert.equal(splitCalls, 3);
  assert.deepEqual(splitOut, wire);
  assert.equal(splitState.lastSequence, 16);
  assert.equal(splitState.completed?.response?.id, "resp_fast");
});

test("drifting item_id and escaped item_id trigger fallback and rewrite item_id accurately", () => {
  const state = createState();
  const transformer = createResponseSseTransformer(state);

  const wire = Buffer.concat([
    sseFrame({
      type: "response.output_item.added",
      sequence_number: 0,
      output_index: 0,
      item: { type: "message", id: "msg_initial", role: "assistant", status: "in_progress", content: [] },
    }),
    sseFrame({
      type: "response.output_text.delta",
      sequence_number: 1,
      output_index: 0,
      item_id: "msg_initial",
      delta: "seed",
    }),
    // Drifting item_id after steady state
    sseFrame({
      type: "response.output_text.delta",
      sequence_number: 2,
      output_index: 0,
      item_id: "msg_drifted",
      delta: "drifted",
    }),
    // Escaped item_id that decodes to a drifting id
    Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":3,"output_index":0,"item_id":"msg\\u005fdrifted2","delta":"esc-drift"}\n\n'),
    // Escaped item_id that decodes to the matching id still falls back cleanly
    Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":4,"output_index":0,"item_id":"msg\\u005finitial","delta":"esc-same"}\n\n'),
    // Stable delta right after still fast-paths!
    sseFrame({
      type: "response.output_text.delta",
      sequence_number: 5,
      output_index: 0,
      item_id: "msg_initial",
      delta: "stable-again",
    }),
    sseFrame({
      type: "response.completed",
      sequence_number: 6,
      response: { id: "resp_drift", status: "completed", output: [] },
    }),
  ]);

  const { value: out, calls } = withJsonParseCounter(() => transformer.push(wire));

  // 7 events total; only event #5 (stable-again) takes fast path => 6 JSON.parse calls.
  assert.equal(calls, 6);
  const events = out.toString("utf8").split("\n\n").filter(Boolean)
    .map(frame => JSON.parse(frame.split("\n").find(line => line.startsWith("data:")).slice(5).trimStart()));
  assert.equal(events[2].item_id, "msg_initial");
  assert.equal(events[3].item_id, "msg_initial");
  assert.equal(events[4].item_id, "msg_initial");
  assert.equal(events[5].item_id, "msg_initial");
  assert.equal(state.lastSequence, 6);
});

test("repeated drifting deltas re-enable fast path after a new output_item.added", () => {
  const state = createState();
  const transformer = createResponseSseTransformer(state);

  const wire = Buffer.concat([
    sseFrame({
      type: "response.output_item.added",
      sequence_number: 0,
      output_index: 0,
      item: { type: "message", id: "msg_a", role: "assistant", status: "in_progress", content: [] },
    }),
    ...Array.from({ length: 6 }, (_, i) => sseFrame({
      type: "response.output_text.delta",
      sequence_number: i + 1,
      output_index: 0,
      item_id: "msg_a_drifted",
      delta: `drift-${i}`,
    })),
    sseFrame({
      type: "response.output_item.added",
      sequence_number: 7,
      output_index: 1,
      item: { type: "message", id: "msg_b", role: "assistant", status: "in_progress", content: [] },
    }),
    ...Array.from({ length: 5 }, (_, i) => sseFrame({
      type: "response.output_text.delta",
      sequence_number: 8 + i,
      output_index: 1,
      item_id: "msg_b",
      delta: `stable-${i}`,
    })),
    sseFrame({
      type: "response.completed",
      sequence_number: 13,
      response: { id: "resp_reset", status: "completed", output: [] },
    }),
  ]);

  const { value: out, calls } = withJsonParseCounter(() => transformer.push(wire));

  // 1 (added 0) + 6 (drifted deltas) + 1 (added 1) + 0 (5 steady deltas fast-pathed!) + 1 (completed) = 9
  assert.equal(calls, 9);
  const events = out.toString("utf8").split("\n\n").filter(Boolean)
    .map(frame => JSON.parse(frame.split("\n").find(line => line.startsWith("data:")).slice(5).trimStart()));
  for (let i = 1; i <= 6; i++) assert.equal(events[i].item_id, "msg_a");
  for (let i = 8; i <= 12; i++) assert.equal(events[i].item_id, "msg_b");
  assert.equal(state.lastSequence, 13);
});

test("malformed JSON matching delta prefix falls back to JSON.parse, throws upstream_stream_json_invalid, and leaves lastSequence untouched", () => {
  const malformedPayloads = [
    '{"type":"response.output_text.delta","sequence_number":99,"output_index":0,"item_id":"msg_1","delta":"bad",}',
    '{"type":"response.output_text.delta","sequence_number":99,"output_index":0,"item_id":"msg_1","delta":"unterminated',
    '{"type":"response.output_text.delta","sequence_number":99,"output_index":0,"item_id":"msg_1","delta":"x"} trailing',
    '{"type":"response.output_text.delta","sequence_number":99,"output_index":0,"item_id":"msg_1","delta":"\\x41"}',
    '{"type":"response.reasoning_summary_text.delta","sequence_number":99,"delta":"bad\x01ctrl"}',
    '{"type":"response.output_text.delta","sequence_number":01,"output_index":0,"delta":"leading-zero"}',
  ];

  for (const payload of malformedPayloads) {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 5 });
    state.messageIds.set(0, "msg_1");
    const transformer = createResponseSseTransformer(state);
    const frame = Buffer.from(`event: response.output_text.delta\ndata: ${payload}\n\n`);

    assert.throws(
      () => transformer.push(frame),
      (error) => error?.jsonBody?.error?.code === "upstream_stream_json_invalid",
      payload,
    );
    assert.equal(state.lastSequence, 5, `lastSequence mutated on malformed payload: ${payload}`);
  }
});

test("duplicate keys, escaped keys, non-ASCII UTF-8, and side-effecting keys fall back cleanly with exact behavior", () => {
  // 1. Duplicate "type" key overriding event type to response.failed
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 2 });
    const transformer = createResponseSseTransformer(state);
    const raw = Buffer.from('data: {"type":"response.output_text.delta","output_index":0,"delta":"x","type":"response.failed","response":{"id":"resp_dup","status":"failed","error":{"message":"boom"}}}\n\n');
    const { calls } = withJsonParseCounter(() => transformer.push(raw));
    assert.ok(calls >= 1);
    assert.equal(state.sawTerminal, true);
    assert.equal(state.failure?.eventType, "response.failed");
  }

  // 2. Escaped key "\u0074ype" overriding event type to error
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 2 });
    const transformer = createResponseSseTransformer(state);
    const raw = Buffer.from('data: {"type":"response.output_text.delta","output_index":0,"delta":"x","\\u0074ype":"error","code":"e","message":"escaped"}\n\n');
    const { calls } = withJsonParseCounter(() => transformer.push(raw));
    assert.ok(calls >= 1);
    assert.equal(state.sawTerminal, true);
    assert.equal(state.failure?.eventType, "response.failed");
  }

  // 3. Duplicate output_index / item_id / sequence_number fall back
  for (const payload of [
    '{"type":"response.output_text.delta","output_index":0,"output_index":1,"item_id":"m1","delta":"x"}',
    '{"type":"response.output_text.delta","output_index":0,"item_id":"m1","item_id":"m2","delta":"x"}',
    '{"type":"response.output_text.delta","output_index":0,"sequence_number":3,"sequence_number":9,"delta":"x"}',
  ]) {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 1 });
    state.messageIds.set(0, "m1");
    const transformer = createResponseSseTransformer(state);
    const { calls } = withJsonParseCounter(() => transformer.push(Buffer.from(`data: ${payload}\n\n`)));
    assert.equal(calls, 1, payload);
  }

  // 4. Non-ASCII UTF-8 delta falls back cleanly and preserves exact wire bytes
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 1 });
    state.messageIds.set(0, "m1");
    const transformer = createResponseSseTransformer(state);
    const frame = sseFrame({
      type: "response.output_text.delta",
      sequence_number: 2,
      output_index: 0,
      item_id: "m1",
      delta: "你好世界 😀",
    });
    const { value: out, calls } = withJsonParseCounter(() => transformer.push(frame));
    assert.equal(calls, 1);
    assert.deepEqual(out, frame);
    assert.equal(state.lastSequence, 2);
  }

  // 5. Unexpected "response", "usage", "item", "error" keys all fall back and preserve side effects
  {
    let compactionChecks = 0;
    const state = createState({
      sawTiming: true,
      sawOutput: true,
      lastSequence: 1,
      protectCompactionResult(value) {
        compactionChecks += 1;
        return value;
      },
    });
    const transformer = createResponseSseTransformer(state);
    const frames = [
      sseFrame({ type: "response.output_text.delta", output_index: 0, delta: "a", response: { id: "resp_side", model: "m-side" } }),
      sseFrame({ type: "response.output_text.delta", output_index: 0, delta: "b", usage: { output_tokens: 7, input_tokens: 11 } }),
      sseFrame({ type: "response.output_text.delta", output_index: 0, delta: "c", item: { type: "compaction", id: "cmp_1" } }),
      sseFrame({ type: "response.output_text.delta", output_index: 0, delta: "d", error: { message: "err-field" } }),
      sseFrame({ type: "response.reasoning_summary_text.delta", delta: "e", usage: { output_tokens: 8 } }),
    ];
    const { calls } = withJsonParseCounter(() => {
      for (const frame of frames) transformer.push(frame);
    });
    assert.equal(calls, frames.length);
    assert.equal(state.response.id, "resp_side");
    assert.equal(state.response.model, "m-side");
    assert.equal(compactionChecks, 1);
  }

  // 6. Missing or invalid output_index on output_text.delta falls back cleanly
  for (const event of [
    { type: "response.output_text.delta", item_id: "m1", delta: "no-idx" },
    { type: "response.output_text.delta", output_index: -1, item_id: "m1", delta: "neg-idx" },
    { type: "response.output_text.delta", output_index: 0.5, item_id: "m1", delta: "float-idx" },
    { type: "response.output_text.delta", output_index: "0", item_id: "m1", delta: "str-idx" },
  ]) {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 1 });
    state.messageIds.set(0, "m1");
    const transformer = createResponseSseTransformer(state);
    const frame = sseFrame(event);
    const { value: out, calls } = withJsonParseCounter(() => transformer.push(frame));
    assert.equal(calls, 1);
    assert.deepEqual(out, frame);
  }
});

test("state.ccui, held frames, reorder mode, bareCR, and multiline data frames bypass fast path", () => {
  // 1. state.ccui active
  {
    const observed = [];
    const state = createState({
      sawTiming: true,
      sawOutput: true,
      ccui: {
        mutated: false,
        event(type, ev) {
          observed.push(type);
          return ev;
        },
      },
    });
    const transformer = createResponseSseTransformer(state);
    const frame = sseFrame({ type: "response.output_text.delta", output_index: 0, delta: "ccui-text" });
    const { calls } = withJsonParseCounter(() => transformer.push(frame));
    assert.equal(calls, 1);
    assert.deepEqual(observed, ["response.output_text.delta"]);
  }

  // 2. held active and reorder active (after late tool delta triggers reorder)
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 0 });
    const transformer = createResponseSseTransformer(state);
    const holdDone = sseFrame({
      type: "response.function_call_arguments.done",
      sequence_number: 1,
      output_index: 0,
      item_id: "fc_1",
      arguments: "",
    });
    const lateToolDelta = sseFrame({
      type: "response.function_call_arguments.delta",
      sequence_number: 2,
      output_index: 0,
      item_id: "fc_1",
      delta: '{"a":1}',
    });
    const textDuringHeld = sseFrame({
      type: "response.output_text.delta",
      sequence_number: 3,
      output_index: 1,
      delta: "flushes-held",
    });
    // After held flushes, reorder is STILL true; regressing sequence_number must be rewritten!
    const textDuringReorder = sseFrame({
      type: "response.output_text.delta",
      sequence_number: 2,
      output_index: 1,
      delta: "needs-reorder",
    });

    const { value: chunks, calls } = withJsonParseCounter(() => [
      transformer.push(holdDone),
      transformer.push(lateToolDelta),
      transformer.push(textDuringHeld),
      transformer.push(textDuringReorder),
    ].filter(Boolean));

    assert.equal(calls, 4);
    const events = Buffer.concat(chunks).toString("utf8").split("\n\n").filter(Boolean)
      .map(frame => JSON.parse(frame.split("\n").find(line => line.startsWith("data:")).slice(5).trimStart()));
    assert.deepEqual(events.map(e => e.sequence_number), [2, 3, 4, 5]);
  }

  // 3. Multiline data: frame bypasses fast path
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 1 });
    const transformer = createResponseSseTransformer(state);
    const multi = Buffer.from(
      'event: response.output_text.delta\n'
      + 'data: {"type":"response.output_text.delta",\n'
      + 'data: "output_index":0,"delta":"multi"}\n\n',
    );
    const { value: out, calls } = withJsonParseCounter(() => transformer.push(multi));
    assert.equal(calls, 1);
    assert.deepEqual(out, multi);
  }

  // 4. bareCR stream bypasses fast path
  {
    const state = createState({ sawTiming: true, sawOutput: true, lastSequence: 1 });
    const transformer = createResponseSseTransformer(state);
    const crFrame = Buffer.from('event: response.output_text.delta\rdata: {"type":"response.output_text.delta","output_index":0,"delta":"cr"}\r\r');
    const { value: out, calls } = withJsonParseCounter(() => transformer.push(crFrame));
    assert.equal(calls, 1);
    assert.deepEqual(out, crFrame);
  }
});

test("matchFastResponsesTextDeltaBytes enforces safe integer bounds, non-ASCII rejection, and shared Messages scanner parity", () => {
  const state = createState({ lastSequence: 0 });
  const maxSafe = Buffer.from(`{"type":"response.output_text.delta","output_index":0,"sequence_number":${Number.MAX_SAFE_INTEGER},"delta":"ok"}`);
  assert.equal(matchFastResponsesTextDeltaBytes(maxSafe, 0, maxSafe.length, state), true);
  assert.equal(state.lastSequence, Number.MAX_SAFE_INTEGER);

  const aboveMaxSafe = Buffer.from('{"type":"response.output_text.delta","output_index":0,"sequence_number":9007199254740992,"delta":"overflow"}');
  assert.equal(matchFastResponsesTextDeltaBytes(aboveMaxSafe, 0, aboveMaxSafe.length, createState()), false);

  const floatSeq = Buffer.from('{"type":"response.output_text.delta","output_index":0,"sequence_number":1.0,"delta":"float"}');
  assert.equal(matchFastResponsesTextDeltaBytes(floatSeq, 0, floatSeq.length, createState()), false);

  const expSeq = Buffer.from('{"type":"response.output_text.delta","output_index":0,"sequence_number":1e2,"delta":"exp"}');
  assert.equal(matchFastResponsesTextDeltaBytes(expSeq, 0, expSeq.length, createState()), false);

  const nonAscii = Buffer.from('{"type":"response.output_text.delta","output_index":0,"delta":"中文"}');
  assert.equal(matchFastResponsesTextDeltaBytes(nonAscii, 0, nonAscii.length, createState()), false);

  // Shared Messages scanner still accepts valid UTF-8 delta frames and rejects duplicate type.
  const msgDelta = Buffer.from('{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"中文 😀"}}');
  assert.equal(isFastMessagesDeltaBytes(msgDelta, 0, msgDelta.length), true);
  const msgDup = Buffer.from('{"type":"content_block_delta","index":0,"type":"error"}');
  assert.equal(isFastMessagesDeltaBytes(msgDup, 0, msgDup.length), false);
});
