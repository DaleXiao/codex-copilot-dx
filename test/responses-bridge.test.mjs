import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { prepareResponsesChatPayload } from "../src/responses-chat-payload.mjs";
import { chatToResponses, forwardToChat, responsesToChat } from "../src/responses-bridge.mjs";
import { regroupImageToolOutputs } from "../src/responses-tool-output.mjs";

test("the image resize notice and mid-tool user messages follow a complete parallel tool run in Chat conversion", () => {
  const call=id=>({type:"function_call",call_id:id,name:"read",arguments:"{}"});
  const result=id=>({type:"function_call_output",call_id:id,output:[{type:"input_image",image_url:"data:image/png;base64,fixture"}]});
  const notice={type:"message",role:"developer",content:"<image_resize_notice>fixture</image_resize_notice>"};
  const body={model:"fixture",input:[call("one"),call("two"),result("one"),notice,result("two")]};
  const layout=wire=>wire.messages.map(message=>message.tool_call_id||message.role);
  for(const stream of [true,false]){
    const wire=responsesToChat(body,{stream});
    assert.deepEqual(layout(wire),["assistant","one","two","developer"]);
    assert.deepEqual(JSON.parse(wire.messages[2].content),result("two").output);
  }
  const user={type:"message",role:"user",content:"new message"};
  const withUser={...body,input:[call("one"),call("two"),result("one"),user,result("two")]};
  assert.equal(regroupImageToolOutputs(withUser),withUser);
  assert.deepEqual(layout(responsesToChat(withUser)),
    ["assistant","one","two","user"]);
  assert.deepEqual(layout(responsesToChat({...body,input:[call("one"),call("two"),result("one"),notice,result("one")]})),
    ["assistant","one","developer","one"]);
  assert.equal(body.input[3],notice);
});

test("Gemini Chat tool parameters retain typed enums accepted by the existing Copilot route",()=>{
  const parameters={type:"object",properties:{enabled:{type:"boolean",enum:[true]},level:{type:"integer",enum:[1,2]}}};
  const body={model:"gemini-4-carbon",input:"fixture",tools:[{type:"function",name:"choose",parameters}]};
  const wire=responsesToChat(body);
  assert.deepEqual(wire.tools[0].function.parameters,parameters);
});

test("truncated Chat DONE is incomplete once, and ignores a late transport reset", async () => {
  const events = []; let reads = 0, cancelled = false;
  const source = new ReadableStream({ pull(controller) {
    if (++reads > 1) return controller.error(new Error("late reset"));
    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'));
  }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const result = await forwardToChat({ model: "gpt-test", stream: true, messages: [] },
    async (type, data) => events.push({ type, data }), () => {}, () => assert.fail("late reset after DONE"),
    { chatCompletionsFn: async () => new Response(source, { headers: { "Content-Type": "text/event-stream" } }) });
  assert.equal(result, false); assert.equal(reads, 1); assert.equal(cancelled, true);
  assert.equal(events.filter(event => event.type === "response.incomplete").length, 1);
  assert.equal(events.filter(event => event.type === "response.completed" || event.type === "response.failed").length, 0);
});

test("Chat DONE is a hard boundary even with trailing errors or a source that never closes", async () => {
  for (const trailing of ["", 'data: {"error":{"message":"late error"}}\n\n']) {
    const events = [];let cancelled = false;
    const source = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' + trailing));
    }, cancel() { cancelled = true; } });
    const result = await forwardToChat({ model: "gpt-test", stream: true, messages: [] },
      async (type, data) => events.push({ type, data }), () => {}, () => assert.fail("late content must not fail a completed reply"),
      { chatCompletionsFn: async () => new Response(source, { headers: { "Content-Type": "text/event-stream" } }) });
    assert.equal(result, true);assert.equal(cancelled, true);
    assert.equal(events.filter(event => event.type === "response.completed").length, 1);
    assert.equal(events.at(-1).data.response.output[0].content[0].text, "OK");
  }
});

