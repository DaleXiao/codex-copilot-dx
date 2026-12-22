import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalGeminiModelId,
  copilotClaudeProtocol,
  isEquivalentGeminiModelId,
  isGemini4OrLaterModelId,
  modelSupportsChatCompletions,
  responsesModelIdsFromCopilotModels,
} from "../src/models.mjs";
import { adaptGeminiThinkingBudget } from "../src/gemini-compat.mjs";
import { gemini4SmallOutputEffort } from "../src/antigravity-chat-bridge.mjs";
import { compatibleOpaqueReasoningModel } from "../src/antigravity-opaque-reasoning.mjs";
import {
  classifyUpstreamError,
  isAnthropicAdaptiveThinkingRequiredError,
  isAnthropicThinkingBindingMismatchError,
} from "../src/safe-upstream-error.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { readCompactionSummary } from "../src/context-compaction-wire.mjs";
import {
  createContextCompactionService,
  expandGatewayCompaction,
} from "../src/context-compaction.mjs";
import { copilotResponsesMessages } from "../src/copilot-messages-responses.mjs";

test("Gemini 4 / Helium alias classification, thinking adaptation, small output effort, and opaque reasoning compatibility", () => {
  for (const id of [
    "gemini-helium",
    "gemini-helium-preview",
    "models/gemini-helium",
    "gemini-4-helium",
    "gemini-4-pro",
    "gemini-5-pro",
    "gemini-10-flash",
  ]) {
    assert.equal(isGemini4OrLaterModelId(id), true, `expected Gemini 4+: ${id}`);
  }
  for (const id of ["gemini-3.1-pro", "gemini-2.5-flash", "gemini-heliumx", "gpt-6.2-sol", ""]) {
    assert.equal(isGemini4OrLaterModelId(id), false, `expected non-Gemini 4+: ${id}`);
  }

  assert.equal(canonicalGeminiModelId("gemini-helium"), "gemini-4-helium");
  assert.equal(canonicalGeminiModelId("models/gemini-helium"), "gemini-4-helium");
  assert.equal(canonicalGeminiModelId("gemini-helium-preview"), "gemini-4-helium-preview");
  assert.equal(isEquivalentGeminiModelId("gemini-helium", "gemini-4-helium"), true);
  assert.equal(isEquivalentGeminiModelId("models/gemini-helium", "gemini-4-helium"), true);
  assert.equal(isEquivalentGeminiModelId("gemini-helium-preview", "gemini-4-helium-preview"), true);
  assert.equal(isEquivalentGeminiModelId("gemini-helium", "gemini-4-pro"), false);

  const heliumPayload = {
    generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
  };
  const adapted = adaptGeminiThinkingBudget(heliumPayload, { modelId: "gemini-helium" });
  assert.notEqual(adapted, heliumPayload);
  assert.equal(adapted.generationConfig.thinkingConfig.thinkingBudget, undefined);
  assert.equal(adapted.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");

  const gemini3Payload = {
    generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
  };
  assert.equal(adaptGeminiThinkingBudget(gemini3Payload, { modelId: "gemini-3.1-pro" }), gemini3Payload);

  assert.equal(gemini4SmallOutputEffort("gemini-helium", 512), "low");
  assert.equal(gemini4SmallOutputEffort("models/gemini-helium", 512), "low");
  assert.equal(gemini4SmallOutputEffort("gemini-4-helium", 512), "low");
  assert.equal(gemini4SmallOutputEffort("gemini-3.1-pro", 512), undefined);

  // Strict alias equivalence without family widening.
  assert.equal(compatibleOpaqueReasoningModel("gemini-helium", "gemini-4-helium", false), true);
  assert.equal(compatibleOpaqueReasoningModel("ccdx-copilot-gemini-helium", "ccdx-copilot-gemini-4-helium", false), true);
  assert.equal(compatibleOpaqueReasoningModel("ccdx-copilot-gemini-helium", "gemini-4-helium", false), false);
  assert.equal(compatibleOpaqueReasoningModel("ccdx-copilot-gemini-3.1-pro", "gemini-3.1-pro", false), false);

  // Family matching includes Gemini 4 + Helium but does not widen across Gemini 5 / 40.
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-helium", true), true);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-40-experimental", true), false);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-5-pro", true), false);
});

