import test from "node:test";
import assert from "node:assert/strict";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import { isGeminiModelId, isGemini4OrLaterModelId } from "../src/models.mjs";
import {
  adaptGeminiThinkingBudget,
  flattenGeminiToolTypeLists,
  flattenGeminiTypeListSchema,
  hasGeminiNonStringEnumTool,
  normalizeGeminiThinkingLevel,
  prepareChatToolSchemaEnvelope,
  unwrapEnvelopedToolArguments,
} from "../src/gemini-compat.mjs";
import { createApiProvider } from "../src/providers/api.mjs";
import { defaultGithubProvider } from "../src/providers/github.mjs";
import { invokeAdapter } from "../test-support/adapter.mjs";

const compile7 = schema => new Ajv({ strict: false, allowUnionTypes: true, validateFormats: false }).compile(schema);
const compile2020 = schema => new Ajv2020({ strict: false, allowUnionTypes: true, validateFormats: false }).compile(schema);

const VALUE_CORPUS = [
  null, true, false, 0, 1, 2, 2.5, 5, 6, -1, "", "a", "fixture", "ab",
  [], ["a"], [1], ["a", "b"],
  {}, { x: "a" }, { x: 1 }, { y: "b" }, { y: 2 }, { z: "c" }, { z: 3 },
  { x: "a", y: "b" }, { x: "a", y: 2 }, { x: 1, y: "b" }, { x: "a", z: 3 },
  { x: "a", y: "b", z: 3 },
];

function assertSchemaEquivalent(original, rewritten, corpus = VALUE_CORPUS, { compile = compile7, wrap } = {}) {
  const before = compile(original);
  const after = compile(rewritten);
  for (const sample of corpus) {
    const expected = Boolean(before(sample));
    const actual = Boolean(after(wrap ? wrap(sample) : sample));
    assert.equal(actual, expected, `Semantic mismatch for ${JSON.stringify(sample)}: original=${expected} rewritten=${actual}`);
  }
}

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

test("flattenGeminiTypeListSchema converts single nullable and multi-type lists losslessly, preserves unrepresentable constraints, and ignores literal data", () => {
  const clean = { type: "object", properties: { name: { type: "string" } } };
  assert.equal(flattenGeminiTypeListSchema(clean), clean);

  // Reviewer repro: {"type":["string","array","null"],"items":{"type":"string"}} MUST keep accepting "fixture".
  const reviewerRepro = { type: ["string", "array", "null"], items: { type: "string" } };
  const flatRepro = flattenGeminiTypeListSchema(reviewerRepro);
  assert.deepEqual(flatRepro, {
    anyOf: [
      { type: "string", nullable: true },
      { type: "array", items: { type: "string" } },
    ],
  });
  assert.equal(compile7(reviewerRepro)("fixture"), true);
  assert.equal(compile7(flatRepro)("fixture"), true);
  assertSchemaEquivalent(reviewerRepro, flatRepro);

  // Semantic equivalence across single nullable, integer⊂number folding, multi-type unions with constraints, and Draft 2020-12.
  const equivalentCases = [
    { type: ["number", "null"], minimum: 1 },
    { type: ["string"], minLength: 2 },
    { type: ["number", "integer", "null"], minimum: 1 },
    { type: ["string", "array", "null"], items: { type: ["string", "null"] }, minLength: 2, minItems: 1 },
    {
      type: ["object", "string", "null"],
      properties: { x: { type: "string" } },
      required: ["x"],
      additionalProperties: false,
      minLength: 2,
    },
    {
      type: ["string", "number", "null"],
      minLength: 2,
      minimum: 1,
      enum: ["a", "ab", 0, 1, null, true],
    },
    { type: ["string", "array"], nullable: true, items: { type: "string" } },
  ];
  for (const original of equivalentCases) {
    const rewritten = flattenGeminiTypeListSchema(original);
    assertSchemaEquivalent(original, rewritten);
    assertSchemaEquivalent(original, rewritten, VALUE_CORPUS, { compile: compile2020 });
  }

  // Draft 2020-12 unevaluatedProperties alongside outer allOf stays on outer node so annotations remain equivalent.
  const unevalSchema = {
    type: ["object", "string"],
    properties: { x: { type: "string" } },
    allOf: [{ properties: { y: { type: "string" } } }],
    unevaluatedProperties: false,
  };
  assertSchemaEquivalent(unevalSchema, flattenGeminiTypeListSchema(unevalSchema), VALUE_CORPUS, { compile: compile2020 });

  // Literal data stays untouched; unrepresentable/contradictory schemas preserve original constraints intact.
  const literal = { type: ["number", "null"] };
  const existingAnyOf = { type: ["string", "array"], anyOf: [{ minLength: 2 }, { minItems: 1 }] };
  const refTargeted = {
    type: "object",
    properties: {
      tags: { type: ["string", "array", "null"], items: { type: "string" } },
      copy: { $ref: "#/properties/tags/items" },
    },
  };
  const schema = {
    type: "object",
    default: literal,
    enum: [literal],
    properties: {
      count: { type: ["number", "null"] },
      contradictoryNullable: { type: ["integer", "null"], nullable: false },
      onlyNull: { type: ["null"] },
      existingAnyOf,
    },
  };
  const flat = flattenGeminiTypeListSchema(schema);
  assert.equal(flat.default, literal);
  assert.equal(flat.enum[0], literal);
  assert.deepEqual(flat.properties.count, { type: "number", nullable: true });
  assert.deepEqual(flat.properties.contradictoryNullable, { type: ["integer", "null"], nullable: false });
  assert.deepEqual(flat.properties.onlyNull, { type: ["null"] });
  assert.deepEqual(flat.properties.existingAnyOf, existingAnyOf);
  assert.equal(flattenGeminiTypeListSchema(refTargeted), refTargeted);

  // Tool root with multiple non-null types is preserved untouched by flattenGeminiToolTypeLists.
  const multiRootTool = { tools: [{ type: "function", function: { name: "bad_root", parameters: { type: ["object", "string"] } } }] };
  assert.equal(flattenGeminiToolTypeLists(multiRootTool), multiRootTool);
});

