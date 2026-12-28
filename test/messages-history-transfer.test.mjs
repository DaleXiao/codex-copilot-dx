import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationSourceGuard } from "../src/conversation-source-guard.mjs";
import { createMessagesHistoryTransfer, messagesTransferPath } from "../src/messages-history-transfer.mjs";
import { createM365ConversationGuard } from "../src/providers/m365-conversation-accounts.mjs";
import { m365Paths } from "../src/m365-settings.mjs";
import { startClaudeGateway } from "../src/claude-gateway.mjs";
import { execFileSync } from "node:child_process";

const user = content => ({ role: "user", content });
const body = () => ({ model: "model-two", max_tokens: 32, messages: [user("Remember PRIVATE-ALPHA"),
  { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE-THOUGHT", signature: "PRIVATE-SIGNATURE" }, { type: "text", text: "ALPHA" }] }, user("Continue")],
  tools: [{ name: "read", input_schema: { type: "object" } }], thinking: { type: "adaptive" } });
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-messages-transfer-")), options = { home, env: {} }, headers = { "x-conversation-id": "synthetic-session" };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let guard, transfer;
  const restart = () => { guard = createConversationSourceGuard(options);transfer = createMessagesHistoryTransfer(options); };restart();
  const prepare = (profile, value, extra = {}) => guard(extra.client || "generic-native-client", profile, value, headers, "a".repeat(64),
    extra.strict ? undefined : { profiles: extra.profiles || ["source-one", "source-two", "target-profile"], prepare: input => transfer.prepare({ ...input, countTokens: extra.count === true }) });
  const seed = await prepare("source-one", { model: "one", messages: [user("Remember PRIVATE-ALPHA")] });await seed?.commit();seed?.release();
  return { options, headers, file: messagesTransferPath(options), prepare, restart };
}
test("inline system instructions preserve old canonical and legacy ownership during a current tool turn", async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t), original = body(), first = (await f.prepare("source-two", structuredClone(original)));await first.commit();first.release();
    if (legacy) fs.unlinkSync(path.join(path.dirname(f.file), "conversation-prefixes.json"));f.restart();
    const next = structuredClone(original), instruction = { role: "system", content: [{ type: "text", text: "current reminder", cache_control: { type: "ephemeral" } }] };
    next.messages.splice(1, 0, instruction);
    next.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: "owned", signature: "own-signature" }, { type: "tool_use", id: "current", name: "read", input: {} }] }, user([{ type: "tool_result", tool_use_id: "current", content: "done" }]));
    const plan = (await f.prepare("source-two", next));assert.equal(next.messages.at(-2).content[0].signature, "own-signature");assert.equal(next.messages[1], instruction);await plan.commit();plan.release();
    const malformed = structuredClone(next);malformed.messages[1] = { role: "system", content: [{ type: "tool_use", id: "smuggled", name: "read", input: {} }] };
    await assert.rejects(async () => (await f.prepare("source-two", malformed)), { code: "ccdx_history_transfer_content_unsupported" });
  }
});
test("Messages transfer preserves original history, tools and new-source thinking across restart and return", async t => {
  const f = await fixture(t), input = body(), original = structuredClone(input), plan = (await f.prepare("source-two", input));
  assert.deepEqual(input.messages[1].content, [{ type: "text", text: "ALPHA" }]);assert.deepEqual(input.tools, original.tools);assert.deepEqual(input.thinking, original.thinking);
  assert.equal(fs.existsSync(f.file), false);await plan.commit();plan.release();
  const saved = fs.readFileSync(f.file, "utf8");assert(!/PRIVATE|source-two|synthetic-session/.test(saved));assert.equal(Object.keys(JSON.parse(saved).records).length, 1);
  f.restart();
  const next = structuredClone(original);next.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: "new", signature: "new-source-signature" }, { type: "text", text: "BETA" }] }, user("Again"));
  const continued = (await f.prepare("source-two", next));assert.equal(next.messages[1].content.length, 1);assert.equal(next.messages[3].content[0].signature, "new-source-signature");await continued.commit();continued.release();
  assert.equal(fs.readFileSync(f.file, "utf8"), saved);
  const back = structuredClone(original);back.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: "new", signature: "new-source-signature" }, { type: "text", text: "BETA" }] }, user("Back"));
  const returned = (await f.prepare("source-one", back));assert.equal(back.messages[3].content.length, 1);await returned.commit();returned.release();
  assert.deepEqual(original, body(), "Client-owned history was not changed");
});
test("model validation, token counts and failed pre-output requests never commit a transfer", async t => {
  const f = await fixture(t), probe = () => ({ model: "two", messages: [user("Check")], max_tokens: 1 });
  (await f.prepare("source-two", probe())).release();assert.equal(fs.existsSync(f.file), false);
  (await f.prepare("source-two", body(), { count: true })).release();assert.equal(fs.existsSync(f.file), false);
  (await f.prepare("source-two", body())).release();assert.equal(fs.existsSync(f.file), false);
  const actual = (await f.prepare("source-two", body()));await actual.commit();actual.release();const saved = fs.readFileSync(f.file, "utf8");
  const validation = (await f.prepare("source-two", probe()));await validation.commit?.();validation.release();(await f.prepare("source-one", body(), { count: true })).release();
  (await f.prepare("source-one", body())).release();assert.equal(fs.readFileSync(f.file, "utf8"), saved);
  f.restart();await assert.doesNotReject(async () => { const p = (await f.prepare("source-two", body()));p.release(); });
});
test("complete tool pairs stay native; active tools, dangling results and concurrent source changes are rejected", async t => {
  const f = await fixture(t), value = body();value.messages.splice(2, 0,
    { role: "assistant", content: [{ type: "tool_use", id: "call-one", name: "read", input: { file_id: "ordinary-tool-argument" } }] },
    user([{ type: "tool_result", tool_use_id: "call-one", content: [{ type: "text", text: "FILE" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }]),
    { role: "assistant", content: "Done" });
  const raw = structuredClone(value), before = structuredClone(value.messages.slice(2)), plan = (await f.prepare("source-two", value));assert.deepEqual(value.messages.slice(2), before);
  await assert.rejects(async () => (await f.prepare("source-one", body())), { code: "ccdx_history_transfer_busy" });await plan.commit();plan.release();
  const tool = structuredClone(raw);tool.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: "keep", signature: "own-signature" }, { type: "tool_use", id: "call-two", name: "read", input: {} }] }, user([{ type: "tool_result", tool_use_id: "call-two", content: "MORE" }]));
  const own = (await f.prepare("source-two", tool));assert.equal(tool.messages.at(-2).content[0].signature, "own-signature");own.release();
  await assert.rejects(async () => (await f.prepare("source-one", tool)), { code: "ccdx_history_transfer_tool_incomplete" });
  const dangling = body();dangling.messages[2].content = [{ type: "tool_result", tool_use_id: "absent", content: "FAIL" }];
  await assert.rejects(async () => (await f.prepare("source-one", dangling)), { code: "ccdx_history_transfer_tool_incomplete" });
});
test("source-owned content and corrupt metadata fail without modifying stored history", async t => {
  const f = await fixture(t);
  for (const change of [value => { value.container = "remote-container"; }, value => { value.messages[0].content = [{ type: "document", source: { type: "file", file_id: "remote-file" } }]; }]) {
    const value = body();change(value);await assert.rejects(async () => (await f.prepare("source-two", value)), { code: "ccdx_history_transfer_rebuild_required" });
  }
  const invalid = body();invalid.messages[0].content = [{ type: "compaction", encrypted_content: "opaque" }];
  await assert.rejects(async () => (await f.prepare("source-two", invalid)));assert.equal(fs.existsSync(f.file), false);
  fs.writeFileSync(f.file, "{broken");f.restart();await assert.rejects(async () => (await f.prepare("source-two", body())), { code: "ccdx_history_transfer_state_invalid" });assert.equal(fs.readFileSync(f.file, "utf8"), "{broken");
});
test("M365 accepts a matching prepared transfer but retains known-account and ungranted-history isolation", async t => {
  const f = await fixture(t), account = { id: "one", tenant: "tenant", login: "one@example.test", history_isolation: true };
  const guard = createM365ConversationGuard(f.options), value = body();
  await assert.rejects(async () => guard(account, value, f.headers), { code: "m365_account_changed" });
  const plan = (await f.prepare("target-profile", value));
  await assert.rejects(async () => guard(account, value, f.headers, { profile: "wrong-profile" }), { code: "m365_account_changed" });
  await guard(account, value, f.headers, { profile: "target-profile" });await plan.commit();plan.release();
  const another = { ...account, id: "two" }, changed = body(), next = (await f.prepare("another-profile", changed));
  await assert.rejects(async () => guard(another, changed, f.headers, { profile: "another-profile" }), { code: "m365_account_changed" });next.release();
});
test("clients without the transfer policy retain their original source guard", async t => {
  const f = await fixture(t), value = { model: "one", input: [{ role: "user", content: "A" }, { role: "assistant", content: "B" }] };
  (await f.prepare("codex-one", value, { client: "codex", strict: true }));
  await assert.rejects(async () => (await f.prepare("codex-two", value, { client: "codex", strict: true })), { code: "ccdx_conversation_source_changed" });
  assert.equal(fs.existsSync(f.file), false);
});

