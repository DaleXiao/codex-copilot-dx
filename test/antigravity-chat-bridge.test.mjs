import test from "node:test";
import assert from "node:assert/strict";
import { antigravityToChat, chatStreamToAntigravity, chatToAntigravity, gemini4SmallOutputEffort, parseAntigravityJSON, validateAntigravityChatHistory } from "../src/antigravity-chat-bridge.mjs";
import { compatibleOpaqueReasoningModel, createAntigravityOpaqueReasoning } from "../src/antigravity-opaque-reasoning.mjs";
import { copilotGatewayHistory } from "../src/antigravity-history.mjs";
import { antigravityChatRequest, retainAntigravityChatMessages } from "../src/antigravity-chat-request.mjs";

test("Gemini generation controls accept equivalent JSON number spellings", () => {
  const request = parseAntigravityJSON('{"contents":[{"role":"user","parts":[{"text":"fixture"}]}],"generationConfig":{"candidateCount":1.0,"temperature":1.0,"topP":0.50,"maxOutputTokens":1e3,"thinkingConfig":{"thinkingBudget":1e3}}}');
  const { chat } = antigravityToChat(request, { model: "fixture", effort: "high" });
  assert.equal(chat.temperature, 1);
  assert.equal(chat.top_p, 0.5);
  assert.equal(chat.max_completion_tokens, 1000);
  request.generationConfig.candidateCount = JSON.rawJSON("2.0");
  assert.throws(() => antigravityToChat(request, { model: "fixture", effort: "high" }), { statusCode: 400 });
});

test("chunked Chat content projects thinking and visible text in order", async () => {
  const content = [{ type: "thinking", thinking: [{ type: "text", text: "fixture thought" }] },
    { type: "text", text: "fixture answer" }];
  const expected = [{ text: "fixture thought", thought: true }, { text: "fixture answer" }];
  assert.deepEqual(chatToAntigravity({ choices: [{ message: { content }, finish_reason: "stop" }] }, new Map()).candidates[0].content.parts, expected);
  const wire = "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n";
  const parts = [];
  for await (const event of chatStreamToAntigravity(new Response(wire), new Map())) parts.push(...(event.response?.candidates?.[0]?.content?.parts || []));
  assert.deepEqual(parts, expected);
});

test("native zero-argument object schemas retain the explicit properties required by Copilot", () => {
  const parameters = { type: "OBJECT", properties: { options: { type: "OBJECT" }, name: { type: "STRING" } } };
  const request = { contents: [{ role: "user", parts: [{ text: "fixture" }] }], tools: [{ functionDeclarations: [
    { name: "list_plugin_accounts", parameters: { type: "OBJECT" } },
    { name: "configure", parameters },
  ] }] };
  const before = structuredClone(request), { chat } = antigravityToChat(request, { model: "gemini-4-carbon", effort: "high" });
  assert.deepEqual(chat.tools[0].function.parameters, { type: "object", properties: {} });
  assert.deepEqual(chat.tools[1].function.parameters.properties.options, { type: "object", properties: {} });
  assert.deepEqual(chat.tools[1].function.parameters.properties.name, { type: "string" });
  assert.deepEqual(request, before);
});

const declaration = { name: "view_file", description: "Read a file", parameters: { type: "OBJECT", properties: {
  AbsolutePath: { type: "STRING" }, offset: { type: "INTEGER" }, mode: { type: "STRING", enum: ["UPPER", "lower"] },
}, required: ["AbsolutePath"] } };

test("Antigravity keeps thought and answer fragments from the same upstream chunk", async () => {
  const events = [{ choices: [{ delta: { reasoning_content: "working", content: "19" } }] },
    { choices: [{ delta: { content: " items" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }];
  const response = new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n");
  const parts = [];let usage;
  for await (const event of chatStreamToAntigravity(response, new Map(), { onUsage: value => { if (value.usage) usage = value.usage; } })) parts.push(...(event.response?.candidates?.[0]?.content?.parts || []));
  assert.equal(parts.filter(part => !part.thought).map(part => part.text).join(""), "19 items");
  assert.equal(parts.filter(part => part.thought).map(part => part.text).join(""), "working");assert.equal(usage.total_tokens, 8);
});

test("Gemini history retains tool IDs, large integers, images, and declared schema", () => {
  const request = parseAntigravityJSON(`{"systemInstruction":{"role":"user","parts":[{"text":"system"}]},"contents":[
    {"role":"user","parts":[{"text":"inspect"},{"inlineData":{"mimeType":"image/png","data":"aGVsbG8="}}]},
    {"role":"model","parts":[{"functionCall":{"id":"call-one","name":"view_file","args":{"AbsolutePath":"/tmp/a","offset":9007199254740993}}}]},
    {"role":"model","parts":[{"functionResponse":{"id":"call-one","name":"view_file","response":{"output":"ok","size":9007199254740993}}}]}
  ],"generationConfig":{"maxOutputTokens":64000,"thinkingConfig":{"includeThoughts":true,"thinkingBudget":0}}}`);
  request.tools = [{ functionDeclarations: [declaration] }];
  const { chat } = antigravityToChat(request, { model: "gemini-4-carbon", effort: "high" });
  assert.equal(chat.messages[0].content, "system");
  assert.deepEqual(chat.messages[1].content, [{ type: "text", text: "inspect" }, { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }]);
  assert.equal(chat.messages[2].tool_calls[0].id, "call-one");
  assert.match(chat.messages[2].tool_calls[0].function.arguments, /9007199254740993/);
  assert.match(chat.messages[3].content, /9007199254740993/);
  assert.equal(chat.messages[3].tool_call_id, "call-one");
  assert.equal(chat.tools[0].function.parameters.type, "object");
  assert.deepEqual(chat.tools[0].function.parameters.properties.mode.enum, ["UPPER", "lower"]);
  assert.equal(chat.max_completion_tokens, 64000);
  assert.equal(chat.reasoning_effort, "high");
});

test("Chat tool calls restore their original names and exact arguments", () => {
  const tool = { name: "plugin.example/read", parameters: { type: "OBJECT", properties: {} } };
  const { chat, originalNames } = antigravityToChat({ contents: [{ role: "user", parts: [{ text: "read" }] }], tools: [{ functionDeclarations: [tool] }] }, { model: "gemini-4-argon", stream: false });
  const alias = chat.tools[0].function.name;
  const result = chatToAntigravity({ choices: [{ finish_reason: "tool_calls", message: { content: null,
    tool_calls: [{ id: "call-two", function: { name: alias, arguments: '{"number":9007199254740993,"_id":"item","_meta":{"__typename":"Record"}}' } }] } }] }, originalNames);
  assert.equal(result.candidates[0].content.parts[0].functionCall.name, tool.name);
  assert.match(JSON.stringify(result), /9007199254740993/);
  const { args } = result.candidates[0].content.parts[0].functionCall;
  assert.equal(args._id, "item");
  assert.deepEqual(args._meta, { __typename: "Record" });
  assert.throws(() => chatToAntigravity({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "call-two", function: { name: alias, arguments: "{" } }] } }] }, originalNames), /arguments/);
});

