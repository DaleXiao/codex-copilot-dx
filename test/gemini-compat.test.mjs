import test from "node:test";
import assert from "node:assert/strict";
import { isGeminiModelId, isGemini4OrLaterModelId } from "../src/models.mjs";
import {
  adaptGeminiThinkingBudget,
  flattenGeminiToolTypeLists,
  flattenGeminiTypeListSchema,
  prepareChatToolSchemaEnvelope,
  unwrapEnvelopedToolArguments,
} from "../src/gemini-compat.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { defaultGithubProvider } from "../src/providers/github.mjs";
import { invokeAdapter } from "../test-support/adapter.mjs";

test("isGeminiModelId and isGemini4OrLaterModelId recognize plain, slash, and dotted namespaces", () => {
  assert.equal(isGeminiModelId("gemini-4-neon"), true);
  assert.equal(isGeminiModelId("google/gemini-3.8-flash"), true);
  assert.equal(isGeminiModelId("system.ai.gemini-4-neon"), true);
  assert.equal(isGeminiModelId("gpt-6.2-sol"), false);

  assert.equal(isGemini4OrLaterModelId("gemini-4-hydrogen"), true);
  assert.equal(isGemini4OrLaterModelId("system.ai.gemini-4-neon"), true);
  assert.equal(isGemini4OrLaterModelId("google/gemini-5-pro"), true);
  assert.equal(isGemini4OrLaterModelId("gemini-3.8-flash"), false);
  assert.equal(isGemini4OrLaterModelId("gemini-2.5-pro"), false);
});

test("adaptGeminiThinkingBudget converts Gemini 4 budgets to levels and leaves earlier generations untouched", () => {
  const dynamicReq = {
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } },
  };
  assert.equal(adaptGeminiThinkingBudget(dynamicReq, { modelId: "gemini-3.8-flash" }), dynamicReq);
  assert.equal(adaptGeminiThinkingBudget(dynamicReq, { modelId: "gemini-2.5-pro" }), dynamicReq);

  const g4Dynamic = adaptGeminiThinkingBudget(dynamicReq, { modelId: "gemini-4-hydrogen" });
  assert.deepEqual(g4Dynamic.generationConfig.thinkingConfig, { includeThoughts: true });
  assert.deepEqual(dynamicReq.generationConfig.thinkingConfig, { includeThoughts: true, thinkingBudget: -1 });

  const g4Zero = adaptGeminiThinkingBudget(
    { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } },
    { modelId: "gemini-4-hydrogen", advertisedEfforts: ["none", "minimal", "low", "high"] },
  );
  assert.deepEqual(g4Zero.generationConfig.thinkingConfig, { thinkingLevel: "MINIMAL" });

  const g4High = adaptGeminiThinkingBudget(
    { generationConfig: { thinkingConfig: { thinkingBudget: 32000 } } },
    { modelId: "gemini-4-hydrogen", advertisedEfforts: ["low", "medium", "high", "xhigh"] },
  );
  assert.deepEqual(g4High.generationConfig.thinkingConfig, { thinkingLevel: "XHIGH" });

  const keepExplicit = adaptGeminiThinkingBudget(
    { generationConfig: { thinkingConfig: { thinkingBudget: 4096, thinkingLevel: "HIGH" } } },
    { modelId: "gemini-4-hydrogen" },
  );
  assert.deepEqual(keepExplicit.generationConfig.thinkingConfig, { thinkingLevel: "HIGH" });

  const snake = adaptGeminiThinkingBudget(
    { generation_config: { thinking_config: { include_thoughts: true, thinking_budget: 8192 } } },
    { modelId: "gemini-4-neon" },
  );
  assert.deepEqual(snake.generation_config.thinking_config, { include_thoughts: true, thinking_level: "MEDIUM" });
});

test("flattenGeminiTypeListSchema picks keyword-matched type, adds nullable, and ignores literal data", () => {
  const clean = { type: "object", properties: { name: { type: "string" } } };
  assert.equal(flattenGeminiTypeListSchema(clean), clean);

  const literal = { type: ["number", "null"] };
  const schema = {
    type: "object",
    default: literal,
    enum: [literal],
    properties: {
      count: { type: ["number", "null"] },
      tags: { type: ["string", "array", "null"], items: { type: ["string", "null"] } },
      alreadyNullable: { type: ["integer", "null"], nullable: false },
      onlyNull: { type: ["null"] },
    },
  };
  const flat = flattenGeminiTypeListSchema(schema);
  assert.equal(flat.default, literal);
  assert.equal(flat.enum[0], literal);
  assert.deepEqual(flat.properties.count, { type: "number", nullable: true });
  assert.deepEqual(flat.properties.tags, { type: "array", nullable: true, items: { type: "string", nullable: true } });
  assert.deepEqual(flat.properties.alreadyNullable, { type: "integer", nullable: false });
  assert.deepEqual(flat.properties.onlyNull, { type: ["null"] });
});