test("protocol-equivalent history forms preserve an ongoing tool turn without a source change", async t => {
  const f = await fixture(t), original = body(), first = (await f.prepare("source-two", structuredClone(original)));await first.commit();first.release();f.restart();
  const next = structuredClone(original);next.messages[0].content = [{ text: next.messages[0].content, type: "text" }];
  next.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: "keep", signature: "own" }, { type: "tool_use", id: "current", name: "read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "current", content: "done" }]));
  const plan = (await f.prepare("source-two", next));assert.equal(next.messages.at(-2).content[0].signature, "own");await plan.commit();plan.release();
});

test("adjacent Messages turns may be combined without losing the migrated prefix boundary", async t => {
  const f = await fixture(t), original = { model: "two", messages: [user("alpha"), user("beta")] };
  const first = (await f.prepare("source-two", original));await first.commit();first.release();f.restart();
  const combined = { model: "two", messages: [user([{ type: "text", text: "alpha" }, { type: "text", text: "beta" }]),
    { role: "assistant", content: [{ type: "thinking", thinking: "keep", signature: "own" }, { type: "tool_use", id: "current", name: "read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "current", content: "done" }])] };
  const plan = (await f.prepare("source-two", combined));assert.equal(combined.messages[1].content[0].signature, "own");plan.release();
});

test("legacy checkpoints upgrade at a proved prefix and remain readable after rollback", async t => {
  const f = await fixture(t), original = body(), first = (await f.prepare("source-two", structuredClone(original)));await first.commit();first.release();
  const canonicalFile = path.join(path.dirname(f.file), "conversation-prefixes.json");fs.unlinkSync(canonicalFile);f.restart();
  const next = structuredClone(original);next.messages[0].content = [{ type: "text", text: next.messages[0].content }];
  next.messages.push({ role: "assistant", content: [{ type: "thinking", signature: "own", thinking: "keep" }, { type: "tool_use", id: "current", name: "read", input: {} }] }, user([{ type: "tool_result", tool_use_id: "current", content: "done" }]));
  const plan = (await f.prepare("source-two", next));assert.equal(next.messages.at(-2).content[0].signature, "own");await plan.commit();plan.release();assert(fs.existsSync(canonicalFile));
  for (const record of Object.values(JSON.parse(fs.readFileSync(f.file)).records)) assert.deepEqual(Object.keys(record).sort(), ["count", "owner", "prefix"]);
  const raw = JSON.parse(fs.readFileSync(f.file));Object.values(raw.records)[0].prefix = "f".repeat(64);fs.writeFileSync(f.file, JSON.stringify(raw));f.restart();
  await assert.rejects(async () => (await f.prepare("source-two", next)), error => error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn");
});

test("protocol normalization never ignores tool argument changes or user text whitespace", async t => {
  const f = await fixture(t), original = body();original.messages.splice(2, 0,
    { role: "assistant", content: [{ type: "tool_use", id: "old", name: "read", input: { cache_control: "user-data" } }] },
    user([{ type: "tool_result", tool_use_id: "old", content: "old" }]), { role: "assistant", content: "Done" });
  const first = (await f.prepare("source-two", structuredClone(original)));await first.commit();first.release();
  for (const edit of [value => { value.messages[2].content[0].input.cache_control = "changed"; }, value => { value.messages[0].content += " "; }]) {
    const changed = structuredClone(original);edit(changed);changed.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "current", name: "read", input: {} }] }, user([{ type: "tool_result", tool_use_id: "current", content: "done" }]));
    await assert.rejects(async () => (await f.prepare("source-two", changed)), error => error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn");
  }
});

test("an active transfer plan does not retain the admitted request body", async t => {
  const f = await fixture(t), moduleUrl = new URL("../src/messages-history-transfer.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", `
    import { createMessagesHistoryTransfer } from ${JSON.stringify(moduleUrl)};
    const policy = createMessagesHistoryTransfer({ home: ${JSON.stringify(f.options.home)}, env: {} });
    let reference;
    await (async () => {
      const body = { messages: [{ role: 'user', content: 'A'.repeat(5 * 1024 * 1024) }, { role: 'assistant', content: 'B' }, { role: 'user', content: 'C' }] };
      reference = new WeakRef(body);
      globalThis.heldPlan = await policy.prepare({ key: 'a'.repeat(64), owner: 'b'.repeat(64), previousOwner: 'c'.repeat(64), profile: 'target', body });
    })();
    for (let i = 0; i < 30; i++) { await new Promise(setImmediate);global.gc(); }
    if (reference.deref()) throw Error('A streaming plan retained its full request body');
    globalThis.heldPlan.release();
  `], { timeout: 10000, stdio: "pipe" });
});

test("switching before a first prompt cannot strand the new model's first tool turn", async t => {
  const f = await fixture(t), input = { model: "two", messages: [user("Remember PRIVATE-ALPHA")] };
  const probe = (await f.prepare("source-two", structuredClone(input)));await probe.commit?.({ tool: false });probe.release();assert(!fs.existsSync(f.file));
  const first = (await f.prepare("source-two", input));await first.commit({ tool: true });first.release();assert(fs.existsSync(f.file));f.restart();
  const continuation = { model: "two", messages: [user("Remember PRIVATE-ALPHA"), { role: "assistant", content: [{ type: "thinking", thinking: "keep", signature: "own-signature" }, { type: "tool_use", id: "first-tool", name: "read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "first-tool", content: "ALPHA" }])] };
  const next = (await f.prepare("source-two", continuation));assert.equal(continuation.messages[1].content[0].signature, "own-signature");next.release();
});

test("an obsolete origin cannot authorize unknown company history after an account change", async t => {
  const f = await fixture(t), value = body(), guard = createM365ConversationGuard(f.options);
  const plan = (await f.prepare("current-company-profile", value, { profiles: ["current-company-profile"] }));
  await assert.rejects(async () => guard({ id: "new-account", tenant: "tenant", login: "new@example.test", history_isolation: true }, value, f.headers,
    { profile: "current-company-profile" }), { code: "m365_account_changed" });plan.release();
});

test("real Messages HTTP commits only delivered state, retains partial-output provenance and releases failures", async t => {
  const key = "a".repeat(64), f = await fixture(t);let scenario = "failure";
  const message = { type: "message", id: "msg_test", model: "source-two", content: [{ type: "text", text: "ALPHA" }], stop_reason: "end_turn" };
  const server = await startClaudeGateway({ port: 0, apiKey: key, record() {},
    validateConversation: async value => (await f.prepare(value.model, value)),
    provider: { id: "m365", models: () => [], client: { messages: async () => {
      if (scenario === "failure") return Response.json({ error: "synthetic" }, { status: 503 });
      if (scenario === "empty") return Response.json({ ...message, content: [] });
      if (scenario === "json") return Response.json(message);
      const events = [{ type: "message_start", message: { ...message, content: [] } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        ...(scenario === "partial" ? [{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "private-state" } }] : []),
        { type: "error", error: { type: "api_error", message: "synthetic" } }];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    } } } });
  t.after(() => server.close());
  const request = async (stream = false) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ ...body(), model: "source-two", stream }) });
    await response.text();return response.status;
  };
  assert.equal(await request(), 503);assert.equal(fs.existsSync(f.file), false);
  scenario = "empty";assert.equal(await request(), 200);assert.equal(fs.existsSync(f.file), false);
  scenario = "prelude";assert.equal(await request(true), 200);assert.equal(fs.existsSync(f.file), false);
  scenario = "partial";assert.equal(await request(true), 200);assert(fs.existsSync(f.file));
  f.restart();scenario = "json";assert.equal(await request(), 200);
});

test('contended conversation admission keeps timers moving and cancellation preserves ownership', async t => {
  const { accessSettingsPath } = await import('../src/access-settings.mjs');
  const f = await fixture(t), file = path.join(path.dirname(accessSettingsPath(f.options)), 'conversation-sources.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file + '.lock', JSON.stringify({ pid: process.pid, owner: 'holder', created_at: new Date().toISOString() }));
  const guard = createConversationSourceGuard(f.options), signal = new AbortController();let finished = false;
  const pending = guard('codex', 'source-new', { input: 'new input' }, { session_id: 'new-session' }, 'a'.repeat(64), undefined, signal.signal);
  const rejected = assert.rejects(pending, { name: 'AbortError' });pending.finally(() => { finished = true; }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 20));assert.equal(finished, false);
  signal.abort();await rejected;assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.unlinkSync(file + '.lock');await guard('codex', 'source-new', { input: 'new input' }, { session_id: 'new-session' }, 'a'.repeat(64));
});

test("stripping a thinking-only assistant turn merges adjacent user turns", async t => {
  const f = await fixture(t);
  const input = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      user("Remember PRIVATE-ALPHA"),
      { role: "assistant", content: [{ type: "thinking", thinking: "ONLY-THOUGHT", signature: "SIG" }] },
      user("Continue"),
    ],
  };
  const plan = await f.prepare("source-two", input);
  assert.equal(input.messages.length, 1);
  assert.equal(input.messages[0].role, "user");
  assert.deepEqual(input.messages[0].content, [
    { type: "text", text: "Remember PRIVATE-ALPHA" },
    { type: "text", text: "Continue" },
  ]);
  await plan.commit();
  plan.release();
});