test("unsupported tools, unmatched history, and denied tool calls fail explicitly", () => {
  const user = { role: "user", parts: [{ text: "hi" }] };
  assert.throws(() => antigravityToChat({ contents: [user], tools: [{ googleSearch: {} }] }, { model: "fixture" }), /cannot be represented/);
  assert.throws(() => antigravityToChat({ contents: [user, { role: "user", parts: [{ functionResponse: { name: "view_file", response: { output: "ok" } } }] }] }, { model: "fixture" }), /no matching call/);
  const { originalNames } = antigravityToChat({ contents: [user], tools: [{ functionDeclarations: [declaration] }], toolConfig: { functionCallingConfig: { mode: "NONE" } } }, { model: "fixture" });
  assert.throws(() => chatToAntigravity({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "a", function: { name: "view_file", arguments: "{}" } }] } }] }, originalNames), /function call/);
});

test("native token budgets require an explicit advertised Copilot effort", () => {
  const request = { contents: [{ role: "user", parts: [{ text: "hello" }] }],
    generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } } };
  assert.throws(() => antigravityToChat(request, { model: "gemini-4-carbon" }), /reasoning configuration/);
  assert.equal(antigravityToChat(request, { model: "gemini-4-carbon", effort: "high" }).chat.reasoning_effort,"high");
});

test("unsupported attachments are refused rather than silently omitted", () => {
  const request = { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "Zml4dHVyZQ==" } }] }] };
  assert.throws(()=>antigravityToChat(request,{model:"gemini-4-carbon"}),/not supported/);
  request.contents[0].parts[0].inlineData.mimeType="audio/wav";
  assert.throws(() => antigravityToChat(request, { model: "gemini-4-carbon" }), /not supported/);
});

test("unsupported Gemini parts identify the form and position without echoing part data", () => {
  const fixtures = [
    [{ fileData: { fileUri: "https://fixture.invalid/file" } }, "ccdx_antigravity_file_reference"],
    [{ file_data: { file_uri: "fixture-path" } }, "ccdx_antigravity_file_reference"],
    [{ text: "fixture", partMetadata: { "fixture-key": "fixture-value" } }, "ccdx_antigravity_part_metadata"],
    [{ text: "fixture", "fixture-key": "fixture-value" }, "ccdx_antigravity_message_part"],
  ];
  for (const [part, code] of fixtures) {
    assert.throws(() => antigravityToChat({ contents: [
      { role: "user", parts: [{ text: "fixture" }] },
      { role: "model", parts: [{ text: "fixture" }, part] },
    ] }, { model: "gemini-4-carbon" }), error => {
      assert.equal(error.code, code);
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /^Message 2, part 2\./);
      assert.doesNotMatch(error.message, /fixture/);
      return true;
    });
  }
});

test("tool-turn provenance expires and cannot be recovered from a new empty cache",()=>{
  let time=0;
  const cache=createAntigravityOpaqueReasoning({now:()=>time});
  const scope=["fixture-account","fixture-model","fixture-conversation"];
  const calls=[{id:"fixture-call",name:"lookup",args:{key:42}}];
  cache.remember(scope,calls);
  assert.equal(cache.matchesToolTurn(scope,calls),true);
  assert.equal(createAntigravityOpaqueReasoning().matchesToolTurn(scope,calls),false);
  time=60*60*1000;
  assert.equal(cache.matchesToolTurn(scope,calls),false);
});

