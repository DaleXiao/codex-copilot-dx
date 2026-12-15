import test from "node:test";
import assert from "node:assert/strict";
import { antigravityChatRequest } from "../src/antigravity-chat-request.mjs";
import {
  antigravityInteractionId,
  antigravityInteractionTurnAnchor,
  isValidInteractionId,
} from "../src/copilot-interaction.mjs";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TEST_SALT = Buffer.alloc(32, 7);

const user = text => ({ role: "user", parts: [{ text }] });
const modelText = text => ({ role: "model", parts: [{ text }] });
const modelCall = (id, name) => ({ role: "model", parts: [{ functionCall: { id, name, args: {} } }] });
const toolResult = (id, name, output = "ok") => ({ role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] });
const imageUser = (data = "sample-image-payload", mimeType = "image/png") => ({ role: "user", parts: [{ inlineData: { mimeType, data } }] });

test("isValidInteractionId validates bounded printable ASCII header values", () => {
  assert.equal(isValidInteractionId("123e4567-e89b-42d3-a456-426614174000"), true);
  assert.equal(isValidInteractionId("a".repeat(128)), true);
  assert.equal(isValidInteractionId(""), false);
  assert.equal(isValidInteractionId("a".repeat(129)), false);
  assert.equal(isValidInteractionId("has space"), false);
  assert.equal(isValidInteractionId("bad\r\nX-Injected: 1"), false);
  assert.equal(isValidInteractionId("bad\nline"), false);
  assert.equal(isValidInteractionId("non-ascii-é"), false);
  assert.equal(isValidInteractionId(null), false);
  assert.equal(isValidInteractionId(undefined), false);
});