test("catalog metadata routes microsoft-decision-1-1, kimi-k3.1-pro, and gemini-helium from supported_endpoints", () => {
  const catalog = {
    data: [
      { id: "microsoft-decision-1-1", supported_endpoints: ["/chat/completions", "/responses"] },
      { id: "kimi-k3.1-pro", supported_endpoints: ["/chat/completions"] },
      { id: "gemini-helium", supported_endpoints: ["/chat/completions"] },
      { id: "mai-1-preview", supported_endpoints: ["/responses"] },
    ],
  };

  assert.equal(copilotClaudeProtocol(catalog.data[0]), "chat");
  assert.equal(copilotClaudeProtocol(catalog.data[1]), "chat");
  assert.equal(copilotClaudeProtocol(catalog.data[2]), "chat");
  assert.equal(copilotClaudeProtocol(catalog.data[3]), "responses");
  assert.equal(modelSupportsChatCompletions(catalog.data[0]), true);
  assert.equal(modelSupportsChatCompletions(catalog.data[1]), true);
  assert.equal(modelSupportsChatCompletions(catalog.data[2]), true);
  assert.deepEqual(responsesModelIdsFromCopilotModels(catalog), ["microsoft-decision-1-1", "mai-1-preview"]);
});

test("Anthropic error predicates distinguish thinking binding mismatch from adaptive-thinking requirement", () => {
  const mismatchA = JSON.stringify({ error: { message: "Thinking block is bound to a different conversation." } });
  const mismatchB = JSON.stringify({ error: { message: "Invalid `signature` in `thinking` block" } });
  assert.equal(isAnthropicThinkingBindingMismatchError(400, mismatchA), true);
  assert.equal(isAnthropicThinkingBindingMismatchError(422, mismatchB), true);
  assert.equal(isAnthropicThinkingBindingMismatchError(500, mismatchA), false);
  assert.equal(classifyUpstreamError(JSON.parse(mismatchA), 400)?.code, "thinking_binding_mismatch");

  const adaptiveA = JSON.stringify({
    error: { message: "This model requires adaptive thinking; omit thinking or use thinking.type = 'adaptive'." },
  });
  const adaptiveB = JSON.stringify({
    error: { message: "Setting thinking.type = 'disabled' is not allowed on this model." },
  });
  const toolChoiceConflict = JSON.stringify({
    error: { message: "This model requires adaptive thinking; omit thinking or use auto tool_choice." },
  });
  assert.equal(isAnthropicAdaptiveThinkingRequiredError(400, adaptiveA), true);
  assert.equal(isAnthropicAdaptiveThinkingRequiredError(422, adaptiveB), true);
  assert.equal(isAnthropicAdaptiveThinkingRequiredError(400, mismatchA), false);
  assert.equal(isAnthropicAdaptiveThinkingRequiredError(400, toolChoiceConflict), false);
  assert.equal(isAnthropicAdaptiveThinkingRequiredError(500, adaptiveA), false);
});

function makeMessagesProvider(handler) {
  const ref = "sec_test";
  const secrets = { async get(key) { return key === ref ? "sk-synthetic-test" : null; } };
  return createApiProvider({
    config: {
      id: "api_anthropic",
      name: "Anthropic",
      enabled: true,
      base_url: "https://example.test/v1",
      endpoints: { messages: "https://example.test/v1/messages" },
      secret_ref: ref,
      auth_header: "bearer",
      models: [{ id: "claude-opus-4-7", protocols: ["messages"] }],
    },
    env: {},
    platform: "linux",
    secrets,
    networkFactory: async () => ({
      healthy: () => true,
      close() {},
      fetch: handler,
    }),
  });
}

