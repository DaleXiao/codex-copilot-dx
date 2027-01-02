import { test } from "node:test";
import assert from "node:assert/strict";
import { forwardToChat } from "../src/responses-bridge.mjs";

async function streamChatChunks(chunks, { model = "gpt-4o", tools } = {}) {
  const wire = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const events = [];
  const errors = [];
  let doneCalled = false;
  const ok = await forwardToChat(
    { model, messages: [], stream: true, ...(tools ? { tools } : {}) },
    async (type, data) => { events.push({ type, data }); },
    () => { doneCalled = true; },
    (status, message, error) => { errors.push({ status, message, code: error?.code }); },
    {
      chatCompletionsFn: async () => new Response(wire, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    },
  );
  return { ok, doneCalled, events, errors };
}

test("interleaved text -> reasoning -> text emits 3 distinct ordered items without reusing earlier output_index", async () => {
  const { ok, doneCalled, events, errors } = await streamChatChunks([
    { choices: [{ delta: { content: "First " } }] },
    { choices: [{ delta: { content: "part." } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "Step 1. " }] } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "Step 2." }] } }] },
    { choices: [{ delta: { content: "Second part." }, finish_reason: "stop" }] },
  ]);

  assert.equal(ok, true);
  assert.equal(doneCalled, true);
  assert.deepEqual(errors, []);

  assert.deepEqual(
    events.map(({ type, data }) => data.output_index !== undefined ? `${type}@${data.output_index}` : type),
    [
      "response.created",
      "response.output_item.added@0",
      "response.content_part.added@0",
      "response.output_text.delta@0",
      "response.output_text.delta@0",
      "response.output_text.done@0",
      "response.content_part.done@0",
      "response.output_item.done@0",
      "response.output_item.added@1",
      "response.reasoning_summary_part.added@1",
      "response.reasoning_summary_text.delta@1",
      "response.reasoning_summary_text.delta@1",
      "response.reasoning_summary_text.done@1",
      "response.reasoning_summary_part.done@1",
      "response.output_item.done@1",
      "response.output_item.added@2",
      "response.content_part.added@2",
      "response.output_text.delta@2",
      "response.output_text.done@2",
      "response.content_part.done@2",
      "response.output_item.done@2",
      "response.completed",
    ],
  );

  const completed = events.at(-1).data.response;
  assert.equal(completed.output.length, 3);
  assert.equal(completed.output[0].type, "message");
  assert.equal(completed.output[0].status, "completed");
  assert.equal(completed.output[0].phase, undefined);
  assert.deepEqual(completed.output[0].content, [{ type: "output_text", text: "First part." }]);

  assert.equal(completed.output[1].type, "reasoning");
  assert.match(completed.output[1].id, /^rs_ccdx_[a-f0-9]{32}$/);
  assert.deepEqual(completed.output[1].summary, [{ type: "summary_text", text: "Step 1. Step 2." }]);

  assert.equal(completed.output[2].type, "message");
  assert.equal(completed.output[2].status, "completed");
  assert.equal(completed.output[2].phase, "final_answer");
  assert.deepEqual(completed.output[2].content, [{ type: "output_text", text: "Second part." }]);
  assert.notEqual(completed.output[0].id, completed.output[2].id);

  // Every done event item matches its corresponding slot in response.completed.response.output.
  const doneItems = events
    .filter(({ type }) => type === "response.output_item.done")
    .map(({ data }) => data.item);
  assert.deepEqual(doneItems, completed.output);
});

test("interleaved reasoning -> text -> reasoning -> text emits 4 distinct items in monotonic output_index order", async () => {
  const { ok, events, errors } = await streamChatChunks([
    {
      choices: [{
        delta: {
          content: [
            { type: "thinking", thinking: "Think A" },
            { type: "text", text: "Say A" },
            { type: "thinking", thinking: [{ type: "text", text: "Think B" }] },
            { type: "text", text: "Say B" },
          ],
        },
        finish_reason: "stop",
      }],
    },
  ]);

  assert.equal(ok, true);
  assert.deepEqual(errors, []);

  const added = events.filter(({ type }) => type === "response.output_item.added");
  const done = events.filter(({ type }) => type === "response.output_item.done");
  assert.deepEqual(added.map(({ data }) => [data.output_index, data.item.type]), [
    [0, "reasoning"],
    [1, "message"],
    [2, "reasoning"],
    [3, "message"],
  ]);
  assert.deepEqual(done.map(({ data }) => [data.output_index, data.item.type]), [
    [0, "reasoning"],
    [1, "message"],
    [2, "reasoning"],
    [3, "message"],
  ]);

  // Verify strict non-overlapping item lifecycles: item N closes before item N+1 opens.
  for (let i = 0; i < 3; i += 1) {
    const donePos = events.findIndex(({ type, data }) => type === "response.output_item.done" && data.output_index === i);
    const nextAddedPos = events.findIndex(({ type, data }) => type === "response.output_item.added" && data.output_index === i + 1);
    assert.ok(donePos > 0 && nextAddedPos > donePos, `expected item ${i} to close before item ${i + 1} opens`);
  }

  const output = events.at(-1).data.response.output;
  assert.equal(output.length, 4);
  assert.equal(output[0].summary[0].text, "Think A");
  assert.equal(output[1].content[0].text, "Say A");
  assert.equal(output[2].summary[0].text, "Think B");
  assert.equal(output[3].content[0].text, "Say B");
  assert.equal(output[3].phase, "final_answer");
  assert.equal(new Set(output.map((item) => item.id)).size, 4);
});