test("custom API provider adapts Gemini 4 thinkingBudget proactively, retries unknown aliases, and flattens Proto type lists", async () => {
  const seen = [];
  const provider = createApiProvider({
    config: {
      id: "api_gemini_compat",
      name: "Gemini Compat",
      base_url: "https://relay.example.test/v1",
      endpoints: {
        gemini: "https://relay.example.test/v1beta/models",
        chat: "https://relay.example.test/v1/chat/completions",
      },
      auth_header: "bearer",
      key_env: "FIXTURE_KEY",
      models: [
        { id: "gemini-4-hydrogen", protocols: ["gemini"], reasoning_efforts: ["low", "medium", "high", "xhigh"] },
        { id: "alias-pro", protocols: ["gemini"], reasoning_efforts: ["low", "high"] },
        { id: "system.ai.gemini-4-neon", protocols: ["chat"] },
      ],
    },
    env: { FIXTURE_KEY: "synthetic-fixture-value" },
    networkFactory: async () => ({
      healthy: () => true,
      close: () => {},
      async fetch(url, init) {
        const body = JSON.parse(init.body);
        seen.push({ url, body });
        if (url.includes("/alias-pro:") && body.generationConfig?.thinkingConfig?.thinkingBudget !== undefined) {
          return new Response(
            JSON.stringify({ error: { code: 400, message: "Thinking budget is not supported for this model. Use thinking level instead." } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/chat/completions") && Array.isArray(body.tools?.[0]?.function?.parameters?.properties?.limit?.type)) {
          return new Response(
            JSON.stringify({ error: { message: "Proto field is not repeating, cannot start list" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1beta/models/")) {
          return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      },
    }),
  });

  // 1) Gemini 4 proactively drops thinkingBudget: -1 and flattens Proto parameters type arrays (not parametersJsonSchema).
  const g4Res = await provider.client.gemini({
    model: "gemini-4-hydrogen",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } },
      tools: [{
        functionDeclarations: [
          { name: "grep", parameters: { type: "OBJECT", properties: { limit: { type: ["INTEGER", "null"] } } } },
          { name: "json_tool", parametersJsonSchema: { type: "object", properties: { limit: { type: ["integer", "null"] } } } },
        ],
      }],
    },
  }, { stream: false });
  assert.equal(g4Res.status, 200);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true });
  assert.deepEqual(seen[0].body.tools[0].functionDeclarations[0].parameters.properties.limit, { type: "INTEGER", nullable: true });
  assert.deepEqual(seen[0].body.tools[0].functionDeclarations[1].parametersJsonSchema.properties.limit, { type: ["integer", "null"] });

  // 2) Unknown alias retries once on budget refusal and remembers for subsequent turns.
  const aliasReq = {
    model: "alias-pro",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } },
    },
  };
  assert.equal((await provider.client.gemini(aliasReq, { stream: false })).status, 200);
  assert.equal(seen.length, 3);
  assert.equal(seen[1].body.generationConfig.thinkingConfig.thinkingBudget, 8192);
  assert.deepEqual(seen[2].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "LOW" });
  assert.equal((await provider.client.gemini(aliasReq, { stream: false })).status, 200);
  assert.equal(seen.length, 4);
  assert.deepEqual(seen[3].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "LOW" });

  // 3) Custom Chat relay retries once on Proto type-list refusal and remembers for turn 2.
  const chatReq = {
    model: "system.ai.gemini-4-neon",
    stream: false,
    messages: [{ role: "user", content: "find" }],
    tools: [{ type: "function", function: { name: "grep", parameters: { type: "object", properties: { limit: { type: ["number", "null"] } } } } }],
  };
  assert.equal((await provider.client.chatCompletions(chatReq)).status, 200);
  assert.equal(seen.length, 6);
  assert.deepEqual(seen[4].body.tools[0].function.parameters.properties.limit.type, ["number", "null"]);
  assert.deepEqual(seen[5].body.tools[0].function.parameters.properties.limit, { type: "number", nullable: true });
  assert.equal((await provider.client.chatCompletions(chatReq)).status, 200);
  assert.equal(seen.length, 7);
  assert.deepEqual(seen[6].body.tools[0].function.parameters.properties.limit, { type: "number", nullable: true });

  await provider.close();
});