test("same-source compaction mid-tool-loop succeeds when trailing tool_use IDs are owner-proven, across restarts and user text merge", async t => {
  const f = await fixture(t), original = body();
  const initial = await f.prepare("source-two", structuredClone(original));
  await initial.commit();
  await initial.noteToolCalls(["toolu_owned_1", "toolu_owned_2"]);
  initial.release();

  // Verify tool proof file exists and never stores plaintext tool IDs or source names.
  const toolFile = path.join(path.dirname(f.file), "conversation-transfer-tools.json");
  assert.equal(fs.existsSync(toolFile), true);
  const savedTools = fs.readFileSync(toolFile, "utf8");
  assert.doesNotMatch(savedTools, /toolu_owned_1|toolu_owned_2|source-two/);
  // Existing conversation-transfers.json schema remains unchanged for rollback safety.
  for (const record of Object.values(JSON.parse(fs.readFileSync(f.file, "utf8")).records)) {
    assert.deepEqual(Object.keys(record).sort(), ["count", "owner", "prefix"]);
  }

  // Restart CCDX, then simulate Claude auto-compaction replacing prefix with a compact summary
  // while preserving the current active tool turn (redacted_thinking + tool_use + tool_result + merged user text).
  f.restart();
  const compacted = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      user("Compact summary of prior turns"),
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-encrypted-reasoning" },
          { type: "tool_use", id: "toolu_owned_1", name: "read", input: { path: "a" } },
          { type: "tool_use", id: "toolu_owned_2", name: "read", input: { path: "b" } },
        ],
      },
      user([
        { type: "tool_result", tool_use_id: "toolu_owned_1", content: "A" },
        { type: "tool_result", tool_use_id: "toolu_owned_2", content: "B" },
        { type: "text", text: "Continue with the summary." },
      ]),
    ],
  };
  const resumed = await f.prepare("source-two", compacted);
  assert.equal(compacted.messages[1].content[0].type, "redacted_thinking");
  assert.equal(compacted.messages[1].content[0].data, "own-encrypted-reasoning");
  await resumed.commit();
  resumed.release();

  // Subsequent tool continuation on the compacted history matches the new checkpoint prefix directly.
  const followUp = structuredClone(compacted);
  followUp.messages.push(
    { role: "assistant", content: [{ type: "thinking", thinking: "next", signature: "sig-2" }, { type: "tool_use", id: "toolu_next", name: "read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "toolu_next", content: "C" }]),
  );
  const continued = await f.prepare("source-two", followUp);
  assert.equal(followUp.messages[1].content[0].data, "own-encrypted-reasoning");
  assert.equal(followUp.messages[3].content[0].signature, "sig-2");
  await continued.commit();
  continued.release();

  // Cross-source switch during the same active tool turn is still rejected.
  await assert.rejects(
    async () => f.prepare("source-one", structuredClone(compacted)),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "source_changed_active_tool_turn",
  );
});

test("same-source microcompaction strips earlier thinking while preserving a proven multi-step active tool loop, and rejects unproven calls", async t => {
  const f = await fixture(t), original = body();
  const first = await f.prepare("source-two", structuredClone(original));
  await first.commit();
  await first.noteToolCalls(["step_1", "step_2"]);
  first.release();

  const microCompacted = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      user("Remember PRIVATE-ALPHA [cleared]"),
      { role: "assistant", content: [{ type: "thinking", thinking: "OLD-THOUGHT", signature: "OLD-SIG" }, { type: "text", text: "ALPHA" }] },
      user("Start task"),
      { role: "assistant", content: [{ type: "thinking", thinking: "STEP-1", signature: "SIG-1" }, { type: "tool_use", id: "step_1", name: "read", input: {} }] },
      user([{ type: "tool_result", tool_use_id: "step_1", content: "R1" }]),
      { role: "assistant", content: [{ type: "thinking", thinking: "STEP-2", signature: "SIG-2" }, { type: "tool_use", id: "step_2", name: "read", input: {} }] },
      user([{ type: "tool_result", tool_use_id: "step_2", content: "R2" }]),
    ],
  };
  const plan = await f.prepare("source-two", microCompacted);
  assert.deepEqual(microCompacted.messages[1].content, [{ type: "text", text: "ALPHA" }], "earlier foreign thinking must still be stripped");
  assert.equal(microCompacted.messages[3].content[0].signature, "SIG-1");
  assert.equal(microCompacted.messages[5].content[0].signature, "SIG-2");
  await plan.commit();
  plan.release();

  // Mixing in an unproven tool_use ID after a prefix edit is still rejected.
  const tampered = structuredClone(microCompacted);
  tampered.messages[0] = user("Mutated again");
  tampered.messages[5].content[1].id = "unproven_call";
  tampered.messages[6].content[0].tool_use_id = "unproven_call";
  await assert.rejects(
    async () => f.prepare("source-two", tampered),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn",
  );
});