test("missing tool IDs recover only from one complete, scoped tool-turn record",()=>{
  let time=0;
  const cache=createAntigravityOpaqueReasoning({now:()=>time});
  const scope=["fixture-account","fixture-model","fixture-conversation"];
  const first={id:"issued-one",name:"lookup",args:{path:"first",limit:1}};
  const second={id:"issued-two",name:"lookup",args:{path:"second",limit:1}};
  const idless={name:"lookup",args:{limit:1,path:"second"}};
  cache.remember(scope,[first,second]);
  const recovered=cache.recoverToolTurn(scope,[idless,first]);
  assert.equal(recovered.get(idless),second.id);
  assert.equal(cache.recoverToolTurn(scope,[idless]),null);
  assert.equal(cache.recoverToolTurn(scope,[idless,{...first,id:"made-up"}]),null);
  assert.equal(cache.recoverToolTurn(scope,[{...idless,args:{path:"changed",limit:1}},first]),null);
  for(const i of [0,1,2])assert.equal(cache.recoverToolTurn(scope.map((part,index)=>i===index?"other":part),[idless,first]),null);
  cache.remember(scope,[first,{...second,id:"issued-three"}]);
  assert.equal(cache.recoverToolTurn(scope,[idless,first]),null);
  time=60*60*1000;
  assert.equal(cache.recoverToolTurn(scope,[idless,first]),null);
});

test("a signed tool pair without IDs recovers the original IDs in the outbound copy",()=>{
  const cache=createAntigravityOpaqueReasoning();
  const scope=["fixture-account","fixture-model","fixture-conversation"];
  const issued={id:"issued-call",name:"lookup",args:{path:"fixture"}};
  cache.remember(scope,[issued]);
  const request={contents:[
    {role:"user",parts:[{text:"fixture"}]},
    {role:"model",parts:[{functionCall:{name:issued.name,args:issued.args},thoughtSignature:"fixture-signature"}]},
    {role:"user",parts:[{functionResponse:{name:issued.name,response:{result:"fixture"}}}]},
  ]};
  const before=structuredClone(request);
  const {chat}=antigravityToChat({...request,contents:copilotGatewayHistory(request.contents).contents},{model:"fixture-model",
    verifyTools:parts=>cache.recoverToolTurn(scope,parts.map(part=>part.functionCall))});
  assert.equal(chat.messages[1].tool_calls[0].id,issued.id);
  assert.equal(chat.messages[2].tool_call_id,issued.id);
  assert.doesNotMatch(JSON.stringify(chat),/fixture-signature/);
  assert.deepEqual(request,before);
});

test("authenticated adjacent model fragments restore one complete tool group",()=>{
  const cache=createAntigravityOpaqueReasoning(), scope=["account","model","conversation"];
  const calls=[
    {id:"issued-one",name:"lookup",args:{index:1,thoughtSignature:"business argument"}},
    {id:"issued-two",name:"inspect",args:{index:2}},
  ];
  cache.remember(scope,calls);
  const contents=[
    {role:"user",parts:[{text:"fixture"}]},
    {role:"model",parts:[{functionCall:{name:"lookup",args:calls[0].args},thoughtSignature:"fixture"}]},
    {role:"model",parts:[{functionCall:{name:"inspect",args:{index:2}}}]},
    {role:"user",parts:calls.map(({name})=>({functionResponse:{name,response:{ok:true}}}))},
  ];
  const options={model:"fixture-chat", verifyTools:parts=>cache.recoverToolTurn(scope,parts.flatMap(part=>part.functionCall?[part.functionCall]:[]))};
  const convert=history=>antigravityToChat({contents:copilotGatewayHistory(history).contents},options).chat;
  const chat=convert(contents);
  assert.equal(chat.messages.filter(message=>message.role==="assistant").length,1);
  assert.deepEqual(chat.messages[1].tool_calls.map(call=>call.id),["issued-one","issued-two"]);
  assert.equal(JSON.parse(chat.messages[1].tool_calls[0].function.arguments).thoughtSignature,"business argument");
  assert.deepEqual(chat.messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["issued-one","issued-two"]);
  const separated=[...contents.slice(0,2),{role:"user",parts:[{text:"another turn"}]},...contents.slice(2)];
  assert.throws(()=>convert(separated),{code:"ccdx_antigravity_continuation_tool_origin"});
  const moved=[contents[0],{role:"model",parts:[{thought_signature:"other"},...contents.slice(1,3).flatMap(item=>item.parts)]},contents[3]];
  assert.deepEqual(convert(moved),chat);
});

test("Copilot text history is equivalent across fragment and signature placement variants",()=>{
  const thought={text:"private channel",thought:true}, left={text:"Exact "}, right={text:"spaces\nand order."};
  const model=(...parts)=>({role:"model",parts});
  const user=text=>({role:"user",parts:[{text}]});
  const original=[model(thought,left,right)];
  const variants=[
    original,
    [model({...thought,thoughtSignature:"on thought"},left),model(right)],
    [model({thought_signature:"before"}),model(thought),model(left),model({...right,thoughtSignature:"at end"})],
    [model(thought,left,{text:"",thought:true,thought_signature:"in between"}),model(right),model({thoughtSignature:"alone"})],
    [model(thought,{text:left.text+right.text})],
  ];
  const convert=parts=>antigravityToChat({contents:copilotGatewayHistory([user("question"),...parts,user("continue")]).contents},{model:"fixture"}).chat;
  for(const parts of variants)assert.deepEqual(convert(parts),convert(original));
  assert.equal(convert(original).messages[1].content,"Exact spaces\nand order.");
  assert.equal(convert(original).messages[1].reasoning_content,"private channel");
  assert.deepEqual(convert([model(thought,{...left,thoughtSignature:{},thought_signature:null},right)]),convert(original));
});