test("text -> reasoning -> tool_call closes message and reasoning before tool call finishes and preserves output order", async () => {
  const { ok, events, errors } = await streamChatChunks([
    { choices: [{ delta: { content: "Checking repository." } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "Need list_dir." }] } }] },
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: "call_ls",
            type: "function",
            function: { name: "list_dir", arguments: "{\"path\":\"src\"}" },
          }],
        },
        finish_reason: "tool_calls",
      }],
    },
  ], { tools: [{ type: "function", function: { name: "list_dir" } }] });

  assert.equal(ok, true);
  assert.deepEqual(errors, []);

  const doneEvents = events.filter(({ type }) => type === "response.output_item.done");
  assert.deepEqual(
    doneEvents.map(({ data }) => [data.output_index, data.item.type]),
    [
      [0, "message"],
      [1, "reasoning"],
      [2, "function_call"],
    ],
  );

  const reasoningDonePos = events.findIndex(({ type, data }) => type === "response.output_item.done" && data.output_index === 1);
  const toolArgsDonePos = events.findIndex(({ type, data }) => type === "response.function_call_arguments.done" && data.output_index === 2);
  const toolItemDonePos = events.findIndex(({ type, data }) => type === "response.output_item.done" && data.output_index === 2);
  assert.ok(reasoningDonePos < toolArgsDonePos && toolArgsDonePos < toolItemDonePos);

  const output = events.at(-1).data.response.output;
  assert.deepEqual(output.map((item) => item.type), ["message", "reasoning", "function_call"]);
  assert.equal(output[0].content[0].text, "Checking repository.");
  assert.equal(output[1].summary[0].text, "Need list_dir.");
  assert.equal(output[2].call_id, "call_ls");
  assert.equal(output[2].name, "list_dir");
  assert.equal(output[2].arguments, "{\"path\":\"src\"}");
});

test("Gemini terminal check recognizes visible text from an earlier closed message item and still rejects whitespace-only text", async () => {
  const visible = await streamChatChunks([
    { choices: [{ delta: { content: "Visible answer." } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "Trailing thought." }] }, finish_reason: "stop" }] },
  ], { model: "gemini-4-neon" });

  assert.equal(visible.ok, true);
  assert.deepEqual(visible.errors, []);
  const output = visible.events.at(-1).data.response.output;
  assert.deepEqual(output.map((item) => item.type), ["message", "reasoning"]);
  assert.equal(output[0].content[0].text, "Visible answer.");
  assert.equal(output[1].summary[0].text, "Trailing thought.");

  const whitespaceOnly = await streamChatChunks([
    { choices: [{ delta: { content: "   \n\t" } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "No visible text." }] }, finish_reason: "stop" }] },
  ], { model: "gemini-4-neon" });

  assert.equal(whitespaceOnly.ok, false);
  assert.equal(whitespaceOnly.events.some(({ type }) => type === "response.completed"), false);
  assert.deepEqual(whitespaceOnly.errors, [{
    status: 502,
    message: "Gemini ended without an answer or a complete tool call. Try the request again.",
    code: "ccdx_chat_no_visible_output",
  }]);
});

test("truncated interleaved stream keeps earlier closed message completed and marks final open message incomplete", async () => {
  const { ok, doneCalled, events, errors } = await streamChatChunks([
    { choices: [{ delta: { content: "Earlier segment." } }] },
    { choices: [{ delta: { content: [{ type: "thinking", thinking: "Re-checking." }] } }] },
    { choices: [{ delta: { content: "Partial final" }, finish_reason: "length" }] },
  ]);

  assert.equal(ok, false);
  assert.equal(doneCalled, true);
  assert.deepEqual(errors, []);
  const incomplete = events.at(-1);
  assert.equal(incomplete.type, "response.incomplete");
  assert.deepEqual(incomplete.data.response.incomplete_details, { reason: "max_output_tokens" });
  const output = incomplete.data.response.output;
  assert.equal(output.length, 3);
  assert.equal(output[0].status, "completed");
  assert.equal(output[0].phase, undefined);
  assert.equal(output[0].content[0].text, "Earlier segment.");
  assert.equal(output[1].type, "reasoning");
  assert.equal(output[1].summary[0].text, "Re-checking.");
  assert.equal(output[2].status, "incomplete");
  assert.equal(output[2].phase, undefined);
  assert.equal(output[2].content[0].text, "Partial final");
});