test("owner switch invalidates prior owner tool proofs across round-trips", async t => {
  const f = await fixture(t), original = body();
  const toTwo = await f.prepare("source-two", structuredClone(original));
  await toTwo.commit();
  await toTwo.noteToolCalls(["old_epoch_call"]);
  toTwo.release();

  const backToOne = await f.prepare("source-one", structuredClone(original));
  await backToOne.commit();
  backToOne.release();

  const returnToTwo = await f.prepare("source-two", structuredClone(original));
  await returnToTwo.commit();
  returnToTwo.release();

  f.restart();
  const compacted = {
    model: "model-two",
    messages: [
      user("Compact summary"),
      { role: "assistant", content: [{ type: "tool_use", id: "old_epoch_call", name: "read", input: {} }] },
      user([{ type: "tool_result", tool_use_id: "old_epoch_call", content: "stale" }]),
    ],
  };
  await assert.rejects(
    async () => f.prepare("source-two", compacted),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn",
  );
});

test("history transfer accepts Copilot WebSearch blocks with empty encrypted_content and rejects opaque encrypted_content", async t => {
  const f = await fixture(t);
  const copilotWebSearch = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      user("Search the web"),
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "ccdx" } },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_1",
            content: [{ type: "web_search_result", title: "Example", url: "https://example.com", encrypted_content: "", page_age: null }],
          },
          { type: "text", text: "Found it." },
        ],
      },
      user("Follow up"),
    ],
  };
  const plan = await f.prepare("source-two", structuredClone(copilotWebSearch));
  await plan.commit();
  plan.release();

  const opaqueWebSearch = structuredClone(copilotWebSearch);
  opaqueWebSearch.messages[1].content[1].content[0].encrypted_content = "opaque-anthropic-ciphertext";
  await assert.rejects(
    async () => f.prepare("source-one", opaqueWebSearch),
    { code: "ccdx_history_transfer_rebuild_required" },
  );
});