test("gateway tool results use explicit IDs regardless of order and refuse ambiguous missing IDs",()=>{
  const contents=[
    {role:"model",parts:["a","b"].map(id=>({functionCall:{id,name:"lookup",args:{}}}))},
    {role:"user",parts:["b","a"].map(id=>({functionResponse:{id,name:"lookup",response:{value:id}}}))},
  ];
  const options={model:"fixture-chat", verifyTools:()=>true};
  const {chat}=antigravityToChat({contents},options);
  assert.deepEqual(chat.messages.filter(message=>message.role==="tool").map(message=>
    [message.tool_call_id,JSON.parse(message.content).value]),[["b","b"],["a","a"]]);
  for(const part of contents[1].parts)delete part.functionResponse.id;
  assert.throws(()=>antigravityToChat({contents},options),{code:"ccdx_antigravity_ambiguous_tool_result"});
});

test("signed same-name results reserve later explicit IDs before pairing a missing one",()=>{
  const cache=createAntigravityOpaqueReasoning();
  const scope=["fixture-account","fixture-model","fixture-conversation"];
  const issued=["issued-one","issued-two"].map((id,index)=>({id,name:"lookup",args:{index}}));
  cache.remember(scope,issued);
  const request={contents:[
    {role:"model",parts:issued.map(({name,args},index)=>({functionCall:{name,args},...(index===0?{thoughtSignature:"fixture-signature"}:{})}))},
    {role:"user",parts:[{functionResponse:{name:"lookup",response:{value:"second"}}}]},
    {role:"user",parts:[{functionResponse:{id:"issued-one",name:"lookup",response:{value:"first"}}}]},
  ]};
  const options={model:"fixture-model",
    verifyTools:parts=>cache.recoverToolTurn(scope,parts.map(part=>part.functionCall))};
  const before=structuredClone(request);
  const convert=()=>antigravityToChat({...request,contents:copilotGatewayHistory(request.contents).contents},options);
  const {chat}=convert();
  assert.deepEqual(chat.messages.filter(message=>message.role==="tool").map(message=>
    [message.tool_call_id,JSON.parse(message.content).value]),[["issued-two","second"],["issued-one","first"]]);
  assert.deepEqual(request,before);

  delete request.contents[2].parts[0].functionResponse.id;
  assert.throws(convert,{code:"ccdx_antigravity_ambiguous_tool_result"});
});

test("an HTTP 200 Chat response with an error finish is classified as an upstream failure", async () => {
  const error = { code: "ccdx_antigravity_upstream_finish_error", statusCode: 502, origin: "upstream_event" };
  const choice = { finish_reason: "error" };
  assert.throws(() => chatToAntigravity({ choices: [choice] }, new Map()), error);
  const response = new Response('data: '+JSON.stringify({ choices: [choice] })+'\n\ndata: [DONE]\n\n');
  const frames = [];
  await assert.rejects(async () => { for await (const event of chatStreamToAntigravity(response, new Map())) frames.push(event); }, error);
  assert.equal(response.status, 200);
  assert.deepEqual(frames, []);
});

test("stream emits text promptly and reconstructs split tool arguments without losing integers", async () => {
  const { originalNames } = antigravityToChat({ contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ functionDeclarations: [declaration] }] }, { model: "fixture" });
  const events = [
    { choices: [{ delta: { content: "hello" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-three", function: { name: "view_", arguments: '{"offset":9007199' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "file", arguments: "254740993}" } }] }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
  ];
  const encoder = new TextEncoder(), response = new Response(new ReadableStream({ start(controller) {
    for (const event of events) controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));controller.close();
  } }));
  const chunks = [];for await (const chunk of chatStreamToAntigravity(response, originalNames)) chunks.push(chunk);
  assert.equal(chunks[0].response.candidates[0].content.parts[0].text, "hello");
  const part = chunks[1].response.candidates[0].content.parts[0].functionCall;
  assert.equal(part.name, "view_file");assert.equal(part.id, "call-three");
  assert.match(JSON.stringify(part.args), /9007199254740993/);
  assert.equal(chunks.at(-1).response.candidates[0].finishReason, "STOP");
  assert.equal(chunks.at(-1).response.usageMetadata.totalTokenCount, 13);
});

test("stream rejects an incomplete upstream response", async () => {
  const response = new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  const received = [];
  await assert.rejects(async () => { for await (const value of chatStreamToAntigravity(response, new Map())) received.push(value); }, /ended before completion/);
  assert.equal(received[0].response.candidates[0].content.parts[0].text, "partial");
});

test("a text-only turn rejects source tool calls as soon as they arrive", async () => {
  const frame = { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "lookup" } }] } }] };
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)); },
  }));
  const stream = chatStreamToAntigravity(response, new Map([["lookup", "lookup"]]), { toolsAllowed: false });
  await assert.rejects(stream.next(), /tools were disabled/);
});

test("stream exposes upstream error details and does not invent a successful finish", async () => {
  const response = new Response('data: {"error":{"type":"rate_limit_error","message":"capacity unavailable"}}\n\n');
  await assert.rejects(async () => { for await (const _ of chatStreamToAntigravity(response, new Map())) {} }, /capacity unavailable/);
});

test("stream forwards text before the upstream finishes", async () => {
  const encoder = new TextEncoder();let writer;
  const response = new Response(new ReadableStream({ start(controller) { writer = controller; } }));
  const iterator = chatStreamToAntigravity(response, new Map());
  writer.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"early"}}]}\n\n'));
  const first = await iterator.next();
  assert.equal(first.value.response.candidates[0].content.parts[0].text, "early");
  writer.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  writer.close();
  assert.equal((await iterator.next()).value.response.candidates[0].finishReason, "STOP");
  assert.equal((await iterator.next()).done, true);
});