test("custom API provider adapts Gemini 4 thinkingBudget proactively, retries unknown aliases, flattens Proto type lists losslessly, and diagnoses unrepresentable lists", async () => {
  const seen = [];
  const hasAnyTypeList = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(hasAnyTypeList);
    if (Array.isArray(node.type)) return true;
    return Object.values(node).some(hasAnyTypeList);
  };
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
        const protoToolHasList = url.includes("/v1beta/models/")
          ? (body.tools || []).some(t => (t.functionDeclarations || []).some(d => hasAnyTypeList(d.parameters)))
          : (body.tools || []).some(t => hasAnyTypeList(t.function?.parameters));
        if (protoToolHasList) {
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

  // 1) Gemini 4 proactively drops thinkingBudget: -1 and converts Proto parameters losslessly (both single nullable and multi-type union; parametersJsonSchema untouched).
  const g4Res = await provider.client.gemini({
    model: "gemini-4-hydrogen",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } },
      tools: [{
        functionDeclarations: [
          {
            name: "grep",
            parameters: {
              type: "OBJECT",
              properties: {
                limit: { type: ["INTEGER", "null"] },
                tags: { type: ["STRING", "ARRAY", "null"], items: { type: "STRING" } },
              },
            },
          },
          { name: "json_tool", parametersJsonSchema: { type: "object", properties: { limit: { type: ["integer", "null"] } } } },
        ],
      }],
    },
  }, { stream: false });
  assert.equal(g4Res.status, 200);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { includeThoughts: true });
  assert.deepEqual(seen[0].body.tools[0].functionDeclarations[0].parameters.properties.limit, { type: "INTEGER", nullable: true });
  assert.deepEqual(seen[0].body.tools[0].functionDeclarations[0].parameters.properties.tags, {
    anyOf: [
      { type: "STRING", nullable: true },
      { type: "ARRAY", items: { type: "STRING" } },
    ],
  });
  assert.deepEqual(seen[0].body.tools[0].functionDeclarations[1].parametersJsonSchema.properties.limit, { type: ["integer", "null"] });

  // 2) Native Gemini Proto request with unrepresentable type list preserves original constraint and surfaces a diagnosable error without wasted retry.
  const unrepNativeSchema = { type: ["STRING", "ARRAY"], anyOf: [{ minLength: 1 }, { minItems: 1 }] };
  const unrepNativeRes = await provider.client.gemini({
    model: "gemini-4-hydrogen",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{ functionDeclarations: [{ name: "complex", parameters: { type: "OBJECT", properties: { val: unrepNativeSchema } } }] }],
    },
  }, { stream: false });
  assert.equal(unrepNativeRes.status, 400);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].body.tools[0].functionDeclarations[0].parameters.properties.val, unrepNativeSchema);
  const unrepNativeBody = await unrepNativeRes.json();
  assert.equal(unrepNativeBody.error.upstream_code, "ccdx_gemini_type_list_unsupported");
  assert.match(unrepNativeBody.error.message, /could not be losslessly converted/i);

  // 3) Unknown alias retries once on budget refusal and remembers for subsequent turns.
  const aliasReq = {
    model: "alias-pro",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } },
    },
  };
  assert.equal((await provider.client.gemini(aliasReq, { stream: false })).status, 200);
  assert.equal(seen.length, 4);
  assert.equal(seen[2].body.generationConfig.thinkingConfig.thinkingBudget, 8192);
  assert.deepEqual(seen[3].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "LOW" });
  assert.equal((await provider.client.gemini(aliasReq, { stream: false })).status, 200);
  assert.equal(seen.length, 5);
  assert.deepEqual(seen[4].body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "LOW" });

  // 4) Custom Chat relay retries once on Proto type-list refusal with lossless multi-type expansion and remembers for turn 2.
  const chatParams = {
    type: "object",
    properties: {
      limit: { type: ["number", "null"] },
      tags: { type: ["string", "array", "null"], items: { type: "string" } },
    },
  };
  const chatReq = {
    model: "system.ai.gemini-4-neon",
    stream: false,
    messages: [{ role: "user", content: "find" }],
    tools: [{ type: "function", function: { name: "grep", parameters: chatParams } }],
  };
  assert.equal((await provider.client.chatCompletions(chatReq)).status, 200);
  assert.equal(seen.length, 7);
  assert.deepEqual(seen[5].body.tools[0].function.parameters, chatParams);
  assertSchemaEquivalent(chatParams, seen[6].body.tools[0].function.parameters, [
    { limit: 1, tags: "fixture" },
    { limit: null, tags: ["a", "b"] },
    { limit: 2, tags: null },
    { limit: 2, tags: [1] },
    { limit: "bad", tags: "fixture" },
    { tags: 42 },
  ]);
  assert.equal((await provider.client.chatCompletions(chatReq)).status, 200);
  assert.equal(seen.length, 8);
  assert.deepEqual(seen[7].body.tools[0].function.parameters, seen[6].body.tools[0].function.parameters);

  // 5) Custom Chat relay with unrepresentable type list preserves constraints and returns diagnosable error without futile retry.
  const unrepChatReq = {
    model: "system.ai.gemini-4-neon",
    stream: false,
    messages: [{ role: "user", content: "find" }],
    tools: [{ type: "function", function: { name: "strict_null", parameters: { type: "object", properties: { empty: { type: ["null"] } } } } }],
  };
  const unrepChatRes = await provider.client.chatCompletions(unrepChatReq);
  assert.equal(unrepChatRes.status, 400);
  assert.equal(seen.length, 9);
  assert.deepEqual(seen[8].body.tools[0].function.parameters.properties.empty, { type: ["null"] });
  const unrepChatBody = await unrepChatRes.json();
  assert.equal(unrepChatBody.error.upstream_code, "ccdx_gemini_type_list_unsupported");
  assert.match(unrepChatBody.error.message, /could not be losslessly converted/i);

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