test("Claude gateway records streamed tool_use IDs after redacted_thinking and marks deterministic transfer 409 non-retryable", async t => {
  const key = "b".repeat(64), f = await fixture(t);
  let turnNumber = 0;
  const server = await startClaudeGateway({
    port: 0,
    apiKey: key,
    record() {},
    validateConversation: async value => f.prepare(value.model, value),
    provider: {
      id: "m365",
      models: () => [],
      client: {
        messages: async () => {
          turnNumber += 1;
          if (turnNumber === 1) {
            const events = [
              { type: "message_start", message: { type: "message", id: "msg_1", model: "source-two", content: [] } },
              { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "own-thinking" } },
              { type: "content_block_stop", index: 0 },
              { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_stream_1", name: "read", input: {} } },
              { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
              { type: "content_block_stop", index: 1 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
              { type: "message_stop" },
            ];
            return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return Response.json({
            type: "message",
            id: "msg_2",
            model: "source-two",
            content: [{ type: "text", text: "Compacted turn succeeded" }],
            stop_reason: "end_turn",
          });
        },
      },
    },
  });
  t.after(() => server.close());

  const post = payload => fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  // Turn 1: transfers to source-two and streams redacted_thinking followed by tool_use.
  const firstRes = await post({ ...body(), model: "source-two", stream: true });
  assert.equal(firstRes.status, 200);
  await firstRes.text();

  // Turn 2: simulates auto-compaction mid-tool-loop after restart; must succeed (200) instead of 409 deadlock.
  f.restart();
  const compactedRes = await post({
    model: "source-two",
    max_tokens: 32,
    messages: [
      user("Auto-compact summary"),
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-thinking" },
          { type: "tool_use", id: "toolu_stream_1", name: "read", input: {} },
        ],
      },
      user([{ type: "tool_result", tool_use_id: "toolu_stream_1", content: "ok" }]),
    ],
  });
  assert.equal(compactedRes.status, 200);
  await compactedRes.text();

  // Deterministic 409 transfer rejection must set x-should-retry: false to prevent retry storms.
  const rejectedRes = await post({
    model: "source-one",
    max_tokens: 32,
    messages: [
      user("Auto-compact summary"),
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_stream_1", name: "read", input: {} }] },
      user([{ type: "tool_result", tool_use_id: "toolu_stream_1", content: "ok" }]),
    ],
  });
  assert.equal(rejectedRes.status, 409);
  assert.equal(rejectedRes.headers.get("x-should-retry"), "false");
  await rejectedRes.text();
});

test("conversation-transfer-tools.json enforces 512 KiB write cap by evicting oldest sessions and survives restart and subsequent writes", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-messages-tools-cap-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const toolFile = path.join(path.dirname(messagesTransferPath(options)), "conversation-transfer-tools.json");
  const ownerOne = "1".repeat(64), ownerTwo = "2".repeat(64);
  const keyFor = index => index.toString(16).padStart(64, "0");
  const idsFor = index => Array.from({ length: 64 }, (_, i) => `toolu_${index}_${i}`);

  let transfer = createMessagesHistoryTransfer(options);
  async function recordSession(index) {
    const key = keyFor(index);
    const plan = await transfer.prepare({
      key,
      owner: ownerTwo,
      previousOwner: ownerOne,
      profile: "source-two",
      body: structuredClone(body()),
    });
    await plan.commit();
    await plan.noteToolCalls(idsFor(index));
    plan.release();
  }

  // Record 120 sessions x 64 tool calls each (~533 KiB unbounded -> must evict oldest to stay <= 512 KiB).
  for (let i = 0; i < 120; i++) await recordSession(i);

  const bytesAfter120 = fs.statSync(toolFile).size;
  assert.ok(bytesAfter120 <= 512 * 1024, `tool file (${bytesAfter120} bytes) must not exceed 512 KiB read limit`);
  const parsed120 = JSON.parse(fs.readFileSync(toolFile, "utf8"));
  assert.equal(Object.hasOwn(parsed120.records, keyFor(0)), false, "oldest session must be evicted when exceeding byte limit");
  assert.equal(Object.hasOwn(parsed120.records, keyFor(119)), true, "newest session must be retained");
  const retainedBeforeNextWrite = Object.keys(parsed120.records).length;
  assert.ok(retainedBeforeNextWrite >= 110 && retainedBeforeNextWrite < 120, `expected bounded retained sessions, got ${retainedBeforeNextWrite}`);

  // Restart with a fresh instance: retained session must recover same-owner compaction; evicted session must fail closed.
  transfer = createMessagesHistoryTransfer(options);
  const compactedFor = index => ({
    model: "model-two",
    max_tokens: 32,
    messages: [
      user("Auto-compact summary"),
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-thinking" },
          { type: "tool_use", id: `toolu_${index}_63`, name: "read", input: {} },
        ],
      },
      user([{ type: "tool_result", tool_use_id: `toolu_${index}_63`, content: "ok" }]),
    ],
  });

  const retainedBody = compactedFor(119);
  const resumed = await transfer.prepare({ key: keyFor(119), owner: ownerTwo, profile: "source-two", body: retainedBody });
  assert.equal(retainedBody.messages[1].content[0].type, "redacted_thinking");
  resumed.release();

  await assert.rejects(
    () => transfer.prepare({ key: keyFor(0), owner: ownerTwo, profile: "source-two", body: compactedFor(0) }),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn",
  );

  // Next write must merge with retained records (NOT wipe them via an empty fallback read).
  await recordSession(120);
  const bytesAfter121 = fs.statSync(toolFile).size;
  assert.ok(bytesAfter121 <= 512 * 1024, `tool file (${bytesAfter121} bytes) must remain <= 512 KiB after next write`);
  const parsed121 = JSON.parse(fs.readFileSync(toolFile, "utf8"));
  assert.equal(Object.hasOwn(parsed121.records, keyFor(119)), true, "previously retained session must survive subsequent writes");
  assert.equal(Object.hasOwn(parsed121.records, keyFor(120)), true, "newly written session must be present");
  assert.ok(Object.keys(parsed121.records).length >= 110, "subsequent write must not wipe retained sessions");

  // Confirm both previously retained and newly written sessions recover after another restart.
  transfer = createMessagesHistoryTransfer(options);
  for (const idx of [119, 120]) {
    const plan = await transfer.prepare({ key: keyFor(idx), owner: ownerTwo, profile: "source-two", body: compactedFor(idx) });
    plan.release();
  }
});