test("root combinator tool schemas are enveloped for Chat Completions and unwrapped across streaming, unary, and history replay", async () => {
  const rootUnionSchema = {
    $defs: { Target: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    type: "object",
    properties: { common: { type: "string" } },
    required: ["common"],
    anyOf: [
      { properties: { mode: { const: "read" }, target: { $ref: "#/$defs/Target" } }, required: ["mode", "target"] },
      { properties: { mode: { const: "list" }, count: { type: "integer" } }, required: ["mode"] },
    ],
  };

  assert.equal(
    unwrapEnvelopedToolArguments('{"arguments": {"mode":"list","id":9007199254740993}}'),
    '{"mode":"list","id":9007199254740993}',
  );
  assert.equal(unwrapEnvelopedToolArguments('{"mode":"list"}'), '{"mode":"list"}');

  const captured = [];
  const makeReply = (stream, argsText) => (stream
    ? new Response(
      [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_env_1", type: "function", function: { name: "dispatch", arguments: argsText.slice(0, 14) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argsText.slice(14) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_plain_2", type: "function", function: { name: "dispatch_fast", arguments: '{"ok":true}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
    : Response.json({
      id: "chat_env_unary",
      model: "gpt-4o",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_env_1", type: "function", function: { name: "dispatch", arguments: argsText } }],
        },
        finish_reason: "tool_calls",
      }],
    }));

  const tools = [
    { type: "function", name: "dispatch", parameters: rootUnionSchema },
    { type: "function", name: "dispatch_fast", parameters: { type: "object", properties: { ok: { type: "boolean" } } } },
  ];
  const rawArgs = '{"common":"x","mode":"list","count":9007199254740993}';
  const wrappedArgs = `{"arguments":${rawArgs}}`;

  // Streaming + prefix sibling + history replay wrapping
  const streamRes = await invokeAdapter({
    provider: defaultGithubProvider,
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async (request) => {
      captured.push(structuredClone(request));
      return makeReply(true, wrappedArgs);
    },
  }, {
    body: {
      model: "gpt-4o",
      stream: true,
      store: false,
      tools,
      input: [
        { role: "user", content: "run" },
        { type: "function_call", call_id: "call_prev", name: "dispatch", arguments: rawArgs },
        { type: "function_call_output", call_id: "call_prev", output: "done" },
      ],
    },
  });
  assert.equal(streamRes.status, 200, streamRes.text);

  const sentParams = captured[0].tools[0].function.parameters;
  assert.equal(sentParams.type, "object");
  assert.deepEqual(sentParams.required, ["arguments"]);
  assert.equal(sentParams.additionalProperties, false);
  assert.deepEqual(sentParams.$defs, rootUnionSchema.$defs);
  assert.equal(sentParams.properties.arguments.type, undefined);
  assert.equal(sentParams.properties.arguments.properties, undefined);
  assert.equal(sentParams.properties.arguments.anyOf[0].type, "object");
  assert.deepEqual(sentParams.properties.arguments.anyOf[0].required, ["common", "mode", "target"]);
  assert.equal(captured[0].messages.find(m => m.tool_calls).tool_calls[0].function.arguments, wrappedArgs);

  const events = streamRes.text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const completed = events.find(e => e.type === "response.completed").response;
  assert.equal(completed.output[0].name, "dispatch");
  assert.equal(completed.output[0].arguments, rawArgs);
  assert.equal(completed.output[1].name, "dispatch_fast");
  assert.equal(completed.output[1].arguments, '{"ok":true}');

  // Unary
  const unaryRes = await invokeAdapter({
    provider: defaultGithubProvider,
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async () => makeReply(false, wrappedArgs),
  }, {
    body: { model: "gpt-4o", stream: false, store: false, tools, input: "run" },
  });
  assert.equal(unaryRes.status, 200, unaryRes.text);
  assert.equal(JSON.parse(unaryRes.text).output[0].arguments, rawArgs);

  // Composed with Carbon namespaced tool on Copilot Gemini
  const carbonRes = await invokeAdapter({
    provider: defaultGithubProvider,
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async (request) => {
      const alias = request.tools[0].function.name;
      return Response.json({
        id: "chat_carbon_env",
        model: "gemini-4-carbon",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_ns_1", type: "function", function: { name: alias, arguments: wrappedArgs } }],
          },
          finish_reason: "tool_calls",
        }],
      });
    },
  }, {
    body: {
      model: "gemini-4-carbon",
      stream: false,
      store: false,
      tools: [{ type: "namespace", name: "workiq", tools: [{ type: "function", name: "dispatch", parameters: rootUnionSchema }] }],
      input: "run",
    },
  });
  assert.equal(carbonRes.status, 200, carbonRes.text);
  const nsCall = JSON.parse(carbonRes.text).output[0];
  assert.equal(nsCall.namespace, "workiq");
  assert.equal(nsCall.name, "dispatch");
  assert.equal(nsCall.arguments, rawArgs);

  // Dynamic recursion schema is left untouched rather than corrupted
  assert.equal(
    prepareChatToolSchemaEnvelope({
      tools: [{ type: "function", name: "dyn", parameters: { oneOf: [{ $dynamicRef: "#node" }] } }],
    }),
    null,
  );
  // flattenGeminiToolTypeLists is zero-copy when no array types exist
  const plainBody = { tools: [{ type: "function", function: { name: "a", parameters: { type: "object" } } }] };
  assert.equal(flattenGeminiToolTypeLists(plainBody), plainBody);
});