test("root combinator enveloping preserves additionalProperties scoping, type semantics, and $ref integrity under Ajv", () => {
  // Exact reviewer counterexample: parent declares x with additionalProperties: false, branch declares y.
  const parentClosed = {
    type: "object",
    properties: { x: { type: "string" } },
    additionalProperties: false,
    anyOf: [
      { properties: { y: { type: "string" } } },
    ],
  };
  const envelopedClosed = prepareChatToolSchemaEnvelope({
    tools: [{ type: "function", name: "strict_parent", parameters: parentClosed }],
  }).body.tools[0].parameters;
  assert.equal(compile7(parentClosed)({ x: "a" }), true);
  assert.equal(compile7(envelopedClosed)({ arguments: { x: "a" } }), true);
  assert.equal(compile7(parentClosed)({ y: "b" }), false);
  assert.equal(compile7(envelopedClosed)({ arguments: { y: "b" } }), false);
  assert.equal(compile7(parentClosed)({ x: "a", y: "b" }), false);
  assert.equal(compile7(envelopedClosed)({ arguments: { x: "a", y: "b" } }), false);
  assertSchemaEquivalent(parentClosed, envelopedClosed, VALUE_CORPUS, { wrap: value => ({ arguments: value }) });

  const scopingCases = [
    // Parent additionalProperties:false + branch requires y -> unsatisfiable branch stays unsatisfiable
    {
      type: "object",
      properties: { x: { type: "string" } },
      additionalProperties: false,
      anyOf: [{ properties: { y: { type: "string" } }, required: ["y"] }],
    },
    // Branch additionalProperties:false + parent declares x -> x stays rejected
    {
      type: "object",
      properties: { x: { type: "string" } },
      anyOf: [{ properties: { y: { type: "string" } }, additionalProperties: false }],
    },
    // Branch additionalProperties:false + parent requires x -> unsatisfiable
    {
      type: "object",
      properties: { x: { type: "string" } },
      required: ["x"],
      anyOf: [{ properties: { y: { type: "string" } }, additionalProperties: false }],
    },
    // Schema-valued additionalProperties on parent intersected with branch properties
    {
      type: "object",
      properties: { x: { type: "string" } },
      additionalProperties: { type: "number" },
      anyOf: [
        { properties: { y: { type: "string" } } },
        { properties: { y: { type: "integer" } } },
      ],
    },
    // Schema-valued additionalProperties on branch intersected with parent properties
    {
      type: "object",
      properties: { x: { type: "string" } },
      anyOf: [{ properties: { y: { type: "string" } }, additionalProperties: { type: "number" } }],
    },
    // Parent additionalProperties:false with no properties map -> only {} accepted
    {
      type: "object",
      additionalProperties: false,
      anyOf: [{ properties: { y: { type: "string" } } }],
    },
    // oneOf with parent additionalProperties:false
    {
      type: "object",
      properties: { x: { type: "string" } },
      additionalProperties: false,
      oneOf: [
        { properties: { x: { const: "a" }, y: { type: "string" } } },
        { properties: { x: { const: "b" } } },
      ],
    },
    // Parent nullable object union must preserve null
    {
      type: ["object", "null"],
      properties: { x: { type: "string" } },
      additionalProperties: false,
      anyOf: [{ properties: { x: { minLength: 1 } } }],
    },
    // Parent without type must not reject non-object branch values such as strings
    {
      properties: { x: { type: "string" } },
      additionalProperties: false,
      anyOf: [
        { type: "string", minLength: 2 },
        { type: "object", properties: { y: { type: "string" } } },
      ],
    },
    // Parent patternProperties + additionalProperties:false keeps original coupling
    {
      type: "object",
      properties: { x: { type: "string" } },
      patternProperties: { "^z": { type: "number" } },
      additionalProperties: false,
      anyOf: [{ properties: { y: { type: "string" } } }],
    },
    // Internal $ref targeting parent property stays valid after enveloping
    {
      type: "object",
      properties: { x: { type: "string" } },
      additionalProperties: false,
      anyOf: [{ properties: { x: { $ref: "#/properties/x" } } }],
    },
  ];

  for (const original of scopingCases) {
    const enveloped = prepareChatToolSchemaEnvelope({
      tools: [{ type: "function", name: "case_tool", parameters: original }],
    });
    assert.ok(enveloped, "Expected root combinator schema to be enveloped");
    assertSchemaEquivalent(original, enveloped.body.tools[0].parameters, VALUE_CORPUS, {
      wrap: value => ({ arguments: value }),
    });
  }
});