test("nullable tool deltas leave an in-progress Chat tool intact for Antigravity", async () => {
  const event = (delta, finish_reason) => "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n";
  const source = event({ tool_calls: [{ index: 0, id: "fixture-call", function: { name: "lookup", arguments: '{"value":' } }] }) +
    event({ function_call: null, tool_calls: null }) +
    event({ tool_calls: [{ index: 0, function: { arguments: "17}" } }] }, "tool_calls") + "data: [DONE]\n\n";
  const frames = [];let progress = 0;
  for await (const chunk of chatStreamToAntigravity(new Response(source), new Map([["lookup", "lookup"]]), {
    onProgress: () => { progress++; },
  })) frames.push(chunk.response.candidates[0]);
  assert.deepEqual(frames[0].content.parts, [{ functionCall: { id: "fixture-call", name: "lookup", args: { value: 17 } } }]);
  assert.equal(frames[1].finishReason, "STOP");
  assert.equal(progress, 2);
  await assert.rejects(async () => {
    for await (const _ of chatStreamToAntigravity(new Response(event({ tool_calls: {} })), new Map())) {}
  }, /Invalid upstream Chat tool calls/);
});

test("thinking-only success is not reported as a completed answer", async () => {
  const source = 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}],"usage":{"completion_tokens":9,"reasoning_tokens":8}}\n\ndata: [DONE]\n\n';
  const diagnostic = /no text or tool calls \(output tokens: 9, reasoning tokens: 8\)/;
  await assert.rejects(async () => { for await (const _ of chatStreamToAntigravity(new Response(source), new Map())) {} }, diagnostic);
  assert.throws(() => chatToAntigravity({ choices: [{ finish_reason: "stop", message: { reasoning_content: "thinking" } }],
    usage: { completion_tokens: 9, reasoning_tokens: 8 } }, new Map()), diagnostic);
});

test("schemaForChat supports boolean sub-schemas, array types, tuple items, nullable, and union object roots", () => {
  const request = {
    contents: [{ role: "user", parts: [{ text: "fixture" }] }],
    tools: [{
      functionDeclarations: [
        {
          name: "union_tool",
          parameters: {
            type: "OBJECT",
            required: ["id"],
            anyOf: [
              { properties: { id: { type: "STRING" } }, additionalProperties: false },
              { properties: { id: { type: "INTEGER" } }, additionalProperties: true },
            ],
          },
        },
        {
          name: "rich_schema",
          parameters: {
            type: "OBJECT",
            additionalProperties: false,
            properties: {
              tag: { type: ["STRING", "NULL"] },
              pair: { type: "ARRAY", items: [{ type: "STRING" }, { type: "INTEGER" }] },
              label: { type: "STRING", enum: ["a", "b"], nullable: true },
              nonNull: { type: "NUMBER", nullable: false },
              either: { anyOf: [true, { type: "STRING" }], nullable: true },
              refField: { description: "ref", $ref: "#/$defs/Item", nullable: true },
              dep: { type: "OBJECT", properties: { a: { type: "STRING" } }, dependencies: { a: ["b"], b: { type: "OBJECT", properties: { c: { type: "BOOLEAN" } } } } },
            },
          },
        },
      ],
    }],
  };
  const { chat } = antigravityToChat(request, { model: "gemini-4-carbon", effort: "high" });
  const unionParams = chat.tools[0].function.parameters;
  assert.equal(Object.hasOwn(unionParams, "properties"), false);
  assert.equal(unionParams.type, "object");
  assert.deepEqual(unionParams.required, ["id"]);
  assert.equal(unionParams.anyOf[0].additionalProperties, false);
  assert.equal(unionParams.anyOf[1].additionalProperties, true);

  const richParams = chat.tools[1].function.parameters;
  assert.equal(richParams.additionalProperties, false);
  assert.deepEqual(richParams.properties.tag, { type: ["string", "null"] });
  assert.deepEqual(richParams.properties.pair, { type: "array", items: [{ type: "string" }, { type: "integer" }] });
  assert.deepEqual(richParams.properties.label, { type: ["string", "null"], enum: ["a", "b", null] });
  assert.deepEqual(richParams.properties.nonNull, { type: "number" });
  assert.deepEqual(richParams.properties.either, { anyOf: [true, { type: "string" }, { type: "null" }] });
  assert.deepEqual(richParams.properties.refField, { description: "ref", anyOf: [{ $ref: "#/$defs/Item" }, { type: "null" }] });
  assert.deepEqual(richParams.properties.dep.dependencies, { a: ["b"], b: { type: "object", properties: { c: { type: "boolean" } } } });
});

test("Gemini 4 small output budgets use low effort when unspecified or on background fallback without overriding explicit agent choices", () => {
  const small = { contents: [{ role: "user", parts: [{ text: "Title this chat" }] }], generationConfig: { maxOutputTokens: 256 } };
  assert.equal(antigravityToChat(small, { model: "gemini-4-carbon" }).chat.reasoning_effort, "low");
  assert.equal(antigravityToChat(small, { model: "gemini-4-carbon", effort: "high" }).chat.reasoning_effort, "high");
  assert.equal(antigravityToChat(small, { model: "gemini-4-neon", effort: "high", background: true }).chat.reasoning_effort, "low");
  assert.equal(antigravityToChat(small, { model: "gemini-4-neon", effort: "high", background: true, reasoningEfforts: ["high", "xhigh"] }).chat.reasoning_effort, "high");
  assert.equal(antigravityToChat({ ...small, generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingLevel: "HIGH" } } }, { model: "gemini-4-carbon", background: true }).chat.reasoning_effort, "high");
  assert.equal(antigravityToChat({ ...small, generationConfig: { maxOutputTokens: 4096 } }, { model: "gemini-4-carbon" }).chat.reasoning_effort, undefined);
  assert.equal(antigravityToChat(small, { model: "gemini-3.1-pro" }).chat.reasoning_effort, undefined);
  assert.equal(gemini4SmallOutputEffort("gemini-4-carbon", 0, { reasoningEfforts: ["low", "high"] }), undefined);
  assert.equal(gemini4SmallOutputEffort("gemini-4-carbon", 2048, { reasoningEfforts: ["low", "high"] }), "low");
  assert.equal(gemini4SmallOutputEffort("gemini-4-carbon", 2049, { reasoningEfforts: ["low", "high"] }), undefined);
});