test("same-source 2-message compacted active tool turn tail recovers cleanly across multi-step loops while rejecting cross-owner and unproven calls", async t => {
  const f = await fixture(t), original = body();
  const initial = await f.prepare("source-two", structuredClone(original));
  await initial.commit({ tool: true });
  await initial.noteToolCalls(["toolu_tail_1"]);
  initial.release();

  f.restart();
  const compactedTwoMsg = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-encrypted-tail-1" },
          { type: "tool_use", id: "toolu_tail_1", name: "read", input: { path: "a" } },
        ],
      },
      user([{ type: "tool_result", tool_use_id: "toolu_tail_1", content: "A" }]),
    ],
  };

  // Cross-owner switch on the exact same 2-message compacted active tool turn is strictly rejected.
  await assert.rejects(
    async () => f.prepare("source-one", structuredClone(compactedTwoMsg)),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "source_changed_active_tool_turn",
  );

  // Same owner recovers the 2-message compacted tail cleanly without 409 and keeps its thinking block.
  const resumed = await f.prepare("source-two", compactedTwoMsg);
  assert.equal(compactedTwoMsg.messages[0].content[0].type, "redacted_thinking");
  assert.equal(compactedTwoMsg.messages[0].content[0].data, "own-encrypted-tail-1");
  await resumed.commit({ tool: true });
  await resumed.noteToolCalls(["toolu_tail_2"]);
  resumed.release();

  // Multi-step 4-message compacted tail (still starting at assistant tool_use) also recovers and keeps all own thinking.
  const compactedFourMsg = structuredClone(compactedTwoMsg);
  compactedFourMsg.messages.push(
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step 2", signature: "own-sig-2" },
        { type: "tool_use", id: "toolu_tail_2", name: "read", input: { path: "b" } },
      ],
    },
    user([{ type: "tool_result", tool_use_id: "toolu_tail_2", content: "B" }]),
  );
  const stepTwo = await f.prepare("source-two", compactedFourMsg);
  assert.equal(compactedFourMsg.messages[0].content[0].data, "own-encrypted-tail-1");
  assert.equal(compactedFourMsg.messages[2].content[0].signature, "own-sig-2");
  await stepTwo.commit({ tool: false });
  stepTwo.release();

  // Unproven tool call on a 2-message compacted tail for the same owner is rejected.
  const unprovenTwoMsg = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_unproven", name: "read", input: {} }] },
      user([{ type: "tool_result", tool_use_id: "toolu_unproven", content: "forged" }]),
    ],
  };
  await assert.rejects(
    async () => f.prepare("source-two", unprovenTwoMsg),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn",
  );

  // Partial tool_result missing one of two proven parallel tool_use IDs is rejected as tool_call_pending.
  const partialResults = {
    model: "model-two",
    max_tokens: 32,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_tail_1", name: "read", input: {} },
          { type: "tool_use", id: "toolu_tail_2", name: "read", input: {} },
        ],
      },
      user([{ type: "tool_result", tool_use_id: "toolu_tail_1", content: "only-one" }]),
    ],
  };
  await assert.rejects(
    async () => f.prepare("source-two", partialResults),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_tool_call_pending",
  );

  // Once the tool loop completes with a normal text turn, the post-compaction checkpoint persists cleanly.
  const completedOriginal = structuredClone(compactedFourMsg);
  completedOriginal.messages.push({ role: "assistant", content: [{ type: "text", text: "Done" }] }, user("Next question"));
  const settled = await f.prepare("source-two", structuredClone(completedOriginal));
  await settled.commit({ tool: false });
  settled.release();
  f.restart();
  const afterSettled = structuredClone(completedOriginal);
  afterSettled.messages.push(
    { role: "assistant", content: [{ type: "thinking", thinking: "fresh", signature: "fresh-sig" }, { type: "tool_use", id: "toolu_after", name: "read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "toolu_after", content: "C" }]),
  );
  const next = await f.prepare("source-two", afterSettled);
  assert.equal(afterSettled.messages.at(-2).content[0].signature, "fresh-sig");
  next.release();
});

test("first-turn tool proof recorded before any transfer entry enables later compacted same-owner recovery and invalidates across owner switches", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-messages-first-turn-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const transferFile = messagesTransferPath(options);
  const toolFile = path.join(path.dirname(transferFile), "conversation-transfer-tools.json");
  const headers = { "x-conversation-id": "brand-new-session" };
  const salt = "c".repeat(64);
  let guard, transfer;
  const restart = () => {
    guard = createConversationSourceGuard(options);
    transfer = createMessagesHistoryTransfer(options);
  };
  restart();
  const prepare = (profile, value) => guard("claude_app", profile, value, headers, salt, {
    profiles: ["source-one", "source-two"],
    prepare: input => transfer.prepare(input),
  });

  // Brand-new conversation on source-one: no entry in conversation-transfers.json exists yet.
  const firstTurn = await prepare("source-one", { model: "one", max_tokens: 32, messages: [user("Start work")] });
  assert.equal(firstTurn.handled, false);
  await firstTurn.commit({ tool: true });
  const recorded = await firstTurn.noteToolCalls(["toolu_first_turn"]);
  firstTurn.release();

  assert.equal(recorded, true, "first turn without an existing transfer entry must record tool proof");
  assert.equal(fs.existsSync(transferFile), false, "single-source first turn must not spuriously create conversation-transfers.json");
  assert.equal(fs.existsSync(toolFile), true, "conversation-transfer-tools.json must be written for first-turn tool calls");
  const toolPayload = fs.readFileSync(toolFile, "utf8");
  assert.doesNotMatch(toolPayload, /toolu_first_turn|source-one|brand-new-session/);

  // Cross-owner attempt with that active tool turn is still strictly rejected.
  const compactedTwoMsg = {
    model: "one",
    max_tokens: 32,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-first-turn" },
          { type: "tool_use", id: "toolu_first_turn", name: "read", input: {} },
        ],
      },
      user([{ type: "tool_result", tool_use_id: "toolu_first_turn", content: "ok" }]),
    ],
  };
  await assert.rejects(
    async () => prepare("source-two", structuredClone(compactedTwoMsg)),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "source_changed_active_tool_turn",
  );

  // Even if a same-owner checkpoint entry now exists in conversation-transfers.json with a different prefix,
  // the first-turn tool proof recorded before entry existed allows compacted same-owner recovery after restart.
  const parsedTools = JSON.parse(toolPayload);
  const [sessionKey, toolRecord] = Object.entries(parsedTools.records)[0];
  fs.writeFileSync(
    transferFile,
    JSON.stringify({ version: 1, records: { [sessionKey]: { owner: toolRecord.owner, count: 1, prefix: "d".repeat(64) } } }) + "\n",
  );
  restart();

  const resumedTwo = await prepare("source-one", structuredClone(compactedTwoMsg));
  await resumedTwo.commit({ tool: false });
  resumedTwo.release();

  const compactedThreeMsg = {
    model: "one",
    max_tokens: 32,
    messages: [
      user("Auto-compact summary"),
      ...structuredClone(compactedTwoMsg.messages),
    ],
  };
  const resumedThree = await prepare("source-one", compactedThreeMsg);
  assert.equal(compactedThreeMsg.messages[1].content[0].data, "own-first-turn");
  await resumedThree.commit({ tool: false });
  resumedThree.release();

  // Security check: switching from source-one (with pre-entry tool proof) to source-two on a non-tool turn
  // must clear source-one's first-turn proof so it cannot be replayed after switching back to source-one.
  fs.rmSync(transferFile, { force: true });
  fs.rmSync(path.join(path.dirname(transferFile), "conversation-prefixes.json"), { force: true });
  restart();
  const switchToTwo = await prepare("source-two", body());
  await switchToTwo.commit({ tool: false });
  switchToTwo.release();
  const switchBackToOne = await prepare("source-one", body());
  await switchBackToOne.commit({ tool: false });
  switchBackToOne.release();
  restart();
  await assert.rejects(
    async () => prepare("source-one", structuredClone(compactedTwoMsg)),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "prefix_changed_active_tool_turn",
  );
});