test("Carbon tool bridge composes with enveloped additionalProperties:false root combinator and regular nested union tools in streaming mode", async () => {
  const closedRootSchema = {
    type: "object",
    properties: { x: { type: "string" } },
    additionalProperties: false,
    anyOf: [
      { properties: { x: { const: "a" }, y: { type: "string" } } },
      { properties: { x: { const: "b" } } },
    ],
  };
  const nestedCarbonUnion = {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string" },
      target: {
        type: ["object", "null"],
        required: ["kind"],
        anyOf: [
          { properties: { kind: { const: "people" } } },
          { properties: { kind: { const: "mail" } } },
        ],
      },
    },
  };
  let capturedTools = null;
  const wrappedClosedArgs = '{"arguments":{"x":"a"}}';
  const plainNestedArgs = '{"query":"hello","target":{"kind":"people"}}';

  const res = await invokeAdapter({
    provider: defaultGithubProvider,
    getCachedModelEndpointsFn: () => ["/chat/completions"],
    chatCompletionsFn: async (request) => {
      capturedTools = structuredClone(request.tools);
      const closedName = request.tools[0].function.name;
      const nestedName = request.tools[1].function.name;
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_closed", type: "function", function: { name: closedName, arguments: wrappedClosedArgs.slice(0, 12) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: wrappedClosedArgs.slice(12) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_nested", type: "function", function: { name: nestedName, arguments: plainNestedArgs } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  }, {
    body: {
      model: "gemini-4-carbon",
      stream: true,
      store: false,
      tools: [{
        type: "namespace",
        name: "workiq",
        tools: [
          { type: "function", name: "closed_union", parameters: closedRootSchema },
          { type: "function", name: "retrieve", parameters: nestedCarbonUnion },
        ],
      }],
      input: "run",
    },
  });
  assert.equal(res.status, 200, res.text);
  // Both outbound schemas stay semantically equivalent to their originals (including Carbon nested normalization).
  assertSchemaEquivalent(closedRootSchema, capturedTools[0].function.parameters, VALUE_CORPUS, {
    wrap: value => ({ arguments: value }),
  });
  assert.equal(capturedTools[1].function.parameters.properties.target.type, undefined);
  assertSchemaEquivalent(nestedCarbonUnion, capturedTools[1].function.parameters, [
    { query: "hi", target: null },
    { query: "hi", target: { kind: "people" } },
    { query: "hi", target: { kind: "unknown" } },
    { target: { kind: "people" } },
  ]);

  const events = res.text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const output = events.find(e => e.type === "response.completed").response.output;
  assert.equal(output[0].namespace, "workiq");
  assert.equal(output[0].name, "closed_union");
  assert.equal(output[0].arguments, '{"x":"a"}');
  assert.equal(output[1].namespace, "workiq");
  assert.equal(output[1].name, "retrieve");
  assert.equal(output[1].arguments, plainNestedArgs);
});