test("validateAntigravityChatHistory verifies tool origin and call/response pairing without rebuilding Chat payloads", () => {
  let verified = 0;
  const paired = {
    contents: [
      { role: "user", parts: [{ text: "check" }, { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } }] },
      { role: "model", parts: [{ text: "thinking", thought: true }, { functionCall: { id: "call-1", name: "read_file", args: { path: "a.md" } } }] },
      { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { ok: true } } }] },
    ],
  };
  validateAntigravityChatHistory(paired, { verifyTools: () => { verified++; return true; } });
  assert.equal(verified, 1);

  assert.throws(
    () => validateAntigravityChatHistory(paired, { verifyTools: () => false }),
    { statusCode: 400, code: "ccdx_antigravity_continuation_tool_origin" },
  );

  const unanswered = {
    contents: [
      { role: "user", parts: [{ text: "check" }] },
      { role: "model", parts: [{ functionCall: { id: "call-open", name: "read_file", args: { path: "a.md" } } }] },
    ],
  };
  assert.throws(
    () => validateAntigravityChatHistory(unanswered, { verifyTools: () => true }),
    { statusCode: 400, code: "ccdx_antigravity_incomplete_tool_turn" },
  );
  assert.doesNotThrow(() => validateAntigravityChatHistory(unanswered, {
    verifyTools: () => true,
    allowsUnansweredTool: id => id === "call-open",
  }));

  const duplicateResponse = {
    contents: [
      ...paired.contents,
      { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { ok: true } } }] },
    ],
  };
  assert.throws(
    () => validateAntigravityChatHistory(duplicateResponse, { verifyTools: () => true }),
    /no matching call/,
  );
});

test("opaque reasoning shares within the Gemini 4 family and requires exact match for other families", () => {
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-4-neon", true), true);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-4-hydrogen", true), true);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-4-argon", true), true);
  assert.equal(compatibleOpaqueReasoningModel("ccdx-copilot-gemini-4-carbon-high", "ccdx-copilot-gemini-4-neon-low", true), true);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-3.1-pro"), false);
  assert.equal(compatibleOpaqueReasoningModel("gemini-3.1-pro", "gemini-3-flash"), false);
  assert.equal(compatibleOpaqueReasoningModel("gemini-3.1-pro", "gemini-3.1-pro", true), true);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-40-experimental"), false);

  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-4-neon"), false);
  assert.equal(compatibleOpaqueReasoningModel("gemini-4-carbon", "gemini-4-carbon"), true);
  const store = createAntigravityOpaqueReasoning({ allowFamily: true });
  const scope = ["account-1", "session-1"];
  const calls = [{ id: "call_1", name: "lookup", args: { q: "x" } }];
  store.remember(scope, calls, { value: "sealed-g4", ids: ["call_1"], model: "gemini-4-carbon" });
  const body = model => ({
    model,
    messages: [{ role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }] }],
  });
  assert.equal(store.attach(scope, body("gemini-4-neon"), () => true).messages[0].reasoning_opaque, "sealed-g4");
  assert.equal(store.attach(scope, body("gemini-4-hydrogen"), () => true).messages[0].reasoning_opaque, "sealed-g4");
  assert.equal(store.attach(scope, body("gemini-3.1-pro"), () => true).messages[0].reasoning_opaque, undefined);
  const defaults = createAntigravityOpaqueReasoning();
  defaults.remember(scope, calls, { value: "sealed-g4", ids: ["call_1"], model: "gemini-4-carbon" });
  assert.equal(defaults.attach(scope, body("gemini-4-neon"), () => true).messages[0].reasoning_opaque, undefined);
  assert.equal(defaults.attach(scope, body("gemini-4-carbon"), () => true).messages[0].reasoning_opaque, "sealed-g4");
});

test("chatToAntigravity preserves refusal text and antigravityChatRequest extracts multi-part user anchor", () => {
  const refused = chatToAntigravity({ choices: [{ message: { content: null, refusal: "policy refusal" }, finish_reason: "stop" }] }, new Map());
  assert.deepEqual(refused.candidates[0].content.parts, [{ text: "policy refusal" }]);

  const parsed = antigravityChatRequest({
    model: "ccdx-copilot-gemini-4-carbon-high",
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
          { type: "text", text: "<USER_REQUEST>\nanchored with image\n</USER_REQUEST>" },
        ],
      },
    ],
  });
  assert.equal(parsed.anchor, "<USER_REQUEST>\nanchored with image\n</USER_REQUEST>");
});