test("antigravityInteractionId uses framed HMAC inputs and per-salt isolation", () => {
  const contents = [user("<USER_REQUEST>\nhello\n</USER_REQUEST>")];
  const a = antigravityInteractionId({ owner: "ab", conversationKey: "c", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const aAgain = antigravityInteractionId({ owner: "ab", conversationKey: "c", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const b = antigravityInteractionId({ owner: "a", conversationKey: "bc", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const differentSalt = antigravityInteractionId({ owner: "ab", conversationKey: "c", model: "gemini-4-neon", contents, salt: Buffer.alloc(32, 9) });

  assert.match(a, UUID_V4);
  assert.equal(a, aAgain);
  assert.notEqual(a, b);
  assert.notEqual(a, differentSalt);
});

test("antigravityInteractionId returns undefined without a conversation key or user turn", () => {
  const contents = [user("<USER_REQUEST>\nhello\n</USER_REQUEST>")];
  assert.equal(antigravityInteractionId({ conversationKey: "", contents, salt: TEST_SALT }), undefined);
  assert.equal(antigravityInteractionId({ conversationKey: "   ", contents, salt: TEST_SALT }), undefined);
  assert.equal(antigravityInteractionId({ conversationKey: "scope-1", contents: [], salt: TEST_SALT }), undefined);
  assert.equal(antigravityInteractionId({ conversationKey: "scope-1", contents: [toolResult("c1", "read")], salt: TEST_SALT }), undefined);
});

test("antigravityInteractionId stays stable across enveloped tool loops, ephemeral reminders, tool images, settings notices, and compaction", () => {
  const turn1 = user("<USER_REQUEST>\ninspect src/copilot.mjs\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 10:00\n</ADDITIONAL_METADATA>");
  const turn1Reopened = user("<USER_REQUEST>\ninspect src/copilot.mjs\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 10:00\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>");
  const base = { owner: "acct-1", conversationKey: "scope-secret-id", model: "gemini-4-neon", salt: TEST_SALT };

  const step1 = antigravityInteractionId({ ...base, contents: [turn1] });
  const step2 = antigravityInteractionId({
    ...base,
    contents: [turn1, modelCall("c1", "read_file"), toolResult("c1", "read_file")],
  });
  const step3Ephemeral = antigravityInteractionId({
    ...base,
    contents: [
      turn1,
      modelCall("c1", "read_file"),
      toolResult("c1", "read_file"),
      user("<EPHEMERAL_MESSAGE>stay concise</EPHEMERAL_MESSAGE>"),
    ],
  });
  const step4ToolImage = antigravityInteractionId({
    ...base,
    contents: [
      turn1,
      modelCall("c1", "screenshot"),
      toolResult("c1", "screenshot"),
      imageUser("c2NyZWVuc2hvdA=="),
    ],
  });
  const step5Compaction = antigravityInteractionId({
    ...base,
    compacting: true,
    contents: [
      turn1,
      modelCall("c1", "read_file"),
      toolResult("c1", "read_file"),
      user("You have been working on the task described above.\nWrap your response in <summary></summary> tags."),
    ],
  });
  const step6Reopened = antigravityInteractionId({
    ...base,
    contents: [turn1Reopened, modelCall("c1", "read_file"), toolResult("c1", "read_file")],
  });

  assert.match(step1, UUID_V4);
  assert.equal(step1.includes("scope-secret-id"), false);
  assert.equal(step2, step1);
  assert.equal(step3Ephemeral, step1);
  assert.equal(step4ToolImage, step1);
  assert.equal(step5Compaction, step1);
  assert.equal(step6Reopened, step1);

  // Turn 2 rotates to a fresh interaction ID and stays stable across Turn 2's tool loop.
  const turn2 = user("<USER_REQUEST>\nnow write tests\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 10:05\n</ADDITIONAL_METADATA>");
  const turn2Step1 = antigravityInteractionId({
    ...base,
    contents: [turn1, modelCall("c1", "read_file"), toolResult("c1", "read_file"), modelText("done"), turn2],
  });
  const turn2Step2 = antigravityInteractionId({
    ...base,
    contents: [
      turn1, modelCall("c1", "read_file"), toolResult("c1", "read_file"), modelText("done"),
      turn2, modelCall("c2", "edit_file"), toolResult("c2", "edit_file"),
    ],
  });
  assert.match(turn2Step1, UUID_V4);
  assert.notEqual(turn2Step1, step1);
  assert.equal(turn2Step2, turn2Step1);

  // An image-only follow-up after a settled model reply begins a new turn and stays stable across its tool loop.
  const uploadedImage = imageUser("aGVsbG8=");
  const imgTurnStep1 = antigravityInteractionId({
    ...base,
    contents: [turn1, modelText("upload the UI screenshot"), uploadedImage],
  });
  const imgTurnStep2 = antigravityInteractionId({
    ...base,
    contents: [turn1, modelText("upload the UI screenshot"), uploadedImage, modelCall("c3", "check"), toolResult("c3", "check")],
  });
  assert.notEqual(imgTurnStep1, step1);
  assert.equal(imgTurnStep2, imgTurnStep1);

  // Identical repeated user prompts at different turn positions still receive distinct interaction IDs.
  const repeat = user("<USER_REQUEST>\ncontinue\n</USER_REQUEST>");
  const earlierRepeat = antigravityInteractionId({ ...base, contents: [turn1, modelText("a"), repeat] });
  const laterRepeat = antigravityInteractionId({ ...base, contents: [turn1, modelText("a"), repeat, modelText("b"), repeat] });
  assert.notEqual(earlierRepeat, laterRepeat);
});

test("antigravityInteractionId handles non-enveloped histories, split turns, and post-compaction summaries", () => {
  const base = { owner: "acct-1", conversationKey: "scope-plain", model: "gemini-4-carbon", salt: TEST_SALT };

  const turn1 = antigravityInteractionId({ ...base, contents: [user("part 1"), user("part 2")] });
  const turn1Tool = antigravityInteractionId({
    ...base,
    contents: [user("part 1"), user("part 2"), modelCall("c1", "ls"), toolResult("c1", "ls")],
  });
  const turn1Compact = antigravityInteractionId({
    ...base,
    compacting: true,
    contents: [user("part 1"), user("part 2"), modelCall("c1", "ls"), toolResult("c1", "ls"), user("Summarize this conversation.")],
  });
  const singleCompact = antigravityInteractionId({
    ...base,
    compacting: true,
    contents: [user("part 1")],
  });
  assert.equal(turn1Tool, turn1);
  assert.equal(turn1Compact, turn1);
  assert.equal(singleCompact, turn1);

  // Post-compaction summary at index 0 does not collide with pre-compaction index 0 and stays stable across subsequent tool steps.
  const summaryItem = user("<CONTEXT_SUMMARY>\nWe inspected src/copilot.mjs.\n</CONTEXT_SUMMARY>");
  const postCompact1 = antigravityInteractionId({ ...base, contents: [summaryItem] });
  const postCompact2 = antigravityInteractionId({
    ...base,
    contents: [summaryItem, modelCall("c2", "edit"), toolResult("c2", "edit")],
  });
  assert.notEqual(postCompact1, turn1);
  assert.equal(postCompact2, postCompact1);

  // Next authored turn after post-compaction summary rotates cleanly.
  const postCompactTurn2 = antigravityInteractionId({
    ...base,
    contents: [summaryItem, modelText("resumed"), user("<USER_REQUEST>\nnext task\n</USER_REQUEST>")],
  });
  assert.notEqual(postCompactTurn2, postCompact1);
  assert.equal(antigravityInteractionTurnAnchor([summaryItem, modelText("resumed"), user("<USER_REQUEST>\nnext task\n</USER_REQUEST>")]).index, 2);
});

test("antigravityInteractionId isolates accounts, conversations, and models and bounds large turn inputs", () => {
  const largeText = `<USER_REQUEST>\n${"a".repeat(20_000)}\n</USER_REQUEST>`;
  const largeImage = "A".repeat(200_000);
  const contents = [{
    role: "user",
    parts: [
      { text: largeText },
      { inlineData: { mimeType: "image/png", data: largeImage } },
    ],
  }];
  const a = antigravityInteractionId({ owner: "acct-1", conversationKey: "conv-1", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const aRepeat = antigravityInteractionId({ owner: "acct-1", conversationKey: "conv-1", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const diffOwner = antigravityInteractionId({ owner: "acct-2", conversationKey: "conv-1", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const diffConv = antigravityInteractionId({ owner: "acct-1", conversationKey: "conv-2", model: "gemini-4-neon", contents, salt: TEST_SALT });
  const diffModel = antigravityInteractionId({ owner: "acct-1", conversationKey: "conv-1", model: "gemini-4-carbon", contents, salt: TEST_SALT });

  assert.match(a, UUID_V4);
  assert.equal(a, aRepeat);
  assert.notEqual(a, diffOwner);
  assert.notEqual(a, diffConv);
  assert.notEqual(a, diffModel);
});

test("antigravityInteractionId keeps plain Chat history anchored across active tool loops, ephemeral reminders, and tool images", () => {
  const base = { owner: "acct-1", conversationKey: "scope-plain-chat", model: "gemini-4-neon", salt: TEST_SALT };
  const sys = { role: "system", content: "You are a coding assistant." };
  const turn1Msg = { role: "user", content: "Inspect the build" };
  const call1 = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
  };
  const result1 = { role: "tool", tool_call_id: "call_1", content: "{\"ok\":true}" };
  const ephemeral = { role: "user", content: "<EPHEMERAL_MESSAGE>stay concise</EPHEMERAL_MESSAGE>" };
  const toolImage = {
    role: "user",
    content: [{ type: "image_url", image_url: { url: "data:image/png;base64,c2NyZWVuc2hvdA==" } }],
  };
  const call2 = {
    role: "assistant",
    content: "Checking screenshot.",
    tool_calls: [{ id: "call_2", type: "function", function: { name: "inspect_ui", arguments: "{}" } }],
  };
  const result2 = { role: "tool", tool_call_id: "call_2", content: "{\"ok\":true}" };

  const parse = messages => antigravityChatRequest({ model: base.model, messages });

  const initial = parse([sys, turn1Msg]);
  const withToolResult = parse([sys, turn1Msg, call1, result1]);
  const withEphemeral = parse([sys, turn1Msg, call1, result1, ephemeral]);
  const withToolImage = parse([sys, turn1Msg, call1, result1, toolImage]);
  const withMultiRound = parse([sys, turn1Msg, call1, result1, ephemeral, call2, result2, toolImage, toolImage, ephemeral]);

  const idInitial = antigravityInteractionId({ ...base, contents: initial.request.contents });
  assert.match(idInitial, UUID_V4);
  for (const [label, parsed] of [
    ["tool result", withToolResult],
    ["ephemeral after tool result", withEphemeral],
    ["image-only after tool result", withToolImage],
    ["multi-round ephemeral and images", withMultiRound],
  ]) {
    assert.equal(antigravityInteractionTurnAnchor(parsed.request.contents)?.index, 0, `${label} stays anchored at index 0`);
    assert.equal(
      antigravityInteractionId({ ...base, contents: parsed.request.contents }),
      idInitial,
      `${label} keeps Turn 1 X-Interaction-Id`,
    );
  }

  // After a settled assistant reply, a standalone ephemeral reminder does not hijack the turn,
  // while a real plain text or image-only follow-up rotates cleanly and stays anchored across its own tool loop.
  const settledReply = { role: "assistant", content: "Build failed on lint." };
  const afterSettledEphemeral = parse([sys, turn1Msg, call1, result1, settledReply, ephemeral]);
  assert.equal(antigravityInteractionTurnAnchor(afterSettledEphemeral.request.contents)?.index, 0);
  assert.equal(antigravityInteractionId({ ...base, contents: afterSettledEphemeral.request.contents }), idInitial);

  const settledCompaction = parse([
    sys,
    turn1Msg,
    call1,
    result1,
    settledReply,
    {
      role: "user",
      content: "You have been working on the task described above but have not yet completed\nit. Write a continuation summary now.\nWrap your response in <summary></summary> tags.",
    },
  ]);
  assert.equal(settledCompaction.compacting, true);
  assert.equal(
    antigravityInteractionId({ ...base, contents: settledCompaction.request.contents, compacting: settledCompaction.compacting }),
    idInitial,
  );

  const turn2Msg = { role: "user", content: "Fix the lint error" };
  const turn2Start = parse([sys, turn1Msg, call1, result1, settledReply, turn2Msg]);
  const turn2ToolEphemeral = parse([sys, turn1Msg, call1, result1, settledReply, turn2Msg, call2, result2, ephemeral, toolImage]);
  const idTurn2 = antigravityInteractionId({ ...base, contents: turn2Start.request.contents });
  assert.equal(antigravityInteractionTurnAnchor(turn2Start.request.contents)?.index, 4);
  assert.notEqual(idTurn2, idInitial);
  assert.equal(antigravityInteractionTurnAnchor(turn2ToolEphemeral.request.contents)?.index, 4);
  assert.equal(antigravityInteractionId({ ...base, contents: turn2ToolEphemeral.request.contents }), idTurn2);

  const uploadedImg = {
    role: "user",
    content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }],
  };
  const imgTurn2Start = parse([sys, turn1Msg, settledReply, uploadedImg]);
  const imgTurn2Tool = parse([sys, turn1Msg, settledReply, uploadedImg, call2, result2, toolImage]);
  const idImgTurn2 = antigravityInteractionId({ ...base, contents: imgTurn2Start.request.contents });
  assert.equal(antigravityInteractionTurnAnchor(imgTurn2Start.request.contents)?.index, 2);
  assert.notEqual(idImgTurn2, idInitial);
  assert.equal(antigravityInteractionTurnAnchor(imgTurn2Tool.request.contents)?.index, 2);
  assert.equal(antigravityInteractionId({ ...base, contents: imgTurn2Tool.request.contents }), idImgTurn2);
});

test("antigravityInteractionTurnAnchor traverses consecutive tool-result image runs in strictly linear reads", () => {
  const countReads = items => {
    let reads = 0;
    const proxied = new Proxy(items, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    return { proxied, getReads: () => reads };
  };

  const base = { owner: "acct-1", conversationKey: "scope-linear", model: "gemini-4-neon", salt: TEST_SALT };
  const envelopedTurn = user("<USER_REQUEST>\ninspect all screenshots\n</USER_REQUEST>");
  const plainTurn = user("inspect all screenshots");
  const expectedEnveloped = antigravityInteractionId({ ...base, contents: [envelopedTurn] });
  const expectedPlain = antigravityInteractionId({ ...base, contents: [plainTurn] });

  for (const imageCount of [256, 512]) {
    const toolImages = Array.from({ length: imageCount }, (_, i) => imageUser(`img-${i}`));

    const envelopedContents = [envelopedTurn, modelCall("c1", "capture"), toolResult("c1", "capture"), ...toolImages];
    const envProbe = countReads(envelopedContents);
    const envAnchor = antigravityInteractionTurnAnchor(envProbe.proxied);
    assert.equal(envAnchor?.index, 0);
    assert.ok(
      envProbe.getReads() <= envelopedContents.length,
      `enveloped ${imageCount}-image run should read linearly (got ${envProbe.getReads()} reads for ${envelopedContents.length} items)`,
    );
    assert.equal(antigravityInteractionId({ ...base, contents: envelopedContents }), expectedEnveloped);

    const plainContents = [plainTurn, modelCall("c1", "capture"), toolResult("c1", "capture"), ...toolImages];
    const plainProbe = countReads(plainContents);
    const plainAnchor = antigravityInteractionTurnAnchor(plainProbe.proxied);
    assert.equal(plainAnchor?.index, 0);
    assert.ok(
      plainProbe.getReads() <= plainContents.length,
      `plain ${imageCount}-image run should read linearly (got ${plainProbe.getReads()} reads for ${plainContents.length} items)`,
    );
    assert.equal(antigravityInteractionId({ ...base, contents: plainContents }), expectedPlain);
  }

  // A multi-image follow-up after a settled reply stays anchored on its first image even after a multi-image tool result.
  const settledMulti = [
    envelopedTurn,
    modelText("upload the screenshots"),
    imageUser("upload-1"),
    imageUser("upload-2"),
    modelCall("c2", "diff"),
    toolResult("c2", "diff"),
    ...Array.from({ length: 64 }, (_, i) => imageUser(`diff-${i}`)),
  ];
  const settledProbe = countReads(settledMulti);
  const settledAnchor = antigravityInteractionTurnAnchor(settledProbe.proxied);
  assert.equal(settledAnchor?.index, 2);
  assert.ok(settledProbe.getReads() <= settledMulti.length);
  assert.equal(
    antigravityInteractionId({ ...base, contents: settledMulti }),
    antigravityInteractionId({ ...base, contents: settledMulti.slice(0, 4) }),
  );
});