test("API Messages provider retries once omitting thinking when thinking.type=disabled is rejected as requiring adaptive thinking", async (t) => {
  const seenBodies = [];
  const provider = makeMessagesProvider(async (_url, init) => {
    const parsed = JSON.parse(init.body);
    seenBodies.push(parsed);
    if (seenBodies.length === 1) {
      return new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "This model requires adaptive thinking; omit thinking or use thinking.type='adaptive'.",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return Response.json({
      id: "msg_ok",
      type: "message",
      role: "assistant",
      model: parsed.model,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
  t.after(() => provider.close());

  const res = await provider.client.messages({
    model: "claude-opus-4-7",
    max_tokens: 128,
    thinking: { type: "disabled" },
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(res.status, 200);
  assert.equal(seenBodies.length, 2);
  assert.deepEqual(seenBodies[0].thinking, { type: "disabled" });
  assert.equal("thinking" in seenBodies[1], false);
});

test("API Messages provider does not retry on thinking binding mismatch and emits X-Should-Retry: false", async (t) => {
  let calls = 0;
  const provider = makeMessagesProvider(async () => {
    calls++;
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Thinking block is bound to a different conversation.",
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  });
  t.after(() => provider.close());

  const res = await provider.client.messages({
    model: "claude-opus-4-7",
    max_tokens: 128,
    thinking: { type: "disabled" },
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(calls, 1);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("x-should-retry"), "false");
  const payload = await res.json();
  assert.equal(payload.error.type, "invalid_request_error");
  assert.equal(payload.error.upstream_code, "thinking_binding_mismatch");
});

test("API Messages provider does not retry adaptive-thinking error when thinking.type is enabled", async (t) => {
  let calls = 0;
  const provider = makeMessagesProvider(async () => {
    calls++;
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "This model requires adaptive thinking; omit thinking or use thinking.type='adaptive'.",
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  });
  t.after(() => provider.close());

  const res = await provider.client.messages({
    model: "claude-opus-4-7",
    max_tokens: 128,
    thinking: { type: "enabled", budget_tokens: 2048 },
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(calls, 1);
  assert.equal(res.status, 400);
});

test("readCompactionSummary and createContextCompactionService pass through native Responses compaction items", async () => {
  const nativeItem = {
    type: "compaction",
    id: "cmp_upstream_1",
    encrypted_content: "opaque-upstream-blob-xyz",
  };

  // JSON Responses reply with only a compaction item and no output_text.
  const jsonRes = Response.json({
    id: "resp_cmp_1",
    object: "response",
    status: "completed",
    output: [nativeItem],
    usage: { input_tokens: 120, output_tokens: 15 },
  });
  const parsedJson = await readCompactionSummary(jsonRes, "responses");
  assert.equal(parsedJson.text, "");
  assert.deepEqual(parsedJson.compactionItem, nativeItem);
  assert.equal(parsedJson.usage.input_tokens, 120);

  // SSE Responses reply compatibility path: empty terminal output retains streamed compaction item.
  const sseBody = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_cmp_2", status: "completed", output: [], usage: { input_tokens: 90, output_tokens: 10 } } })}\n\n`,
  ].join("");
  const sseRes = new Response(sseBody, { headers: { "content-type": "text/event-stream" } });
  const parsedSse = await readCompactionSummary(sseRes, "responses");
  assert.deepEqual(parsedSse.compactionItem, nativeItem);

  // Conflicting nonempty terminal output containing only final text discards any earlier streamed compaction item.
  const conflictSseBody = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_conflict",
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg_final",
            role: "assistant",
            content: [{ type: "output_text", text: "Authoritative final text summary" }],
          },
        ],
        usage: { input_tokens: 95, output_tokens: 12 },
      },
    })}\n\n`,
  ].join("");
  const conflictParsed = await readCompactionSummary(
    new Response(conflictSseBody, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.equal(conflictParsed.text, "Authoritative final text summary");
  assert.equal(conflictParsed.compactionItem, undefined);

  // Conflicting nonempty terminal output with invalid empty compaction item rejects instead of falling back to streamed item.
  const invalidConflictSse = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_invalid_conflict",
        status: "completed",
        output: [{ type: "compaction", id: "cmp_bad", encrypted_content: "" }],
      },
    })}\n\n`,
  ].join("");
  await assert.rejects(
    () => readCompactionSummary(new Response(invalidConflictSse, { headers: { "content-type": "text/event-stream" } }), "responses"),
    { code: "ccdx_compaction_result_invalid" },
  );

  // Terminal response containing only an empty assistant message scaffold preserves the streamed compaction item.
  const emptyScaffoldSse = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_empty_scaffold",
        status: "completed",
        output: [{ type: "message", id: "msg_empty", role: "assistant", content: [{ type: "output_text", text: "" }] }],
        usage: { input_tokens: 90, output_tokens: 10 },
      },
    })}\n\n`,
  ].join("");
  const emptyScaffoldParsed = await readCompactionSummary(
    new Response(emptyScaffoldSse, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.deepEqual(emptyScaffoldParsed.compactionItem, nativeItem);
  assert.equal(emptyScaffoldParsed.text, "");

  // Whitespace-only terminal scaffold preserves a streamed compaction item when no summary deltas arrived.
  const whitespaceScaffoldCompactionOnlySse = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_ws_scaffold_only",
        status: "completed",
        output: [{ type: "message", id: "msg_ws", role: "assistant", content: [{ type: "output_text", text: "  " }] }],
        usage: { input_tokens: 90, output_tokens: 10 },
      },
    })}\n\n`,
  ].join("");
  const whitespaceOnlyParsed = await readCompactionSummary(
    new Response(whitespaceScaffoldCompactionOnlySse, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.deepEqual(whitespaceOnlyParsed.compactionItem, nativeItem);
  assert.equal(whitespaceOnlyParsed.text, "");

  // Whitespace-only terminal scaffold must NOT wipe nonempty streamed summary deltas or keep an unconfirmed compaction item.
  const whitespaceScaffoldWithSummarySse = [
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Streamed summary survives whitespace scaffold" })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_ws_scaffold_summary",
        status: "completed",
        output: [{ type: "message", id: "msg_ws", role: "assistant", content: [{ type: "output_text", text: "  " }] }],
        usage: { input_tokens: 92, output_tokens: 11 },
      },
    })}\n\n`,
  ].join("");
  const whitespaceWithSummaryParsed = await readCompactionSummary(
    new Response(whitespaceScaffoldWithSummarySse, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.equal(whitespaceWithSummaryParsed.text, "Streamed summary survives whitespace scaffold");
  assert.equal(whitespaceWithSummaryParsed.compactionItem, undefined);

  // Empty terminal output with streamed text deltas prefers the text summary over a conflicting streamed compaction item.
  const deltaConflictSse = [
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Streamed text summary" })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_cmp_delta_conflict", status: "completed", output: [] } })}\n\n`,
  ].join("");
  const deltaConflictParsed = await readCompactionSummary(
    new Response(deltaConflictSse, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.equal(deltaConflictParsed.text, "Streamed text summary");
  assert.equal(deltaConflictParsed.compactionItem, undefined);

  // Late output_item.done / delta / duplicate completed frames after the first completed frame are ignored.
  const lateAfterCompleteSse = [
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_first_complete",
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg_first",
            role: "assistant",
            content: [{ type: "output_text", text: "First completed final text summary" }],
          },
        ],
        usage: { input_tokens: 80, output_tokens: 14 },
      },
    })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: nativeItem })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: " trailing junk" })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_cmp_late_duplicate",
        status: "completed",
        output: [nativeItem],
        usage: { input_tokens: 999, output_tokens: 999 },
      },
    })}\n\n`,
  ].join("");
  const lateParsed = await readCompactionSummary(
    new Response(lateAfterCompleteSse, { headers: { "content-type": "text/event-stream" } }),
    "responses",
  );
  assert.equal(lateParsed.text, "First completed final text summary");
  assert.equal(lateParsed.compactionItem, undefined);
  assert.equal(lateParsed.usage.input_tokens, 80);

  // End-to-end through createContextCompactionService: late output_item.done cannot override final text summary.
  const lateService = createContextCompactionService({ recordUsageFn: async () => {} });
  const lateServiceRes = await lateService.run({
    body: {
      model: "gpt-6.2-sol",
      input: [
        { type: "message", role: "user", content: "Keep requirements" },
        { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "verified fact" },
        { type: "message", role: "user", content: "Continue" },
      ],
    },
    protocol: "responses",
    scope: "codex:api:gpt-6.2-sol",
    source: "api",
    client: "codex",
    key: "k".repeat(64),
    inputLimit: 16000,
    outputAllowance: 1024,
    nativeCompaction: false,
    summarize: async () =>
      readCompactionSummary(
        new Response(lateAfterCompleteSse, { headers: { "content-type": "text/event-stream" } }),
        "responses",
      ),
  });
  assert.equal(lateServiceRes.status, 200);
  const lateCompacted = await lateServiceRes.json();
  const lateItem = lateCompacted.output.find((item) => item?.type === "compaction");
  assert.notEqual(lateItem?.encrypted_content, nativeItem.encrypted_content);
  const lateExpanded = expandGatewayCompaction(
    { model: "gpt-6.2-sol", input: [lateItem, { type: "message", role: "user", content: "next" }] },
    { key: "k".repeat(64), scope: "codex:api:gpt-6.2-sol" },
  );
  assert.match(JSON.stringify(lateExpanded.input), /First completed final text summary/);

  // Empty encrypted_content without text still fails.
  const emptyRes = Response.json({
    id: "resp_cmp_3",
    object: "response",
    status: "completed",
    output: [{ type: "compaction", id: "cmp_bad", encrypted_content: "" }],
  });
  await assert.rejects(() => readCompactionSummary(emptyRes, "responses"), {
    code: "ccdx_compaction_result_invalid",
  });

  // Single-chunk fallback preserves upstream native compaction item without double-sealing.
  const service = createContextCompactionService({ recordUsageFn: async () => {} });
  const result = await service.run({
    body: {
      model: "gpt-6.2-sol",
      input: [
        { type: "message", role: "user", content: "Keep requirements" },
        { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "verified fact" },
        { type: "message", role: "user", content: "Continue" },
      ],
    },
    protocol: "responses",
    scope: "codex:api:gpt-6.2-sol",
    source: "api",
    client: "codex",
    key: "k".repeat(64),
    inputLimit: 16000,
    outputAllowance: 1024,
    nativeCompaction: false,
    summarize: async () => ({
      text: "",
      compactionItem: nativeItem,
      usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
    }),
  });

  assert.equal(result.status, 200);
  const compacted = await result.json();
  const found = compacted.output.find((item) => item?.type === "compaction");
  assert.deepEqual(found, nativeItem);

  // Replaying the upstream native compaction item leaves it intact.
  const expanded = expandGatewayCompaction(
    { model: "gpt-6.2-sol", input: [found, { type: "message", role: "user", content: "next" }] },
    { key: "k".repeat(64), scope: "codex:api:gpt-6.2-sol" },
  );
  assert.strictEqual(expanded.input[0], found);
});

test("copilotResponsesMessages promotes system to developer input message for GPT-6.2/6.3 while preserving instructions for other models", async () => {
  const sent = [];
  const client = {
    async responses(native) {
      sent.push(native);
      return Response.json({
        id: "resp_1",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            id: "m1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok" }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    },
  };

  for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2-sol-fast"]) {
    sent.length = 0;
    const res = await copilotResponsesMessages(client, {
      model,
      system: [
        { type: "text", text: "Rule 1" },
        { type: "text", text: "Rule 2" },
      ],
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].instructions, undefined);
    assert.deepEqual(sent[0].input[0], {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Rule 1\n\nRule 2" }],
    });
    assert.equal(sent[0].input[1].role, "user");
  }

  sent.length = 0;
  const maiRes = await copilotResponsesMessages(client, {
    model: "mai-1-preview",
    system: "Stay concise",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(maiRes.status, 200);
  assert.equal(sent[0].instructions, "Stay concise");
  assert.equal(sent[0].input[0].role, "user");
});