test("retainAntigravityChatMessages handles normalized empty assistant content, pending markers, and parallel tool projections", () => {
  const body = {
    model: "ccdx-copilot-gemini-4-carbon-high",
    messages: [
      { role: "system", content: "be concise" },
      { role: "user", content: "start\n<!--ccdx-pending:0123456789abcdef0123456789abcdef-->" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"p":"a"}' } },
          { id: "c2", type: "function", function: { name: "read_file", arguments: '{"p":"b"}' } },
          { id: "c3", type: "function", function: { name: "read_file", arguments: '{"p":"c"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "ok a" },
      { role: "tool", tool_call_id: "c3", content: "ok c" },
      { role: "user", content: "switch task" },
    ],
  };
  const parsed = antigravityChatRequest(body);
  // Simulate continuation projecting parallel interruption keeping c1 + c3 (grouped functionResponse) and stripped pending marker.
  const retained = [
    { role: "user", parts: [{ text: "start\n" }] },
    {
      role: "model",
      parts: [
        { functionCall: { id: "c1", name: "read_file", args: { p: "a" } } },
        { functionCall: { id: "c3", name: "read_file", args: { p: "c" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { id: "c1", name: "read_file", response: { output: "ok a" } } },
        { functionResponse: { id: "c3", name: "read_file", response: { output: "ok c" } } },
      ],
    },
    { role: "user", parts: [{ text: "switch task" }] },
  ];
  const kept = retainAntigravityChatMessages(body, parsed.request.contents, retained);
  assert.equal(kept.messages.length, 6);
  assert.equal(kept.messages[0].role, "system");
  assert.equal(kept.messages[1].content, "start\n");
  assert.deepEqual(kept.messages[2].tool_calls.map(c => c.id), ["c1", "c3"]);
  assert.equal(kept.messages[3].tool_call_id, "c1");
  assert.equal(kept.messages[4].tool_call_id, "c3");
  assert.equal(kept.messages[5].content, "switch task");
});

test("video attachments fail fast with actionable guidance on Antigravity Copilot routes without echoing user data", () => {
  const sentinel = "SECRET_VIDEO_PAYLOAD_SENTINEL";
  const secretData = Buffer.from(sentinel).toString("base64");
  const assertVideoUnsupported = (fn, expectLocation = false) => {
    assert.throws(fn, error => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, "ccdx_antigravity_video_unsupported");
      assert.equal(error.noRetry, true);
      assert.match(error.message, /Video attachments are not supported by the Copilot Chat route/);
      assert.match(error.message, /native Gemini model/);
      if (expectLocation) assert.match(error.message, /^Message \d+, part \d+\. /);
      assert.doesNotMatch(error.message, new RegExp(sentinel));
      assert.doesNotMatch(error.message, new RegExp(secretData));
      return true;
    });
  };

  // Gemini inlineData (camelCase) and inline_data (snake_case)
  assertVideoUnsupported(() => antigravityToChat({
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: secretData } }] }],
  }, { model: "gemini-4-carbon", effort: "high" }), true);
  assertVideoUnsupported(() => antigravityToChat({
    contents: [{ role: "user", parts: [{ inline_data: { mime_type: "video/webm", data: secretData } }] }],
  }, { model: "gemini-4-carbon", effort: "high" }), true);

  // Gemini videoMetadata / video_metadata (with image or standalone)
  assertVideoUnsupported(() => antigravityToChat({
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "aGVsbG8=" }, videoMetadata: { fps: 1 } }] }],
  }, { model: "gemini-4-carbon", effort: "high" }), true);
  assertVideoUnsupported(() => antigravityToChat({
    contents: [{ role: "user", parts: [{ video_metadata: { start_offset: "0s" } }] }],
  }, { model: "gemini-4-carbon", effort: "high" }), true);

  assertVideoUnsupported(() => antigravityToChat({
    contents: [{ role: "user", parts: [{ file_data: { mime_type: "video/mp4", file_uri: "gs://fixture/video.mp4" } }] }],
  }, { model: "gemini-4-carbon", effort: "high" }), true);

  // OpenAI Chat Gateway video shapes
  for (const part of [
    { type: "video_url", video_url: { url: `data:video/mp4;base64,${secretData}` } },
    { type: "input_video", input_video: { data: secretData, format: "mp4" } },
    { type: "image_url", image_url: { url: `data:video/mp4;base64,${secretData}` } },
    { type: "file", file: { file_data: `data:video/webm;base64,${secretData}` } },
  ]) {
    assertVideoUnsupported(() => antigravityChatRequest({
      model: "ccdx-copilot-gemini-4-carbon-high",
      messages: [{ role: "user", content: [part] }],
    }), false);
  }
});

test("Gemini role:function tool responses convert to Chat tool messages while rejecting non-functionResponse parts", () => {
  const contents = [
    { role: "user", parts: [{ text: "read a" }] },
    { role: "model", parts: [{ functionCall: { id: "call-fn-1", name: "view_file", args: { AbsolutePath: "/tmp/a" } } }] },
    { role: "function", parts: [{ functionResponse: { id: "call-fn-1", name: "view_file", response: { output: "ok" } } }] },
  ];

  // Direct antigravityToChat and validateAntigravityChatHistory accept functionResponse-only role:"function".
  const direct = antigravityToChat({ contents }, { model: "gemini-4-carbon", effort: "high" }).chat;
  assert.equal(direct.messages[2].role, "tool");
  assert.equal(direct.messages[2].tool_call_id, "call-fn-1");
  assert.equal(JSON.parse(direct.messages[2].content).output, "ok");
  assert.doesNotThrow(() => validateAntigravityChatHistory({ contents }, { verifyTools: () => true }));

  // copilotGatewayHistory normalizes both unsigned and signed role:"function" items to role:"user".
  const normalized = copilotGatewayHistory(contents).contents;
  assert.equal(normalized[2].role, "user");
  const signedContents = [
    contents[0],
    contents[1],
    { role: "function", parts: [{ functionResponse: { id: "call-fn-1", name: "view_file", response: { output: "ok" } }, thoughtSignature: "sig" }] },
  ];
  const normalizedSigned = copilotGatewayHistory(signedContents).contents;
  assert.equal(normalizedSigned[2].role, "user");
  assert.equal(Object.hasOwn(normalizedSigned[2].parts[0], "thoughtSignature"), false);
  const fromNormalized = antigravityToChat({ contents: normalizedSigned }, { model: "gemini-4-carbon", effort: "high" }).chat;
  assert.equal(fromNormalized.messages[2].role, "tool");
  assert.equal(fromNormalized.messages[2].tool_call_id, "call-fn-1");

  // Empty or non-functionResponse role:"function" messages remain rejected with HTTP 400.
  for (const invalidParts of [
    [],
    [{ text: "not a tool result" }],
    [{ functionResponse: null }],
    [{ functionResponse: { id: "call-fn-1", name: "view_file", response: { output: "ok" } } }, { text: "extra" }],
  ]) {
    assert.throws(
      () => antigravityToChat({ contents: [contents[0], contents[1], { role: "function", parts: invalidParts }] }, { model: "gemini-4-carbon" }),
      { statusCode: 400, message: /Invalid Gemini message/ },
    );
  }
});

