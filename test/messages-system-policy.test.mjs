import test from "node:test";
import assert from "node:assert/strict";
import { applyMessagesSystemPolicy } from "../src/claude-gateway.mjs";

test("native Messages preserve growing inline instructions, cache boundaries and signed history", () => {
  const mark = { type: "ephemeral", ttl: "1h" };
  const first = { system: [{ type: "text", text: "fixed", cache_control: mark }], tools: [{ name: "read" }], messages: [
    { role: "system", content: "opening" }, { role: "user", content: [{ type: "text", text: "request", cache_control: mark }] },
    { role: "system", content: "first reminder" }, { role: "assistant", content: [{ type: "thinking", thinking: "kept", signature: "sealed" }, { type: "text", text: "reply" }] },
  ] };
  const second = { ...first, messages: [...first.messages, { role: "user", content: "next" }, { role: "system", content: "new reminder" }] };
  const before = structuredClone(first), a = applyMessagesSystemPolicy(first, "native"), b = applyMessagesSystemPolicy(second, "native");
  assert.deepEqual(a.system, b.system);assert.deepEqual(a.tools, b.tools);
  assert.deepEqual(a.messages, b.messages.slice(0, a.messages.length));assert.deepEqual(first, before);
  assert.equal(a.messages[1], first.messages[2]);assert.equal(a.messages[2], first.messages[3]);
  assert.equal(a.messages[0].content[0].cache_control, mark);
});

test("explicit legacy policy retains existing custom API compatibility independently from aliases", () => {
  const body = { messages: [{ role: "user", content: "question" }, { role: "system", content: "legacy" }] };
  const result = applyMessagesSystemPolicy(body, "legacy");
  assert.deepEqual(result.system, [{ type: "text", text: "legacy" }]);assert.deepEqual(result.messages, [body.messages[0]]);
  assert.equal(applyMessagesSystemPolicy(body), body);
  assert.throws(() => applyMessagesSystemPolicy({ messages: [{ role: "system", content: [{ type: "image" }] }] }, "legacy"), { code: "ccdx_messages_system_invalid" });
});

test("blank system strings and blocks are omitted while hoisting cache_control to the preceding block", () => {
  const mark = { type: "ephemeral" };
  for (const mode of ["passthrough", "native", "legacy"]) {
    const blankString = { system: "   \n\t ", messages: [{ role: "user", content: "hi" }] };
    const cleanedString = applyMessagesSystemPolicy(blankString, mode);
    assert.equal(Object.hasOwn(cleanedString, "system"), false);
    assert.equal(blankString.system, "   \n\t ");

    const blankArray = {
      system: [{ type: "text", text: "" }, { type: "text", text: "  \n " }],
      messages: [{ role: "user", content: "hi" }],
    };
    assert.equal(Object.hasOwn(applyMessagesSystemPolicy(blankArray, mode), "system"), false);

    const mixed = {
      system: [
        { type: "text", text: "keep me" },
        { type: "text", text: "   ", cache_control: mark },
        { type: "text", text: "second", cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: "", cache_control: mark },
      ],
      messages: [{ role: "user", content: "hi" }],
    };
    const cleanedMixed = applyMessagesSystemPolicy(mixed, mode);
    assert.deepEqual(cleanedMixed.system, [
      { type: "text", text: "keep me", cache_control: mark },
      { type: "text", text: "second", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
  }

  // Inline blank system messages in native/legacy modes also leave no blank system blocks.
  const leadingBlank = { messages: [{ role: "system", content: "   " }, { role: "user", content: "hi" }] };
  const nativeCleaned = applyMessagesSystemPolicy(leadingBlank, "native");
  assert.equal(Object.hasOwn(nativeCleaned, "system"), false);
  assert.deepEqual(nativeCleaned.messages, [{ role: "user", content: "hi" }]);

  // Non-blank bodies preserve exact object identity.
  const clean = { system: [{ type: "text", text: "valid" }], messages: [{ role: "user", content: "hi" }] };
  assert.equal(applyMessagesSystemPolicy(clean, "passthrough"), clean);
  assert.equal(applyMessagesSystemPolicy(clean, "native"), clean);
});
