import test from "node:test";
import assert from "node:assert/strict";
import { createAntigravityToolBatches, gatewayConversationId, gatewayConversationIds, gatewayToolBatchAnchor } from "../src/antigravity-tool-batches.mjs";

test("child cascades do not share their parent's ledger aliases", () => {
  const root = { root_cascade_id: "parent" }, sessionId = "launch-session";
  const ids = labels => gatewayConversationIds({ sessionId, labels });
  assert.deepEqual(ids(root), ["cascade:parent", "session:launch-session"]);
  assert.deepEqual(ids({ ...root, cascade_id: "left" }), ["cascade:left"]);
  assert.deepEqual(ids({ ...root, cascade_id: "right" }), ["cascade:right"]);
  assert.deepEqual(ids({ ...root, cascade_id: "parent" }), ids(root));
});

test("reported large tool batches remain deliverable while oversized batches stay bounded", () => {
  const batches = createAntigravityToolBatches();
  const contents = [{ role: "user", parts: [{ text: "fixture" }] }];
  const anchor = gatewayToolBatchAnchor({ contents });
  const calls = ["a", "b"].map(id => ({ id, name: "write_file", args: { text: "x".repeat(47 * 1024) } }));
  const launch = {};
  batches.stage(launch, "scope", anchor, calls);
  const next = batches.resume(launch, "scope", { contents: [...contents,
    { role: "model", parts: [{ functionCall: calls[0] }] },
    { role: "user", parts: [{ functionResponse: { name: calls[0].name, id: calls[0].id, response: { ok: true } } }] },
  ] });
  assert.equal(next.call.id, "b");
  const largeCalls = ["c", "d"].map(id => ({ id, name: "write_file", args: { text: "y".repeat(100 * 1024) } }));
  batches.stage({}, "scope-large", anchor, largeCalls);
  assert.throws(() => batches.stage({}, "scope", anchor, [{ ...calls[0], args: { text: "x".repeat(513 * 1024) } }]),
    { code: "ccdx_antigravity_tool_batch_capacity" });
});

test("pending calls stay inside their authenticated launch and conversation", () => {
  const batches = createAntigravityToolBatches(), launch = {}, otherLaunch = {};
  const initial = { contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
  const calls = ["a", "b"].map((id, index) => ({ id, name: "lookup", args: { index } }));
  const otherCalls = ["c", "d"].map((id, index) => ({ id, name: "lookup", args: { index: index + 10 } }));
  const one = gatewayConversationId({ labels: { root_cascade_id: "one" } });
  const two = gatewayConversationId({ sessionId: "one" });
  assert.notEqual(one, two);
  const anchor = gatewayToolBatchAnchor(initial);
  batches.stage(launch, one, anchor, calls);
  batches.stage(launch, two, anchor, otherCalls);
  const continued = (call, value) => ({ contents: [...initial.contents,
    { role: "model", parts: [{ functionCall: { name: call.name, args: call.args } }] },
    { role: "user", parts: [{ functionResponse: { name: call.name, response: { value } } }] },
  ] });
  const unsent = continued(calls[0], "invalid early result");
  unsent.contents.push(...continued(calls[1], "unissued").contents.slice(1));
  assert.throws(() => batches.resume(launch, one, unsent), { statusCode: 409 });
  assert.equal(batches.resume(launch, one, continued(calls[0], "one")).call.id, "b");
  assert.equal(batches.resume(launch, two, continued(otherCalls[0], "two")).call.id, "d");
  assert.throws(() => batches.resume(launch, two, continued(calls[0], "one")), { statusCode: 409 });
  assert.equal(batches.resume(otherLaunch, one, continued(calls[0], "one")).call, undefined);
});

test("a live launch can complete 26 batches and restore IDs and reasoning from its first batch", () => {
  const batches = createAntigravityToolBatches(), launch = {}, scope = "fixture";
  const contents = [];
  for (let turn = 0; turn < 26; turn++) {
    contents.push({ role: "user", parts: [{ text: String(turn) }] });
    const calls = [0, 1].map(index => ({ id: `call-${turn}-${index}`, name: "lookup", args: { turn, index } }));
    batches.stage(launch, scope, gatewayToolBatchAnchor({ contents }), calls, { value: `reasoning-${turn}`, ids: calls.map(call => call.id) });
    for (const [index, call] of calls.entries()) {
      contents.push({ role: "model", parts: [{ functionCall: { name: call.name, args: { index, turn } } }] },
        { role: "user", parts: [{ functionResponse: { name: call.name, response: { turn, index } } }] });
      const step = batches.resume(launch, scope, { contents });
      if (index === 0) assert.equal(step.call.id, calls[1].id);
      else assert.equal(step.request.contents.filter(item => item.role === "model").length, turn + 1);
      step.claim();
    }
  }
  const finished = { contents: [...contents] };
  assert.throws(() => batches.resume(launch, scope, finished), { code: "ccdx_antigravity_tool_batch_replayed" });
  contents.push({ role: "user", parts: [{ text: "continue from the first tools" }] });
  const restored = batches.resume(launch, scope, { contents });
  const parts = restored.request.contents[1].parts;
  assert.deepEqual(parts.map(part => part.functionCall.id), ["call-0-0", "call-0-1"]);
  assert.equal(restored.verifies(parts), true);
  assert.deepEqual(restored.request.contents[2].parts.map(part => part.functionResponse.id), ["call-0-0", "call-0-1"]);
  const chat = { messages: [{ role: "assistant", tool_calls: parts.map(part => ({ id: part.functionCall.id })) }] };
  assert.equal(restored.attachReasoning(chat).messages[0].reasoning_opaque, "reasoning-0");
  const rewritten = { contents: [{ role: "user", parts: [{ text: "new history" }] }] };
  assert.equal(batches.resume(launch, scope, rewritten).request, rewritten);
  assert.equal(batches.resume(launch, scope, { contents }).request.contents[1].parts[0].functionCall.id, "call-0-0");
});