test("completeEmptyReply is tagged only on confirmed complete empty replies and never on premature EOF", async () => {
  const usage = { prompt_tokens: 100, completion_tokens: 51, completion_tokens_details: { reasoning_tokens: 51 } };
  const thoughtChunk = "data: " + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] }) + "\n\n";
  const usageChunk = "data: " + JSON.stringify({ choices: [], usage }) + "\n\n";
  const stopChunk = "data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "\n\n";

  // Confirmed complete JSON and SSE replies tag completeEmptyReply: true.
  assert.throws(
    () => chatToAntigravity({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, reasoning_content: "thinking" } }], usage }, new Map()),
    err => err.statusCode === 502 && err.completeEmptyReply === true,
  );
  await assert.rejects(async () => {
    for await (const _chunk of chatStreamToAntigravity(new Response(thoughtChunk + stopChunk + "data: [DONE]\n\n"), new Map())) { /* drain */ }
  }, err => err.statusCode === 502 && err.completeEmptyReply === true);

  // Premature EOF streams after reasoning + usage MUST NOT tag completeEmptyReply.
  for (const wire of [
    thoughtChunk + usageChunk,
    thoughtChunk + usageChunk + "data: [DONE]\n\n",
    thoughtChunk + stopChunk,
  ]) {
    await assert.rejects(async () => {
      for await (const _chunk of chatStreamToAntigravity(new Response(wire), new Map())) { /* drain */ }
    }, err => err.statusCode === 502 && err.completeEmptyReply === undefined);
  }
});

test("Gemini thinkingLevel EXTRA_HIGH, MAX, and THINKING_LEVEL_UNSPECIFIED normalize cleanly in antigravityToChat", () => {
  const base = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
  assert.equal(
    antigravityToChat({ ...base, generationConfig: { thinkingConfig: { thinkingLevel: "EXTRA_HIGH" } } }, { model: "gemini-4-carbon" }).chat.reasoning_effort,
    "xhigh",
  );
  assert.equal(
    antigravityToChat({ ...base, generationConfig: { thinkingConfig: { thinkingLevel: "MAX" } } }, { model: "gemini-4-carbon" }).chat.reasoning_effort,
    "max",
  );
  assert.equal(
    antigravityToChat({ ...base, generationConfig: { thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED" } } }, { model: "gemini-4-carbon" }).chat.reasoning_effort,
    undefined,
  );
  // THINKING_LEVEL_UNSPECIFIED does not count as explicitThinking for small output budget capping.
  assert.equal(
    antigravityToChat({
      ...base,
      generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingLevel: "THINKING_LEVEL_UNSPECIFIED" } },
    }, { model: "gemini-4-carbon", background: true }).chat.reasoning_effort,
    "low",
  );
  for (const bad of ["", "   ", 123, "TURBO"]) {
    assert.throws(
      () => antigravityToChat({ ...base, generationConfig: { thinkingConfig: { thinkingLevel: bad } } }, { model: "gemini-4-carbon" }),
      { statusCode: 400, message: /Unsupported Gemini reasoning level/ },
    );
  }
});

test("Gemini role:model accepts dedicated functionResponse contents and rejects mixed functionResponse turns", () => {
  const callTurn = { role: "model", parts: [{ functionCall: { id: "call-m-1", name: "view_file", args: { AbsolutePath: "/tmp/a" } } }] };
  const dedicatedResult = { role: "model", parts: [{ functionResponse: { id: "call-m-1", name: "view_file", response: { output: "ok" } } }] };
  const user = { role: "user", parts: [{ text: "read a" }] };

  const ok = antigravityToChat({ contents: [user, callTurn, dedicatedResult] }, { model: "gemini-4-carbon" }).chat;
  assert.equal(ok.messages[2].role, "tool");
  assert.equal(ok.messages[2].tool_call_id, "call-m-1");

  for (const mixedParts of [
    [{ functionCall: { id: "call-m-2", name: "view_file", args: {} } }, { functionResponse: { id: "call-m-1", name: "view_file", response: { output: "ok" } } }],
    [{ text: "note" }, { functionResponse: { id: "call-m-1", name: "view_file", response: { output: "ok" } } }],
    [{ functionResponse: null }],
  ]) {
    assert.throws(
      () => antigravityToChat({ contents: [user, callTurn, { role: "model", parts: mixedParts }] }, { model: "gemini-4-carbon" }),
      { statusCode: 400, message: /Invalid Gemini message/ },
    );
  }
});