test("normalizeGeminiThinkingLevel maps EXTRA_HIGH to xhigh, MAX to max, and treats THINKING_LEVEL_UNSPECIFIED as unset", () => {
  assert.equal(normalizeGeminiThinkingLevel("EXTRA_HIGH"), "xhigh");
  assert.equal(normalizeGeminiThinkingLevel("extra_high"), "xhigh");
  assert.equal(normalizeGeminiThinkingLevel("XHIGH"), "xhigh");
  assert.equal(normalizeGeminiThinkingLevel("MAX"), "max");
  assert.equal(normalizeGeminiThinkingLevel("HIGH"), "high");
  assert.equal(normalizeGeminiThinkingLevel("MINIMAL"), "minimal");
  assert.equal(normalizeGeminiThinkingLevel("THINKING_LEVEL_UNSPECIFIED"), undefined);
  assert.equal(normalizeGeminiThinkingLevel("thinking_level_unspecified"), undefined);
  assert.equal(normalizeGeminiThinkingLevel(""), undefined);
  assert.equal(normalizeGeminiThinkingLevel("   "), undefined);
  assert.equal(normalizeGeminiThinkingLevel(undefined), undefined);
  assert.equal(normalizeGeminiThinkingLevel(42), undefined);
});

test("flattenGeminiToolTypeLists promotes Gemini function declarations with non-string enums to parametersJsonSchema while keeping string enums in parameters", () => {
  const stringOnly = {
    tools: [{
      functionDeclarations: [{
        name: "weather",
        parameters: {
          type: "OBJECT",
          properties: {
            unit: { type: "STRING", enum: ["c", "f"] },
            note: { type: "STRING", default: { enum: [1, 2] } },
          },
        },
      }],
    }],
  };
  assert.equal(hasGeminiNonStringEnumTool(stringOnly), false);
  assert.equal(flattenGeminiToolTypeLists(stringOnly), stringOnly);

  for (const property of [
    { type: "INTEGER", enum: [1, 2, 3] },
    { type: "BOOLEAN", enum: [true, false] },
    { type: "ARRAY", items: { type: "NUMBER", enum: [0.5, 1.5] } },
    { anyOf: [{ type: "INTEGER", enum: [0] }, { type: "STRING" }] },
    { type: "INTEGER", enum: [1, 2], nullable: true },
  ]) {
    const req = {
      tools: [{
        functionDeclarations: [{
          name: "configure",
          description: "Configure level",
          parameters: {
            type: "OBJECT",
            properties: { level: property },
            required: ["level"],
          },
        }],
      }],
    };
    assert.equal(hasGeminiNonStringEnumTool(req), true);
    const out = flattenGeminiToolTypeLists(req);
    const decl = out.tools[0].functionDeclarations[0];
    assert.equal(decl.parameters, undefined);
    assert.equal(decl.parametersJsonSchema.type, "object");
    assert.deepEqual(decl.parametersJsonSchema.required, ["level"]);
    if (property.nullable) {
      assert.deepEqual(decl.parametersJsonSchema.properties.level, {
        type: ["integer", "null"],
        enum: [1, 2, null],
      });
    } else if (property.type === "ARRAY") {
      assert.deepEqual(decl.parametersJsonSchema.properties.level, {
        type: "array",
        items: { type: "number", enum: [0.5, 1.5] },
      });
    } else if (property.anyOf) {
      assert.deepEqual(decl.parametersJsonSchema.properties.level, {
        anyOf: [{ type: "integer", enum: [0] }, { type: "string" }],
      });
    } else {
      assert.deepEqual(decl.parametersJsonSchema.properties.level, {
        type: property.type.toLowerCase(),
        enum: property.enum,
      });
    }
  }

  // Snake-case function_declarations promotes to parameters_json_schema; existing parametersJsonSchema stays untouched.
  const snakeReq = {
    tools: [{
      function_declarations: [{
        name: "retry_count",
        parameters: { type: "OBJECT", properties: { count: { type: "INTEGER", enum: [1, 2] } } },
      }],
    }],
  };
  const snakeOut = flattenGeminiToolTypeLists(snakeReq);
  assert.equal(snakeOut.tools[0].function_declarations[0].parameters, undefined);
  assert.deepEqual(snakeOut.tools[0].function_declarations[0].parameters_json_schema, {
    type: "object",
    properties: { count: { type: "integer", enum: [1, 2] } },
  });

  const existingJsonSchema = {
    tools: [{
      functionDeclarations: [{
        name: "already_json",
        parameters: { type: "OBJECT", properties: { n: { type: "INTEGER", enum: [1] } } },
        parametersJsonSchema: { type: "object", properties: { n: { type: "integer", enum: [1] } } },
      }],
    }],
  };
  assert.equal(hasGeminiNonStringEnumTool(existingJsonSchema), false);
  assert.equal(flattenGeminiToolTypeLists(existingJsonSchema), existingJsonSchema);
});