test("switching before a first prompt records tool proof and recovers from an immediate 2-message compacted tail", async t => {
  const f = await fixture(t), input = { model: "two", max_tokens: 32, messages: [user("Initial prompt")] };
  const first = await f.prepare("source-two", input);
  await first.commit({ tool: true });
  assert.equal(await first.noteToolCalls(["toolu_switch_first"]), true);
  first.release();

  f.restart();
  const compacted = {
    model: "two",
    max_tokens: 32,
    messages: [
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "own-first" },
          { type: "tool_use", id: "toolu_switch_first", name: "read", input: {} },
        ],
      },
      user([{ type: "tool_result", tool_use_id: "toolu_switch_first", content: "ok" }]),
    ],
  };
  const resumed = await f.prepare("source-two", compacted);
  assert.equal(compacted.messages[0].content[0].data, "own-first");
  resumed.release();

  await assert.rejects(
    async () => f.prepare("source-one", structuredClone(compacted)),
    error => error.statusCode === 409 && error.jsonBody?.error?.reason === "source_changed_active_tool_turn",
  );
});

test("conversation-transfers.json 1024-entry cap protects active and pending tool turns over older idle entries and falls back to oldest when all are active", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-messages-transfers-cap-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const transferFile = messagesTransferPath(options);
  const canonicalFile = path.join(path.dirname(transferFile), "conversation-prefixes.json");
  const toolFile = path.join(path.dirname(transferFile), "conversation-transfer-tools.json");
  const ownerOne = "1".repeat(64), ownerTwo = "2".repeat(64);
  const keyFor = index => index.toString(16).padStart(64, "0");

  let transfer = createMessagesHistoryTransfer(options);

  // Entry 0: pending tool turn (released after noteToolCalls, waiting on client tool_result).
  const pendingPlan = await transfer.prepare({
    key: keyFor(0),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await pendingPlan.commit({ tool: true });
  await pendingPlan.noteToolCalls(["toolu_cap_pending"]);
  pendingPlan.release();

  // Entry 1: in-flight active lease (not released yet).
  const activePlan = await transfer.prepare({
    key: keyFor(1),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await activePlan.commit({ tool: false });

  // Fill remaining slots (entries 2..1023) with idle entries so the store is at the 1024 cap.
  const rawDisk = JSON.parse(fs.readFileSync(transferFile, "utf8"));
  const canonicalDisk = JSON.parse(fs.readFileSync(canonicalFile, "utf8"));
  const templateRaw = rawDisk.records[keyFor(0)];
  const templateCanonical = canonicalDisk.records[keyFor(0)];
  for (let i = 2; i < 1024; i++) {
    rawDisk.records[keyFor(i)] = { ...templateRaw };
    canonicalDisk.records[keyFor(i)] = { ...templateCanonical };
  }
  fs.writeFileSync(transferFile, JSON.stringify(rawDisk) + "\n");
  fs.writeFileSync(canonicalFile, JSON.stringify(canonicalDisk) + "\n");

  // Entry 1024 triggers eviction at the 1024 cap: must evict oldest idle entry (2), NOT active (1) or pending tool turn (0).
  const overflow1 = await transfer.prepare({
    key: keyFor(1024),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await overflow1.commit({ tool: false });
  overflow1.release();

  const afterOverflow1 = JSON.parse(fs.readFileSync(transferFile, "utf8"));
  const canonicalAfterOverflow1 = JSON.parse(fs.readFileSync(canonicalFile, "utf8"));
  assert.equal(Object.keys(afterOverflow1.records).length, 1024);
  assert.equal(Object.keys(canonicalAfterOverflow1.records).length, 1024);
  assert.equal(Object.hasOwn(afterOverflow1.records, keyFor(0)), true, "pending tool turn entry must be protected from eviction");
  assert.equal(Object.hasOwn(afterOverflow1.records, keyFor(1)), true, "in-flight active entry must be protected from eviction");
  assert.equal(Object.hasOwn(afterOverflow1.records, keyFor(2)), false, "oldest idle entry must be evicted first");
  assert.equal(Object.hasOwn(afterOverflow1.records, keyFor(1024)), true, "newly saved entry must be retained");

  activePlan.release();

  // After restart, in-memory state is cleared, yet persisted tool proofs still protect entry 0 over now-idle entry 1.
  transfer = createMessagesHistoryTransfer(options);
  const overflow2 = await transfer.prepare({
    key: keyFor(1025),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await overflow2.commit({ tool: false });
  overflow2.release();

  const afterOverflow2 = JSON.parse(fs.readFileSync(transferFile, "utf8"));
  assert.equal(Object.keys(afterOverflow2.records).length, 1024);
  assert.equal(Object.hasOwn(afterOverflow2.records, keyFor(0)), true, "entry with persisted tool proofs must survive cap eviction across restart");
  assert.equal(Object.hasOwn(afterOverflow2.records, keyFor(1)), false, "released non-tool entry becomes oldest idle and is evicted");
  assert.equal(Object.hasOwn(afterOverflow2.records, keyFor(1025)), true);

  // Protected entry 0 still recovers its compacted 2-message active tool turn cleanly without 409.
  const recovered = await transfer.prepare({
    key: keyFor(0),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: {
      model: "model-two",
      max_tokens: 32,
      messages: [
        { role: "assistant", content: [{ type: "redacted_thinking", data: "own-cap" }, { type: "tool_use", id: "toolu_cap_pending", name: "read", input: {} }] },
        user([{ type: "tool_result", tool_use_id: "toolu_cap_pending", content: "ok" }]),
      ],
    },
  });
  recovered.release();

  // Fallback check: when every entry at the 1024 cap has persisted tool proofs, oldest entry is evicted to enforce cap.
  const allActiveRaw = { version: 1, records: {} };
  const allActiveCanonical = { version: 1, records: {} };
  const allActiveTools = { version: 1, records: {} };
  const proofHash = JSON.parse(fs.readFileSync(toolFile, "utf8")).records[keyFor(0)].tools[0];
  for (let i = 0; i < 1024; i++) {
    allActiveRaw.records[keyFor(i)] = { ...templateRaw };
    allActiveCanonical.records[keyFor(i)] = { ...templateCanonical };
    allActiveTools.records[keyFor(i)] = { owner: ownerTwo, tools: [proofHash] };
  }
  fs.writeFileSync(transferFile, JSON.stringify(allActiveRaw) + "\n");
  fs.writeFileSync(canonicalFile, JSON.stringify(allActiveCanonical) + "\n");
  fs.writeFileSync(toolFile, JSON.stringify(allActiveTools) + "\n");
  transfer = createMessagesHistoryTransfer(options);

  const overflowAllActive = await transfer.prepare({
    key: keyFor(1024),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await overflowAllActive.commit({ tool: false });
  overflowAllActive.release();

  const afterAllActive = JSON.parse(fs.readFileSync(transferFile, "utf8"));
  assert.equal(Object.keys(afterAllActive.records).length, 1024);
  assert.equal(Object.hasOwn(afterAllActive.records, keyFor(0)), false, "fallback must evict oldest entry when every entry is active");
  assert.equal(Object.hasOwn(afterAllActive.records, keyFor(1024)), true);
});

test("conversation-transfer-tools.json 512 KiB cap protects sessions with pending tool turns over older idle sessions", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-messages-tools-active-cap-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const toolFile = path.join(path.dirname(messagesTransferPath(options)), "conversation-transfer-tools.json");
  const ownerOne = "1".repeat(64), ownerTwo = "2".repeat(64);
  const keyFor = index => index.toString(16).padStart(64, "0");
  const idsFor = index => Array.from({ length: 64 }, (_, i) => `toolu_active_${index}_${i}`);

  const transfer = createMessagesHistoryTransfer(options);

  // Record session 0 as the oldest session and leave it in a pending tool turn.
  const oldestActive = await transfer.prepare({
    key: keyFor(0),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await oldestActive.commit({ tool: true });
  await oldestActive.noteToolCalls(idsFor(0));
  oldestActive.release();

  // Populate 116 idle historical tool-proof sessions after session 0 (~520 KiB total on disk).
  const diskTools = JSON.parse(fs.readFileSync(toolFile, "utf8"));
  const sampleHashes = diskTools.records[keyFor(0)].tools;
  for (let i = 1; i <= 116; i++) {
    diskTools.records[keyFor(i)] = { owner: ownerTwo, tools: [...sampleHashes] };
  }
  fs.writeFileSync(toolFile, JSON.stringify(diskTools) + "\n");

  // Writing sessions 117..119 pushes past the 512 KiB cap (~533 KiB unbounded):
  // oldest idle sessions (1, 2, ...) must be evicted while pending session 0 survives.
  for (const idx of [117, 118, 119]) {
    const plan = await transfer.prepare({
      key: keyFor(idx),
      owner: ownerTwo,
      previousOwner: ownerOne,
      profile: "source-two",
      body: structuredClone(body()),
    });
    await plan.commit({ tool: true });
    await plan.noteToolCalls(idsFor(idx));
    plan.release();
  }

  assert.ok(fs.statSync(toolFile).size <= 512 * 1024, "tool file must stay within 512 KiB cap");
  const parsed = JSON.parse(fs.readFileSync(toolFile, "utf8"));
  assert.equal(Object.hasOwn(parsed.records, keyFor(0)), true, "oldest session with pending tool turn must be protected from byte-cap eviction");
  assert.equal(Object.hasOwn(parsed.records, keyFor(1)), false, "oldest idle session must be evicted instead of active pending session");
  assert.equal(Object.hasOwn(parsed.records, keyFor(119)), true, "newest session must be retained");

  // Once session 0 finishes its tool loop with a non-tool turn, it becomes idle and is evicted oldest-first on subsequent overflow.
  const finishZero = await transfer.prepare({
    key: keyFor(0),
    owner: ownerTwo,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await finishZero.commit({ tool: false });
  finishZero.release();

  const nextOverflow = await transfer.prepare({
    key: keyFor(120),
    owner: ownerTwo,
    previousOwner: ownerOne,
    profile: "source-two",
    body: structuredClone(body()),
  });
  await nextOverflow.commit({ tool: true });
  await nextOverflow.noteToolCalls(idsFor(120));
  nextOverflow.release();

  const parsedAfterIdle = JSON.parse(fs.readFileSync(toolFile, "utf8"));
  assert.equal(Object.hasOwn(parsedAfterIdle.records, keyFor(0)), false, "completed session becomes idle and is evicted oldest-first on next overflow");
  assert.equal(Object.hasOwn(parsedAfterIdle.records, keyFor(120)), true);
});

test("M365 and conversation source guards read UTF-8 BOM-prefixed ownership files cleanly", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ownership-bom-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {} };
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const headers = { "x-conversation-id": "bom-session-id" };
  const salt = "e".repeat(64);
  const sample = { model: "one", messages: [user("BOM ownership check")] };

  // 1. Seed conversation-sources.json, prepend UTF-8 BOM, then reload in a fresh guard.
  const sourceFile = path.join(path.dirname(messagesTransferPath(options)), "conversation-sources.json");
  await createConversationSourceGuard(options)("codex", "profile-alpha", sample, headers, salt);
  fs.writeFileSync(sourceFile, Buffer.concat([bom, fs.readFileSync(sourceFile)]));
  const reloadedSourceGuard = createConversationSourceGuard(options);
  await reloadedSourceGuard("codex", "profile-alpha", sample, headers, salt);
  await assert.rejects(
    async () => reloadedSourceGuard("codex", "profile-beta", sample, headers, salt),
    { code: "ccdx_conversation_source_changed" },
  );
  const brokenSource = Buffer.concat([bom, Buffer.from("{broken", "utf8")]);
  fs.writeFileSync(sourceFile, brokenSource);
  await assert.rejects(
    async () => createConversationSourceGuard(options)("codex", "profile-alpha", sample, headers, salt),
    { code: "ccdx_conversation_state_invalid" },
  );
  assert.deepEqual(fs.readFileSync(sourceFile), brokenSource);

  // 2. Seed M365 conversations.json, prepend UTF-8 BOM, then reload in a fresh guard.
  const accountOne = { id: "one", tenant: "tenant", login: "one@example.test", history_isolation: true };
  const accountTwo = { ...accountOne, id: "two" };
  await createM365ConversationGuard(options)(accountOne, sample, headers);
  const m365File = m365Paths(options).conversations;
  fs.writeFileSync(m365File, Buffer.concat([bom, fs.readFileSync(m365File)]));
  const reloadedM365Guard = createM365ConversationGuard(options);
  await reloadedM365Guard(accountOne, sample, headers);
  await assert.rejects(
    async () => reloadedM365Guard(accountTwo, sample, headers),
    { code: "m365_account_changed" },
  );
  const brokenM365 = Buffer.concat([bom, Buffer.from("{broken", "utf8")]);
  fs.writeFileSync(m365File, brokenM365);
  await assert.rejects(
    async () => createM365ConversationGuard(options)(accountOne, sample, headers),
    { code: "m365_config_invalid" },
  );
  assert.deepEqual(fs.readFileSync(m365File), brokenM365);
});