test("Chat streaming never completes a tool outside an allowed list", async () => {
  for (const [parts, valid] of [[['read'], true], [['write'], false], [['read', 'er'], false]]) {
    const events = [];let failure;
    const wire = parts.map((name, index) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0,
      ...(index ? {} : { id: "call_1", type: "function" }), function: { name, ...(index ? {} : { arguments: "{}" }) } }] } }] })}\n\n`).join("") + 'data: [DONE]\n\n';
    const chat = { model: "m", messages: [], tools: ["read", "write"].map(name => ({ type: "function", function: { name } })),
      tool_choice: { type: "allowed_tools", allowed_tools: { mode: "required", tools: [{ type: "function", function: { name: "read" } }] } } };
    const result = await forwardToChat(chat, async (type, data) => events.push({ type, data }), () => {},
      (_status, _message, error) => { failure = error; },
      { chatCompletionsFn: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }) });
    assert.equal(result, valid);
    if (valid) assert.equal(events.find(event => event.type === "response.output_item.done").data.item.name, "read");
    else {
      assert.equal(failure.code, "upstream_tool_not_allowed");
      assert.equal(events.some(event => event.type === "response.output_item.done" || event.type === "response.completed"), false);
    }
  }
});

test("responsesToChat: preserves flat Responses function tools", () => {
  const converted = responsesToChat({
    model: "gpt-4o",
    input: "hello",
    tools: [{
      type: "function",
      name: "lookup",
      description: "Look something up",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      strict: true,
    }],
  });

  assert.deepEqual(converted.tools, [{
    type: "function",
    function: {
      name: "lookup",
      description: "Look something up",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      strict: true,
    },
  }]);
});

test("responsesToChat: preserves image detail", () => {
  const converted = responsesToChat({
    model: "gpt-4o",
    input: [{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "inspect" },
        { type: "input_image", image_url: "data:image/png;base64,YQ==", detail: "high" },
      ],
    }],
  });

  assert.deepEqual(converted.messages[0].content, [
    { type: "text", text: "inspect" },
    { type: "image_url", image_url: { url: "data:image/png;base64,YQ==", detail: "high" } },
  ]);
});

test("responsesToChat: preserves top-level and Anthropic base64 images as user image messages", () => {
  const converted = responsesToChat({
    model: "gpt-4o",
    input: [
      { type: "input_image", image_url: "data:image/png;base64,YQ==", detail: "high" },
      { type: "image_url", image_url: { url: "https://example.test/image.webp", detail: "low" } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "Yg==" } },
    ],
  });

  assert.deepEqual(converted.messages, [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,YQ==", detail: "high" } }] },
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/image.webp", detail: "low" } }] },
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,Yg==" } }] },
  ]);
});

test("prepareResponsesChatPayload fast-path serializes a 20MiB text Chat body only once", async () => {
  const largeText = "x".repeat(20 * 1024 * 1024);
  const body = {
    model: "gpt-4o",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: largeText }] }],
  };
  const originalStringify = JSON.stringify;
  let largeChatSerializations = 0;
  let responsesSerializations = 0;
  JSON.stringify = function countedStringify(value, ...args) {
    if (value?.messages?.[0]?.content === largeText) largeChatSerializations += 1;
    if (value?.input === body.input) responsesSerializations += 1;
    return originalStringify.call(this, value, ...args);
  };

  let payload;
  try {
    payload = await prepareResponsesChatPayload({ body, currentInputStart: 0 }, {
      payloadOptions: { maxBytes: 30 * 1024 * 1024 },
      stream: false,
    });
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(largeChatSerializations, 1);
  assert.equal(responsesSerializations, 0);
  assert.equal(payload.bodyText, originalStringify(payload.chatReq));
});

test("prepareResponsesChatPayload keeps trimming positive-saving history until the final Chat body fits", async () => {
  const historyImage = (digit) => ({
    type: "input_image",
    image_url: `data:image/png;base64,${String(digit).repeat(2000)}`,
  });
  const body = {
    model: "gpt-4o",
    input: [
      historyImage(1),
      historyImage(2),
      historyImage(3),
      { type: "function_call_output", call_id: "call_large", output: "x".repeat(2000) },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
  };

  const payload = await prepareResponsesChatPayload({ body, currentInputStart: 4 }, {
    payloadOptions: {
      maxBytes: 550,
      profiles: [],
      optimizeImage: async (dataUrl) => dataUrl,
    },
    stream: false,
  });

  assert.equal(payload.bodyBytes, Buffer.byteLength(payload.bodyText));
  assert.ok(payload.bodyBytes <= 550);
  assert.equal(body.input[4].content[0].text, "continue");
  assert.ok(body.input.slice(0, 3).every((item) => item.type === "message"));
  assert.match(body.input[3].output, /earlier tool output omitted/);
});

test("forwardToChat: emits stable mixed text and tool output indexes with usage", async () => {
  const chunks = [
    { model: "gpt-4o", choices: [{ delta: { content: "hello" } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "look", arguments: "{\"q\":" } }] } }] },
    { model: "gpt-4o", choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "up", arguments: "\"x\"}" } }] } }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 7 } } },
  ];
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  const events = [];
  let done = false;
  let failure = null;
  let releaseCalls = 0;

  await forwardToChat(
    { model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream_options: { opaque: "keep" } },
    async (event, data) => events.push({ event, data }),
    () => { done = true; },
    (statusCode, message) => { failure = { statusCode, message }; },
    {
      chatCompletionsFn: async (request) => {
        assert.deepEqual(request.stream_options, { opaque: "keep", include_usage: true });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
      releaseRequest: () => { releaseCalls += 1; },
    },
  );

  assert.equal(done, true);
  assert.equal(failure, null);
  assert.equal(releaseCalls, 1);
  const added = events.filter(({ event }) => event === "response.output_item.added");
  assert.deepEqual(added.map(({ data }) => data.output_index), [0, 1]);
  assert.deepEqual(added.map(({ data }) => data.item.type), ["message", "function_call"]);
  const completed = events.find(({ event }) => event === "response.completed").data.response;
  assert.deepEqual(completed.output.map((item) => item.type), ["message", "function_call"]);
  assert.equal(completed.output[1].name, "lookup");
  assert.equal(completed.output[1].arguments, "{\"q\":\"x\"}");
  assert.deepEqual(completed.usage, {
    input_tokens: 10,
    output_tokens: 4,
    total_tokens: 14,
    input_tokens_details: { cached_tokens: 7 },
  });
});

test("mixed reasoning and answer chunks retain the first answer fragment and final usage", async () => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: "internal", content: "19" } }] },
    { choices: [{ delta: { reasoning_content: "more", content: " items" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } },
  ];
  const source = structuredClone(chunks), events = [];
  const result = await forwardToChat({ model: "m", messages: [], stream: true }, async (type, data) => events.push({ type, data }), () => {}, () => { throw Error("stream should succeed"); },
    { chatCompletionsFn: async () => new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }) });
  assert.equal(result, true);assert.equal(events.filter(event => event.type === "response.output_text.delta").map(event => event.data.delta).join(""), "19 items");
  const completed = events.find(event => event.type === "response.completed").data.response;
  assert.equal(completed.output[0].content[0].text, "19 items");assert.equal(completed.usage.total_tokens, 8);assert.deepEqual(chunks, source);
});

test("chunked Chat thinking and text become distinct valid Responses events", async () => {
  const content = [{ type: "thinking", thinking: [{ type: "text", text: "fixture thought" }] },
    { type: "text", text: "fixture answer" }];
  const wire = "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n";
  const events = [];
  assert.equal(await forwardToChat({ model: "fixture", messages: [], stream: true },
    async (type, data) => events.push({ type, data }), () => {}, error => { throw error; },
    { chatCompletionsFn: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }) }), true);
  assert.equal(events.find(item => item.type === "response.reasoning_summary_text.delta").data.delta, "fixture thought");
  assert.equal(events.find(item => item.type === "response.output_text.delta").data.delta, "fixture answer");
  const completed = events.find(item => item.type === "response.completed").data.response;
  assert.equal(completed.output[0].summary[0].text, "fixture thought");
  assert.equal(completed.output[1].content[0].text, "fixture answer");
  const reasoning = completed.output[0].id;
  assert.match(reasoning, /^rs_ccdx_[a-f0-9]{32}$/);
  assert.equal(events.find(item => item.type === "response.output_item.added").data.item.id, reasoning);
  for (const { type, data } of events) if (type.startsWith("response.reasoning_summary")) assert.equal(data.item_id, reasoning);
});

test("forwardToChat: preserves streaming upstream errors", async () => {
  let failure;
  await forwardToChat(
    { model: "gpt-4o", messages: [] },
    async () => {},
    () => {},
    (statusCode, message) => { failure = { statusCode, message }; },
    { chatCompletionsFn: async () => new Response("rate limited", { status: 429 }) },
  );
  assert.deepEqual(failure, { statusCode: 429, message: "rate limited" });
});

test("forwardToChat cancels upstream without an error event when downstream closes", async () => {
  let cancelled = false;
  let done = false;
  let failure = null;
  const upstream = new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"unused"}}]}\n\n'));
    },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/event-stream" } });

  const result = await forwardToChat(
    { model: "gpt-4o", messages: [] },
    async () => false,
    () => { done = true; },
    (statusCode, message) => { failure = { statusCode, message }; },
    { chatCompletionsFn: async () => upstream },
  );

  assert.equal(result, false);
  assert.equal(cancelled, true);
  assert.equal(done, false);
  assert.equal(failure, null);
});

test("forwardToChat: emits a completed empty message for an empty successful stream", async () => {
  const events = [];
  await forwardToChat(
    { model: "gpt-4o", messages: [] },
    async (event, data) => events.push({ event, data }),
    () => {},
    () => assert.fail("empty stream should not fail"),
    { chatCompletionsFn: async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } }) },
  );

  const response = events.find(({ event }) => event === "response.completed").data.response;
  assert.equal(response.output.length, 1);
  assert.equal(response.output[0].type, "message");
  assert.equal(response.output[0].content[0].text, "");
});

test("empty reasoning does not introduce assistant turns or split parallel tool calls", () => {
  const call = id => ({ type: "function_call", call_id: id, name: "lookup", arguments: "{}" });
  const empty = { type: "reasoning", id: "reasoning_empty", summary: [], content: [], encrypted_content: null };
  const input = [call("a"), empty, call("b"), { type: "function_call_output", call_id: "a", output: "done" }, empty];
  const before = structuredClone(input), messages = responsesToChat({ model: "model", input }).messages;
  assert.equal(messages.length, 2);assert.deepEqual(messages[0].tool_calls.map(call => call.id), ["a", "b"]);
  assert.equal(messages[1].role, "tool");assert.deepEqual(input, before);
  assert.deepEqual(responsesToChat({ model: "model", input: [empty] }).messages, []);
  for (const item of [{ ...empty, summary: [{ type: "summary_text", text: "reason" }] }, { ...empty, encrypted_content: "opaque" },
    { ...empty, content: [{ type: "reasoning_text", text: "reason" }] }, { ...empty, extension: "unknown" }, { type: "reasoning", summary: null }])
    assert.throws(() => responsesToChat({ model: "model", input: [item] }), { code: "ccdx_responses_chat_incompatible" });
});

test("interleaved user and assistant messages inside answered tool calls are deferred together without inverting order", () => {
  const input = [
    { type: "message", role: "user", content: "start" },
    { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}" },
    { type: "message", role: "user", content: "queued follow-up" },
    { type: "message", role: "assistant", content: "intermediate note" },
    { type: "function_call_output", call_id: "call_1", output: "result-1" },
  ];
  const before = structuredClone(input);
  const { messages } = responsesToChat({ model: "model", input });
  assert.deepEqual(input, before);
  assert.deepEqual(messages.map(message => message.role), ["user", "assistant", "tool", "user", "assistant"]);
  assert.equal(messages[1].tool_calls?.[0]?.id, "call_1");
  assert.equal(messages[2].tool_call_id, "call_1");
  assert.equal(messages[3].content, "queued follow-up");
  assert.equal(messages[4].content, "intermediate note");

  // Also preserves parallel tool call adjacency when an assistant message sits between parallel calls.
  const parallel = [
    { type: "function_call", call_id: "call_a", name: "lookup", arguments: "{}" },
    { role: "assistant", content: "checking second" },
    { type: "function_call", call_id: "call_b", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "call_a", output: "ok-a" },
    { type: "function_call_output", call_id: "call_b", output: "ok-b" },
  ];
  const parallelMessages = responsesToChat({ model: "model", input: parallel }).messages;
  assert.deepEqual(parallelMessages.map(message => message.role), ["assistant", "tool", "tool", "assistant"]);
  assert.deepEqual(parallelMessages[0].tool_calls.map(call => call.id), ["call_a", "call_b"]);
  assert.equal(parallelMessages[3].content, "checking second");
});

test("the bridge accepts its own display summary in a later Gemini request", () => {
  const model = "gemini-4-neon";
  const output = chatToResponses({ model, choices: [{ finish_reason: "stop", message: { content: [
    { type: "thinking", thinking: "fixture summary" }, { type: "text", text: "first answer" },
  ] } }] }, model).output;
  output[0].content = null;
  output[0].encrypted_content = null;
  assert.deepEqual(responsesToChat({ model, input: [...output, { role: "user", content: "follow-up" }] }).messages,
    [{ role: "assistant", content: "first answer" }, { role: "user", content: "follow-up" }]);
  assert.throws(() => responsesToChat({ model, input: [{ ...output[0], encrypted_content: "fixture-opaque" }] }),
    { code: "ccdx_responses_chat_incompatible" });
});

test("Gemini Chat accepts data with no optional space and fails an answerless completion", async () => {
  const model = "gemini-4-neon";
  for (const [kind, line] of [
    ["answer", 'data:{"choices":[{"delta":{"content":"visible"},"finish_reason":"stop"}]}'],
    ["answer", 'data: {"model":"gemini-4-neon",\r\ndata: "choices":[{"delta":{"content":"visible"},"finish_reason":"stop"}]}'],
    ["summary only", 'data: {"choices":[{"delta":{"reasoning_content":"synthetic"},"finish_reason":"stop"}]}'],
  ]) {
    const events = [], errors = [];
    const ok = await forwardToChat({ model, messages: [] }, async (event, data) => events.push({ event, data }),
      () => {}, (status, _message, error) => errors.push({ status, code: error.code }), {
        chatCompletionsFn: async () => new Response(line + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
      });
    if (kind === "answer") {
      assert.equal(ok, true);
      assert.equal(events.at(-1).data.response.output[0].content[0].text, "visible");
    } else {
      assert.equal(ok, false);
      assert.equal(events.some(item => item.event === "response.completed"), false);
      assert.deepEqual(errors, [{ status: 502, code: "ccdx_chat_no_visible_output" }]);
    }
  }
});

test("Copilot Chat flattens only unmarked system text and keeps its order", () => {
  const plain=[{type:"input_text",text:"first"},{type:"input_text",text:"second"}];
  const marked=[plain[0],{...plain[1],cache_control:{type:"ephemeral"}}];
  const body={model:"fixture",input:[{role:"system",content:plain},{role:"system",content:marked},{role:"user",content:plain}]};
  const {messages}=responsesToChat(body,{flattenSystemText:true,cacheSupport:{cache_control:true}});
  assert.deepEqual(messages[0],{role:"system",content:"first\nsecond"});
  assert.deepEqual(messages[1].content[1].cache_control,{type:"ephemeral"});
  assert.equal(messages[2].content.length,2);
});

test("Chat conversion preserves reasoning effort, validates advertised levels and rejects lost semantics", () => {
  const base = { model: "synthetic-chat", input: "hello" };
  for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(responsesToChat({ ...base, reasoning: { effort } }).reasoning_effort, effort);
  }
  assert.equal(responsesToChat(base).reasoning_effort, undefined);
  const tool = { type: "function", name: "lookup", parameters: { type: "object" } };
  assert.deepEqual(responsesToChat({ ...base, tools: [tool], tool_choice: { type: "function", name: "lookup" } }).tool_choice,
    { type: "function", function: { name: "lookup" } });
  for (const choice of ["auto", "none", "required"]) assert.equal(responsesToChat({ ...base, tools: [tool], tool_choice: choice }).tool_choice, choice);
  assert.equal(responsesToChat({ ...base, tool_choice: "auto", parallel_tool_calls: true }).tool_choice, undefined);
  assert.equal(responsesToChat({ ...base, tool_choice: "auto", parallel_tool_calls: true }).parallel_tool_calls, undefined);
  assert.equal(responsesToChat({ ...base, tools: [], tool_choice: "none", parallel_tool_calls: false }).tool_choice, undefined);
  assert.equal(responsesToChat({ ...base, tools: [], tool_choice: "none", parallel_tool_calls: false }).parallel_tool_calls, undefined);
  assert.equal(responsesToChat({ ...base, tool_choice: "required" }).tool_choice, "required");
  for (const invalid of [{ tools: {} }, { tools: [null] }, { tools: [{ type: "function" }] }, { tools: [tool], tool_choice: { type: "function", name: "missing" } },
    { tool_choice: "web_search" }, { reasoning: { effort: "future" } }, { text: { format: { type: "unknown" } } }]) {
    assert.throws(() => responsesToChat({ ...base, ...invalid }), error => error.code === "ccdx_responses_chat_incompatible");
  }
  assert.throws(() => responsesToChat({ ...base, reasoning: { effort: "high" } }, { reasoningEfforts: ["low"] }), /reasoning effort/);
  assert.equal(responsesToChat({ ...base, reasoning: { effort: "low" } }, { reasoningEfforts: ["low"] }).reasoning_effort, "low");
  assert.equal(responsesToChat({ ...base, text: { format: { type: "text" } } }).response_format, undefined);
});

test("forwardToChat: streaming length and content_filter finish reasons remain incomplete", async () => {
  for (const [finishReason, reason] of [["length", "max_output_tokens"], ["content_filter", "content_filter"]]) {
    const events = [];
    const wire = [
      { choices: [{ delta: { content: "partial" } }] },
      { choices: [{ delta: {}, finish_reason: finishReason }] },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
    const result = await forwardToChat(
      { model: "gpt-4o", messages: [] },
      async (event, data) => { events.push({ event, data }); },
      () => {},
      () => assert.fail("known incomplete finish reason must not become a transport error"),
      { chatCompletionsFn: async () => new Response(wire, { headers: { "Content-Type": "text/event-stream" } }) },
    );
    assert.equal(result, false);
    assert.equal(events.some(({ event }) => event === "response.completed"), false);
    const terminal = events.find(({ event }) => event === "response.incomplete")?.data.response;
    assert.equal(terminal?.status, "incomplete");
    assert.deepEqual(terminal?.incomplete_details, { reason });
    assert.equal(terminal?.output[0]?.status, "incomplete");
  }
});

test("forwardToChat preserves error statusCode and origin from upstream transport or privacy", async () => {
  let failed;
  await forwardToChat(
    { model: "gpt-4o", messages: [] },
    async () => {},
    () => {},
    (statusCode, message, detail) => { failed = { statusCode, message, detail }; },
    { chatCompletionsFn: async () => {
      throw Object.assign(new Error("Local privacy check timed out"), { statusCode: 503, origin: "privacy", code: "ccdx_privacy_check_timeout" });
    } },
  );
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.detail?.origin, "privacy");
  assert.match(failed.message, /privacy/i);
});

test("Chat-to-Responses stamps commentary/final_answer phase and echoes previous_response_id", async () => {
  // 1) Streaming progress text followed by a named tool call -> commentary, omitted on output_item.added.
  const commentaryEvents = [];
  const commentaryWire = [
    { choices: [{ delta: { content: "Listing src files." } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ls", type: "function", function: { name: "list_dir", arguments: "{\"path\":\"src\"}" } }] }, finish_reason: "tool_calls" }] },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  await forwardToChat(
    { model: "gpt-4o", messages: [], tools: [{ type: "function", function: { name: "list_dir" } }] },
    async (event, data) => { commentaryEvents.push({ event, data }); },
    () => {},
    (status, message) => assert.fail(`unexpected error ${status}: ${message}`),
    {
      previousResponseId: "resp_prev_commentary",
      chatCompletionsFn: async () => new Response(commentaryWire, { headers: { "Content-Type": "text/event-stream" } }),
    },
  );
  const created = commentaryEvents.find(({ event }) => event === "response.created")?.data.response;
  assert.equal(created.previous_response_id, "resp_prev_commentary");
  const addedMessage = commentaryEvents.find(({ event, data }) => event === "response.output_item.added" && data.item?.type === "message")?.data.item;
  assert.equal(addedMessage.phase, undefined);
  const doneMessage = commentaryEvents.find(({ event, data }) => event === "response.output_item.done" && data.item?.type === "message")?.data.item;
  assert.equal(doneMessage.phase, "commentary");
  const completed = commentaryEvents.find(({ event }) => event === "response.completed")?.data.response;
  assert.equal(completed.previous_response_id, "resp_prev_commentary");
  assert.equal(completed.output[0].phase, "commentary");
  assert.equal(completed.output[1].phase, undefined);

  // 2) Streaming stop-finished answer without later tools -> final_answer; length truncation -> omitted.
  for (const [finishReason, expectedPhase] of [["stop", "final_answer"], ["length", undefined]]) {
    const events = [];
    const wire = [
      { choices: [{ delta: { content: "Answer text." } }] },
      { choices: [{ delta: {}, finish_reason: finishReason }] },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
    await forwardToChat(
      { model: "gpt-4o", messages: [] },
      async (event, data) => { events.push({ event, data }); },
      () => {},
      (status, message) => assert.fail(`unexpected error ${status}: ${message}`),
      { chatCompletionsFn: async () => new Response(wire, { headers: { "Content-Type": "text/event-stream" } }) },
    );
    const terminal = events.find(({ event }) => event === "response.completed" || event === "response.incomplete")?.data.response;
    assert.equal(terminal.previous_response_id, null);
    assert.equal(terminal.output[0].phase, expectedPhase);
  }

  // 3) Non-streaming chatToResponses mirrors commentary / final_answer / omitted phase and previous_response_id.
  const unaryCommentary = chatToResponses({
    model: "gpt-4o",
    choices: [{
      finish_reason: "tool_calls",
      message: {
        content: "Checking now.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "check", arguments: "{}" } }],
      },
    }],
  }, "gpt-4o", { previousResponseId: "resp_prev_unary" });
  assert.equal(unaryCommentary.previous_response_id, "resp_prev_unary");
  assert.equal(unaryCommentary.output[0].phase, "commentary");
  assert.equal(unaryCommentary.output[1].phase, undefined);

  const unaryFinal = chatToResponses({
    model: "gpt-4o",
    choices: [{ finish_reason: "stop", message: { content: "All set." } }],
  }, "gpt-4o");
  assert.equal(unaryFinal.previous_response_id, null);
  assert.equal(unaryFinal.output[0].phase, "final_answer");

  const unaryTruncated = chatToResponses({
    model: "gpt-4o",
    choices: [{ finish_reason: "length", message: { content: "Cut off" } }],
  }, "gpt-4o");
  assert.equal(unaryTruncated.output[0].phase, undefined);
});