test("nullable union and bare non-string enums preserve nullability under JSON Schema validation", () => {
  const cases = [
    {
      label: "nullable anyOf + numeric enum",
      prop: { anyOf: [{ type: "INTEGER" }, { type: "STRING" }], enum: [1, 2], nullable: true },
      accept: [1, 2, null],
      reject: [3, "1", false],
    },
    {
      label: "nullable oneOf + mixed enum",
      prop: { oneOf: [{ type: "INTEGER" }, { type: "STRING" }], enum: [1, "a"], nullable: true },
      accept: [1, "a", null],
      reject: [2, "b", false],
    },
    {
      label: "nullable bare numeric enum",
      prop: { enum: [10, 20], nullable: true },
      accept: [10, 20, null],
      reject: [30, "10"],
    },
  ];

  for (const { label, prop, accept, reject } of cases) {
    const out = flattenGeminiToolTypeLists({
      tools: [{
        functionDeclarations: [{
          name: "check_nullable_enum",
          parameters: {
            type: "OBJECT",
            properties: { value: prop },
            required: ["value"],
          },
        }],
      }],
    });
    const jsonSchema = out.tools[0].functionDeclarations[0].parametersJsonSchema;
    assert.equal(out.tools[0].functionDeclarations[0].parameters, undefined, label);
    assert.equal(jsonSchema.properties.value.nullable, undefined, label);
    assert.ok(jsonSchema.properties.value.enum.includes(null), label);
    const validate = compile7(jsonSchema);
    for (const value of accept) {
      assert.equal(validate({ value }), true, `${label}: should accept ${JSON.stringify(value)}`);
    }
    for (const value of reject) {
      assert.equal(validate({ value }), false, `${label}: should reject ${JSON.stringify(value)}`);
    }
  }
});

test("custom API Gemini generateContent and countTokens both promote non-string enum tool schemas", async () => {
  const seen = [];
  const hasProtoNonStringEnum = decl => {
    const visit = node => {
      if (!node || typeof node !== "object") return false;
      if (Array.isArray(node.enum) && node.enum.some(item => typeof item !== "string")) return true;
      return Object.values(node).some(child => typeof child === "object" && visit(child));
    };
    return Boolean(decl?.parameters && visit(decl.parameters));
  };

  const provider = createApiProvider({
    config: {
      id: "api_gemini_enum",
      name: "Gemini Enum Fixture",
      base_url: "https://example.test/v1",
      endpoints: { gemini: "https://example.test/v1beta/models" },
      secret_ref: "a".repeat(32),
      auth_header: "bearer",
      models: [{ id: "gemini-2.5-pro", protocols: ["gemini"] }],
    },
    env: {},
    secrets: { get: async () => "synthetic-key" },
    networkFactory: async () => ({
      close() {},
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        seen.push({ url, body });
        const req = url.includes(":countTokens") ? body.generateContentRequest : body;
        const decl = req?.tools?.[0]?.functionDeclarations?.[0];
        if (hasProtoNonStringEnum(decl)) {
          return Response.json(
            { error: { code: 400, message: "Invalid value at 'tools[0].function_declarations[0].parameters': enum requires string" } },
            { status: 400 },
          );
        }
        return url.includes(":countTokens")
          ? Response.json({ totalTokens: 42 })
          : Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] });
      },
    }),
  });

  const toolRequest = {
    model: "gemini-2.5-pro",
    request: {
      contents: [{ role: "user", parts: [{ text: "set level" }] }],
      tools: [{
        functionDeclarations: [{
          name: "set_level",
          parameters: {
            type: "OBJECT",
            properties: {
              level: { anyOf: [{ type: "INTEGER" }, { type: "STRING" }], enum: [1, 2], nullable: true },
            },
            required: ["level"],
          },
        }],
      }],
    },
  };

  try {
    const generated = await provider.client.gemini(toolRequest);
    assert.equal(generated.status, 200);
    const counted = await provider.client.gemini(toolRequest, { countTokens: true });
    assert.equal(counted.status, 200);

    assert.equal(seen.length, 2);
    assert.match(seen[0].url, /:generateContent$/);
    assert.match(seen[1].url, /:countTokens$/);

    const genDecl = seen[0].body.tools[0].functionDeclarations[0];
    const countDecl = seen[1].body.generateContentRequest.tools[0].functionDeclarations[0];
    for (const decl of [genDecl, countDecl]) {
      assert.equal(decl.parameters, undefined);
      assert.deepEqual(decl.parametersJsonSchema, {
        type: "object",
        properties: {
          level: {
            anyOf: [{ type: "integer" }, { type: "string" }, { type: "null" }],
            enum: [1, 2, null],
          },
        },
        required: ["level"],
      });
    }
  } finally {
    await provider.close();
  }
});
