import test from "node:test";
import assert from "node:assert/strict";
import {Readable} from "node:stream";
import {EventEmitter} from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createAntigravityHandler,restoreChatGatewayFrame} from "../src/antigravity-handler.mjs";
import {deliverCopilotJsonReply} from "../src/antigravity-copilot-stream.mjs";
import {createAntigravityContinuationStore} from "../src/antigravity-continuation-store.mjs";
import {antigravityCopilotModels,mergeAntigravityModels} from "../src/antigravity-models.mjs";
import {summarizeUsage} from "../src/usage-store.mjs";
import {runWithRequestContext} from "../src/request-context.mjs";
import {createStreamPerformanceMetrics,markUpstreamStarted} from "../src/stream-performance.mjs";
import {createGoogleResponseObserver,googleStreamErrorEvent} from "../src/antigravity-usage.mjs";
import {RUNTIME_DEFAULTS} from "../src/runtime-config.mjs";
import {createContextCompactionService} from "../src/context-compaction.mjs";
import {createRequestAdmission} from "../src/request-admission.mjs";
import {createSourceAdmission} from "../src/source-admission.mjs";
import {proveUpstreamNotSent,sourceTransport} from "../src/source-transport.mjs";
import {SOURCE_HTTP_CONTEXT} from "../src/source-response.mjs";
import {createApiProvider} from "../src/providers/api.mjs";
import {gzipSync} from "node:zlib";

const catalog={data:["gemini-4-carbon","gemini-4-argon"].map(id=>({id,supported_endpoints:["/chat/completions"],capabilities:{supports:{vision:true,reasoning_effort:["low","medium","high"]},limits:{max_context_window_tokens:1000000,max_output_tokens:64000}}}))};
const alias=antigravityCopilotModels(catalog)[2].id;

test("newly advertised Hydrogen routes xhigh while a native tiered model keeps Google",async()=>{
  const hydrogen={...catalog.data[0],id:"gemini-4-hydrogen",capabilities:{...catalog.data[0].capabilities,supports:{vision:true,reasoning_effort:["low","medium","high","xhigh"]}}};
  const f=fixture({models:()=>({data:[...catalog.data,hydrogen]})});
  const result=await invoke(f.handler,body("ccdx-copilot-gemini-4-hydrogen-xhigh")).done;
  assert.equal(result.status,200);assert.equal(f.copilot[0].value.model,hydrogen.id);assert.equal(f.copilot[0].value.reasoning_effort,"xhigh");
  const native=fixture();assert.equal((await invoke(native.handler,body("gemini-3.8-flash-tiered")).done).status,200);
  assert.equal(native.copilot.length,0);assert.equal(JSON.parse(native.google[0].request.body).model,"gemini-3.8-flash-tiered");
  assert.equal(native.handler.snapshot().google_generation,1);
});

test("the outbound protocol controls whether history signatures are kept",async()=>{
  const f=fixture();
  const signedTurn={role:"model",parts:[{text:"fixture answer",thoughtSignature:"fixture-signature"}]};
  const request=body();
  request.request.contents.push(signedTurn);
  assert.equal((await invoke(f.handler,request).done).status,200);
  assert.deepEqual(f.copilot[0].value.messages.at(-1),{role:"assistant",content:"fixture answer"});
  assert.equal(f.copilot.length,1);assert.equal(f.google.length,0);
  assert.equal((await invoke(f.handler,{...request,model:"gemini-3.8-flash-tiered"}).done).status,200);
  assert.deepEqual(JSON.parse(f.google[0].request.body).request.contents.at(-1),signedTurn);
});

test("the bound Copilot account is checked again before sending a synced signed history",async()=>{
  let profile="original-profile", dispatched=0;
  const f=fixture({sourceProfile:()=>profile,guardSource:()=>profile,
    client:{async chatCompletions(_body,options){
      profile="replacement-profile";
      await options.onUpstreamStart();dispatched++;
      return sse();
    }}});
  const request=body();request.request.labels={root_cascade_id:"fixture-root"};
  request.request.contents.push({role:"model",parts:[{text:"fixture answer",thoughtSignature:"fixture-signature"}]});
  const result=await invoke(f.handler,request).done;
  assert.equal(result.status,409,result.text);
  assert.equal(dispatched,0);
});

test("Neon aliases send and report the chosen effort and preserve both Copilot reasoning usage formats", async () => {
  const neon = { ...catalog.data[0], id: "gemini-4-neon", capabilities: {
    ...catalog.data[0].capabilities, supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] },
  } };
  const neonCatalog = { data: [neon] };
  const variants = antigravityCopilotModels(neonCatalog);
  const medium = variants.find(model => model.effort === "medium").id;
  assert.equal(mergeAntigravityModels({ models: { native: {} }, defaultAgentModelId: "native" },
    neonCatalog, variants.map(model => model.id), medium).defaultAgentModelId, medium);
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  for (const [effort, expected, usage, stream] of [
    ["low", 48, { reasoning_tokens: 48 }, false],
    ["medium", 0, { reasoning_tokens: 48, completion_tokens_details: { reasoning_tokens: 0 } }, false],
    ["high", 48, { reasoning_tokens: 48 }, true],
    ["xhigh", 9, { reasoning_tokens: 48, completion_tokens_details: { reasoning_tokens: 9 } }, true],
    ["high", undefined, { reasoning_tokens: 99 }, false],
  ]) {
    let wire;
    const f = fixture({ models: () => neonCatalog, client: { async chatCompletions(value, options) {
      options.onUpstreamStart();
      wire = value;
      const counts = { prompt_tokens: 107, completion_tokens: 88, total_tokens: 195 };
      if (!stream) return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { ...counts, ...usage } });
      const frames = [
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage },
        { choices: [], usage: { ...counts, reasoning_tokens: 48 } },
      ];
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
    } } });
    const tracker = metrics.begin("antigravity", { application: "gemini_app" });
    const result = await runWithRequestContext({ streamPerformance: tracker }, () =>
      invoke(f.handler, body("ccdx-copilot-gemini-4-neon-" + effort), stream ? {} : { url: "/antigravity/v1internal:generateContent" }).done);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200);
    assert.equal(wire.model, neon.id);
    assert.equal(wire.reasoning_effort, effort);
    assert.equal(f.handler.snapshot().copilot_generation, 1);
    assert.equal(f.handler.snapshot().google_generation, 0);
    assert.equal(metrics.snapshot().recent_requests.at(-1).context.reasoning_effort_sent, effort);
    const projected = stream ? JSON.parse(result.text.split("\n").filter(line => line.includes('"usageMetadata"')).at(-1).slice(6)) : JSON.parse(result.text);
    assert.deepEqual(projected.response.usageMetadata,
      { promptTokenCount: 107, candidatesTokenCount: 88 - (expected ?? 0), totalTokenCount: 195, ...(expected === undefined ? {} : { thoughtsTokenCount: expected }) });
    assert.equal(f.records.length, 1);
    assert.deepEqual(f.records[0].usage, { input_tokens: 107, output_tokens: 88, total_tokens: 195,
      ...(expected === undefined ? {} : { reasoning_output_tokens: expected }) });
  }
  const blocked = fixture({ models: () => neonCatalog, privacy: { async prepareSession() {
    throw Object.assign(new Error("Fixture masking failure"), { origin: "privacy", statusCode: 503 });
  } } });
  const tracker = metrics.begin("antigravity", { application: "gemini_app" });
  const rejected = await runWithRequestContext({ streamPerformance: tracker }, () =>
    invoke(blocked.handler, body("ccdx-copilot-gemini-4-neon-high")).done);
  tracker.finish({ statusCode: rejected.status });
  assert.equal(rejected.status, 503);
  assert.equal(blocked.copilot.length, 0);
  assert.equal(metrics.snapshot().recent_requests.at(-1).context.reasoning_effort_sent, undefined);
});

test("native Google and Copilot tool results update the same isolated activity contract",async()=>{
  for(const native of [true,false]){
    let first=true;const performance=createStreamPerformanceMetrics({routeNames:["antigravity"]});
    const f=fixture({sourceProfile:()=>"fixture-profile",guardSource:()=>"fixture-profile",fetchGoogle:async()=>Response.json({response:{candidates:[{content:{role:"model",parts:first?(first=false,[{functionCall:{id:"native-tool",name:"read_file",args:{private:"not retained"}}}]):[{text:"continued"}]},finishReason:"STOP"}]}}),
      client:{chatCompletions:async()=>{const message=first?(first=false,{tool_calls:[{id:"tool-one",type:"function",function:{name:"read_file",arguments:"{}"}}]}):{content:"continued"};return Response.json({choices:[{message,finish_reason:message.tool_calls?"tool_calls":"stop"}]});}}});
    const call=async value=>{
      const tracker=performance.begin("antigravity",{application:"gemini_app"});
      const result=await runWithRequestContext({streamPerformance:tracker},()=>invoke(f.handler,value,{url:"/antigravity/v1internal:generateContent"}).done);
      tracker.finish({statusCode:result.status});return result;
    };
    const initial=body(native?"native-model":alias);initial.request.labels={root_cascade_id:"observed-tool-session"};
    initial.request.tools=[{functionDeclarations:[{name:"read_file",parameters:{type:"OBJECT",properties:{}}}]}];
    const response=await call(initial);assert.equal(response.status,200);assert.equal(performance.snapshot().tool_activity.items[0].state,"waiting");
    const issued=JSON.parse(response.text).response.candidates[0].content.parts.find(part=>part.functionCall).functionCall;
    const next=structuredClone(initial);next.request.contents.push({role:"model",parts:[{functionCall:issued}]},{role:"user",parts:[{functionResponse:{id:issued.id,name:issued.name,response:{result:"not retained"}}}]});
    assert.equal((await call(next)).status,200);assert.equal(performance.snapshot().tool_activity.items[0].state,"returned");
    assert.doesNotMatch(JSON.stringify(performance.snapshot().tool_activity),/not retained|observed-tool-session/);
  }
});
test("Copilot Antigravity streaming keeps parallel calls distinct across separate chunks",async()=>{
  let requests=0;const performance=createStreamPerformanceMetrics({routeNames:["antigravity"]});
  const toolCalls=["read_file","search_files"].map((name,index)=>({index,id:`parallel-${index}`,type:"function",function:{name,arguments:"{}"}}));
  const f=fixture({sourceProfile:()=>"fixture-profile",guardSource:()=>"fixture-profile",client:{chatCompletions:async()=>requests++?sse("continued"):new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:toolCalls},finish_reason:"tool_calls"}]})+'\n\ndata: [DONE]\n\n',{headers:{"content-type":"text/event-stream"}})}});
  const call=async value=>{const tracker=performance.begin("antigravity",{application:"gemini_app"});const result=await runWithRequestContext({streamPerformance:tracker},()=>invoke(f.handler,value).done);tracker.finish({statusCode:result.status});return result;};
  const initial=body();initial.request.labels={root_cascade_id:"parallel-tool-session"};initial.request.tools=[{functionDeclarations:toolCalls.map(call=>({name:call.function.name,parameters:{type:"OBJECT",properties:{}}}))}];
  const result=await call(initial);assert.equal(result.status,200);assert.equal(performance.snapshot().tool_activity.items.length,2);
  const parts=result.text.split('\n').filter(line=>line.startsWith('data: ')).flatMap(line=>JSON.parse(line.slice(6)).response?.candidates?.[0]?.content?.parts||[]).filter(part=>part.functionCall);
  assert.equal(parts.length,2);const next=structuredClone(initial);next.request.contents.push({role:"model",parts},{role:"user",parts:parts.map(part=>({functionResponse:{id:part.functionCall.id,name:part.functionCall.name,response:{result:"complete"}}}))});
  assert.equal((await call(next)).status,200);assert.ok(performance.snapshot().tool_activity.items.every(row=>row.state==="returned"));
});

test("Copilot tool reasoning stays scoped to its account, conversation, and upstream model while allowing Copilot model switches", async () => {
  for (const mode of ["json", "sse", "truncated"]) {
    const calls = [0, 1].map(index => ({
      id: "fixture-call-" + index, type: "function", function: { name: "lookup", arguments: JSON.stringify({ path: "fixture", index }) },
    }));
    let profile = "copilot-account-one";
    const sent = [];
    const f = fixture({
      models: () => ({ data: [...catalog.data, { ...catalog.data[0], id: "gemini-3.1-pro" }] }),
      shareGemini4Reasoning: true,
      guardSource: async () => profile,
      sourceProfile: () => profile,
      client: { async chatCompletions(value) {
        sent.push(value);
        if (sent.length > 1) return sse();
        if (mode === "json") return Response.json({ choices: [{
          message: { tool_calls: calls, reasoning_opaque: "fixture-sealed" }, finish_reason: "tool_calls",
        }] });
        const frames = [
          { delta: { reasoning_opaque: "fixture-earlier", tool_calls: [{ ...calls[0], index: 0 }] } },
          { delta: { reasoning_opaque: "fixture-sealed", tool_calls: [{ ...calls[1], index: 1 }] }, finish_reason: "tool_calls" },
        ];
        return new Response(frames.map(choice => "data: " + JSON.stringify({ choices: [choice] }) + "\n\n").join("")
          + (mode === "sse" ? "data: [DONE]\n\n" : ""));
      } },
    });
    const initial = body();
    initial.request.labels = { root_cascade_id: "fixture-conversation" };
    initial.request.tools = [{ functionDeclarations: [{ name: "lookup" }] }];
    const reply = await invoke(f.handler, initial,
      mode === "json" ? { url: "/antigravity/v1internal:generateContent" } : {}).done;
    assert.doesNotMatch(reply.text, /reasoning_opaque|fixture-sealed|fixture-earlier/);
    if (mode === "truncated") assert.match(reply.text, /ended before completion/);
    else assert.equal(reply.status, 200);
    const replay = async ({ model = initial.model, conversation = "fixture-conversation", tools = calls, signed = false, rejected = false, changed = false,
      omitCallIds = false, omitResultIds = false, ambiguous = false } = {}) => {
      const request = structuredClone(initial);
      request.model = model;
      request.request.labels.root_cascade_id = conversation;
      request.request.contents.push(
        { role: "model", parts: tools.map((call,index) => ({
          functionCall: { ...(omitCallIds?{}:{id:call.id}), name: call.function.name, args: { index: Number(call.id.at(-1)), path: changed ? "changed" : "fixture" } },
          ...(signed&&index===0?{thought_signature:"fixture-signature"}:{}),
        })) },
        { role: "user", parts: tools.map(call => ({ functionResponse: { ...(omitResultIds?{}:{id:call.id}), name: call.function.name, response: {} } })) });
      const before=sent.length,result=await invoke(f.handler, request).done;
      if(rejected){
        assert.equal(result.status,400);assert.match(result.text,ambiguous?/Ambiguous Gemini tool results/:/could not verify the issued tools/);
        assert.equal(sent.length,before);return;
      }
      assert.equal(result.status, 200);
      assert.doesNotMatch(JSON.stringify(sent.at(-1)),/thoughtSignature|thought_signature|fixture-signature/);
      if(omitCallIds)assert.deepEqual(sent.at(-1).messages.find(message=>message.role==="assistant").tool_calls.map(call=>call.id),tools.map(call=>call.id));
      return sent.at(-1).messages.find(message => message.role === "assistant").reasoning_opaque;
    };
    assert.equal(await replay({rejected:mode==="truncated"}), mode === "truncated" ? undefined : "fixture-sealed");
    assert.equal(await replay({signed:true,rejected:mode==="truncated"}), mode === "truncated" ? undefined : "fixture-sealed");
    if (mode !== "truncated") assert.equal(await replay({omitCallIds:true}), "fixture-sealed");
    assert.equal(await replay({signed:true,omitCallIds:true,rejected:mode==="truncated"}),mode==="truncated"?undefined:"fixture-sealed");
    await replay({signed:true,omitCallIds:true,omitResultIds:true,rejected:true,ambiguous:mode!=="truncated"});
    await replay({signed:true,rejected:true,changed:true});
    await replay({changed:true,rejected:true});
    await replay({signed:true,rejected:true,tools:calls.slice(0,1)});
    await replay({signed:true,rejected:true,conversation:"different-conversation"});
    assert.equal(await replay({signed:true,rejected:mode==="truncated",model:"ccdx-copilot-gemini-4-argon-high"}), mode === "truncated" ? undefined : "fixture-sealed");
    assert.equal(await replay({rejected:mode==="truncated",model:"ccdx-copilot-gemini-4-argon-high"}), mode === "truncated" ? undefined : "fixture-sealed");
    if (mode !== "truncated") assert.equal(await replay({omitCallIds:true,model:"ccdx-copilot-gemini-4-argon-high"}), "fixture-sealed");
    assert.equal(await replay({signed:true,rejected:mode==="truncated",model:"ccdx-copilot-gemini-3.1-pro-high"}), undefined);
    assert.equal(await replay({rejected:mode==="truncated",model:"ccdx-copilot-gemini-3.1-pro-high"}), undefined);
    if (mode !== "truncated") assert.equal(await replay({omitCallIds:true,model:"ccdx-copilot-gemini-3.1-pro-high"}), undefined);
    if (mode !== "truncated") assert.equal(await replay({model:"ccdx-copilot-gemini-4-carbon-low"}), "fixture-sealed");
    await replay({conversation:"different-conversation",rejected:true});
    await replay({tools:calls.slice(0,1),rejected:true});
    profile = "copilot-account-two";
    await replay({signed:true,rejected:true});
    await replay({rejected:true});
  }
});

test("known Google compaction stays on Google and recovers within the same model",async()=>{
  const calls=[],records=[],compaction=createContextCompactionService({recordUsageFn:record=>records.push(record)});
  const f=fixture({compaction,resolveCompactionSource:()=>({source:"google",model:"native-bound-model"}),fetchGoogle:async(url,request)=>{
    calls.push({url,body:JSON.parse(request.body)});
    if(calls.length===1)return Response.json({error:{message:"The input token count (20000) exceeds the maximum number of tokens allowed (16000)."}},{status:400});
    return Response.json({response:{candidates:[{index:0,content:{role:"model",parts:[{text:"verified continuation"}]},finishReason:"STOP"}],usageMetadata:{promptTokenCount:7,candidatesTokenCount:2,cachedContentTokenCount:0}}});
  }});
  const request=body("native-default","summarization");request.request.contents=[{role:"user",parts:[{text:"keep requirements"}]},{role:"model",parts:[{text:"verified old facts"}]},{role:"user",parts:[{text:"compact"}]}];
  const result=await invoke(f.handler,request,{url:"/antigravity/v1internal:generateContent"}).done;
  assert.equal(result.status,200);assert.equal(calls.length,3);assert.equal(f.copilot.length,0);assert.ok(calls.every(call=>call.body.model==="native-bound-model"));
  assert.match(calls[1].url,/streamGenerateContent/);assert.deepEqual(calls[1].body.request.generationConfig.thinkingConfig,request.request.generationConfig.thinkingConfig);
  assert.equal(records.length,1);assert.equal(records[0].provider,"google");assert.equal(records[0].purpose,"compaction");assert.equal(f.records[0].provider,"google");
});

test("known Copilot compaction retains the selected reasoning alias instead of another background model",async()=>{
  const calls=[],compaction=createContextCompactionService({recordUsageFn(){}});
  const f=fixture({compaction,resolveCompactionSource:()=>({source:"github",model:alias}),client:{chatCompletions:async(value)=>{
    calls.push(value);if(calls.length===1)return Response.json({error:{type:"invalid_request_error",message:"Range of input length should be [1, 1048576]"}},{status:400});
    return Response.json({model:value.model,usage:{prompt_tokens:7,completion_tokens:2},choices:[{index:0,message:{content:"verified continuation"},finish_reason:"stop"}]});
  }}});
  const request=body("native-default","summarization");request.request.contents=[{role:"user",parts:[{text:"keep requirements"}]},{role:"model",parts:[{text:"verified old facts"}]},{role:"user",parts:[{text:"compact"}]}];
  const result=await invoke(f.handler,request,{url:"/antigravity/v1internal:generateContent"}).done;
  assert.equal(result.status,200);assert.equal(f.google.length,0);assert.equal(calls.length,3);assert.ok(calls.every(call=>call.model==="gemini-4-carbon"&&call.reasoning_effort==="high"));
});
const body=(model=alias,requestType="agent")=>({model,requestType,request:{contents:[{role:"user",parts:[{text:"fixture"}]}],generationConfig:{thinkingConfig:{includeThoughts:true,thinkingBudget:4096}}}});
const sse=(content="ok")=>new Response('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:"stop"}]})+'\n\ndata: [DONE]\n\n');
function fixture(options={}){
  const google=[],copilot=[],records=[];
  const handler=createAntigravityHandler({enabled:()=>true,models:()=>catalog,recordUsageFn:record=>records.push(record),
    fetchGoogle:async(url,request)=>{google.push({url,request});return Response.json({native:true})},
    client:{chatCompletions:async(value,options)=>{copilot.push({value,options});return sse()}},...options});
  return {handler,google,copilot,records};
}
function invoke(handler,value,{url="/antigravity/v1internal:streamGenerateContent?alt=sse",raw,headers={},onWrite,input,method="POST",gateway}={}){
  const req=input||Readable.from([Buffer.from(raw??JSON.stringify(value))]);req.method=method;req.url=url;req.headers={host:"127.0.0.1:2026","content-type":"application/json",authorization:"Bearer GOOGLE_FIXTURE",...headers};req.socket={remoteAddress:"127.0.0.1"};
  const res=new EventEmitter(),chunks=[];Object.assign(res,{destroyed:false,writableEnded:false,headersSent:false,statusCode:200,headers:{},
    writeHead(status,headers){this.statusCode=status;this.headers=headers;this.headersSent=true;return this},
    flushHeaders(){assert.equal(this.headersSent,true);this.emit("headers-flushed")},
    write(value){chunks.push(Buffer.from(value));return onWrite?.(value)!==false},end(value){if(value)this.write(value);this.writableEnded=true;this.writableFinished=true;this.emit("finish")},
    destroy(){this.destroyed=true;this.emit("close")}});
  const done=handler(req,res,gateway).then(()=>({status:res.statusCode,text:Buffer.concat(chunks).toString(),res}));return {done,req,res};
}

test("a Copilot fork starts its own journal and projects inherited tools to text only", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-fork-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "fork-owner";
  const parent = store.conversation(owner, alias, ["cascade:parent"]);
  store.change(parent.scope, owner, db => {
    db.put("attempt", "parent-attempt", "complete", { checkpoint: 1 });
    db.bindAliases(parent.aliases);
  });
  const sent = [];
  const { handler } = fixture({ continuationStore: store, continuationOwner: () => owner,
    sourceProfile: () => "profile", guardSource: () => "profile",
    resolveCopilotConversationModel: () => sent.length ? alias : null,
    client: { async chatCompletions(value, options) {
      await options.onUpstreamStart();sent.push(value);return sse("continue");
    } },
  });
  const run = (child, source, additional = []) => invoke(handler, {
    model: alias, requestType: "agent", request: {
      labels: { root_cascade_id: child, fork_source_cascade_id: source, fork_boundary_step_index: "20" },
      tools: [{ functionDeclarations: [{ name: "read_file" }] }],
      contents: [
        { role: "user", parts: [{ text: "Find the source file" }] },
        { role: "model", parts: [{ functionCall: { id: "parent-call", name: "read_file", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { id: "parent-call", name: "read_file", response: { value: "parent-only" } } }] },
        { role: "user", parts: [{ text: "<USER_REQUEST>Continue</USER_REQUEST><ADDITIONAL_METADATA>Fork turn</ADDITIONAL_METADATA>" }] },
        ...additional,
      ],
    },
  }).done;
  assert.equal((await run("foreign-child", "unknown-parent")).status, 400);
  assert.equal(sent.length, 0);
  const result = await run("child", "parent");
  assert.equal(result.status, 200, result.text);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].messages.some(message => message.content === "Find the source file"));
  assert.ok(sent[0].messages.every(message => message.role !== "tool" && !message.tool_calls));
  assert.ok(!sent[0].tools?.length || sent[0].tool_choice === "none");
  const child = store.conversation(owner, alias, ["cascade:child"], undefined, { channel: "github-copilot" });
  assert.notEqual(child.scope, parent.scope);
  assert.equal(store.view(parent.scope, owner, db => db.list("attempt").length), 1);
  const next = await run("child", "parent", [
    { role: "model", parts: [{ text: "continue" }] },
    { role: "user", parts: [{ text: "Now inspect the current workspace" }] },
  ]);
  assert.equal(next.status, 200, next.text);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].tools?.length);
});

test("a completed privacy 503 keeps warm work while a disconnect during delivery cancels it", async () => {
  for (const disconnect of [false, true]) {
    let cancelled = false, result;
    const { handler, copilot } = fixture({ privacy: {
      async prepareSession(_input, { onPrivacyWarmCancel }) {
        onPrivacyWarmCancel(() => { cancelled = true; });
        throw Object.assign(new Error("Local privacy check is still running"), { statusCode: 503, origin: "privacy", code: "ccdx_privacy_check_timeout", retryAfter: 5 });
      },
    } });
    const call = invoke(handler, body(), { onWrite: () => { if (disconnect) call.res.destroy(); } });
    result = await call.done;
    if (!disconnect) call.res.emit("close");
    assert.equal(result.status, 503);
    assert.equal(cancelled, disconnect);
    assert.equal(copilot.length, 0);
  }
});

test("Code Assist resumes an interrupted legacy conversation only for a new authored turn", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-legacy-resume-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", root = "legacy-code-assist";
  const { scope } = store.conversation(owner, alias, ["cascade:" + root]);
  const sent = [];
  const { handler } = fixture({
    continuationStore: store, continuationOwner: () => owner, sourceProfile: () => "profile",
    guardSource: () => "profile", resolveCopilotConversationModel: () => alias,
    client: { async chatCompletions(value, options) {
      await options.onUpstreamStart();
      sent.push(value);
      if (sent.length === 1) return new Response('data: {"choices":[{"delta":{},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n');
      return sse("complete");
    } },
  });
  const user = text => ({ role: "user", parts: [{ text }] });
  const reply = text => ({ role: "model", parts: [{ text }] });
  const framed = (text, time, context = "") => user(
    "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: " + time
    + "\n</ADDITIONAL_METADATA>" + context);
  const input = (contents) => invoke(handler, { model: alias, requestType: "agent", request: {
    contents, labels: { root_cascade_id: root }, tools: [{ functionDeclarations: [{ name: "lookup" }] }],
  } }).done;
  const history = [user("initial request"),
    { role: "model", parts: [{ functionCall: { id: "predates-ledger", name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "predates-ledger", name: "lookup", response: { data: "old" } } }] },
    reply("confirmed reply")];
  const settings = "\n\n<USER_SETTINGS_CHANGE>old setting</USER_SETTINGS_CHANGE>";
  const old = framed("continue this conversation", "16:24", settings);
  const first = [...history, old];
  const automatic = [...first, user("The generation failed. Try again.")];
  const repackaged = [...history, framed("continue this conversation", "16:24")];
  const current = framed("continue this conversation", "16:31");
  const next = [...repackaged, automatic.at(-1), current, user("context for the new user message")];

  const failed = await input(first);
  assert.equal(failed.status, 200);
  assert.match(failed.text, /Copilot reported an upstream failure/);
  assert.equal(sent.length, 1);
  assert.match(sent[0].messages.findLast(message => message.role === "system").content, /no tools are available/);
  const retried = await input(automatic);
  assert.equal(retried.status, 409);
  assert.match(retried.text, /Copilot reported a generation failure/);
  const [interrupted] = handler.continuation.recoveryRows(owner, { legacyOnly: true });
  // Exercise a journal with an equivalent history digest but without a replay index.
  store.change(scope, owner, db => {
    for (const { id } of db.list("attempt-index")) db.remove("attempt-index", id);
  });
  for (const replay of [first, automatic, repackaged]) assert.equal((await input(replay)).status, 409);
  assert.equal(sent.length, 1);
  assert.equal(handler.continuation.recoveryRows(owner, { legacyOnly: true })[0].id, interrupted.id);

  const resumed = await input(next);
  assert.equal(resumed.status, 200, resumed.text);
  assert.match(resumed.text, /"finishReason":"STOP"/);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].tools[0].function.name, "lookup");
  assert.ok(!sent[1].messages.some(message => message.role === "system" && message.content.includes("no tools are available")));
  assert.deepEqual(sent[1].messages.slice(-2).map(item => item.content),
    [current.parts[0].text, "context for the new user message"]);
  assert.ok(sent[1].messages.some(item => item.content === "confirmed reply"));
  assert.ok(!sent[1].messages.some(item => item.role === "tool" || item.content.includes("Try again")));
  for (const replay of [first, automatic, repackaged, next, [...next, user("Retry.")]])
    assert.equal((await input(replay)).status, 409);
  assert.equal(sent.length, 2);

  const historyWithNewNotice = [...first, ...next.slice(first.length)];
  const later = await input([...historyWithNewNotice, reply("complete"), framed("use a new tool", "16:32")]);
  assert.equal(later.status, 200, later.text);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].tools[0].function.name, "lookup");
  assert.ok(!sent[2].messages.some(item => item.content.includes("Try again")));
  assert.deepEqual(handler.continuation.recoveryRows(owner, { legacyOnly: true }), []);
});

test("a disconnected pre-header gateway attempt gives its single upstream response to the retry",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-reconnect-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  for(const status of [200,429]){
    let calls=0;
    const started=Promise.withResolvers(), source=Promise.withResolvers();
    const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
      client:{async chatCompletions(_body,options){
        calls++;options.onUpstreamStart();started.resolve(options.signal);
        return source.promise;
      }}});
    const gateway={model:alias,launch:{},method:"streamGenerateContent"};
    const input={sessionId:"reconnect-"+status,labels:{last_step_index:"10"},contents:[{role:"user",parts:[{text:"fixture"}]}]};
    const old=invoke(f.handler,input,{gateway});
    const signal=await bounded(started.promise);
    assert.equal(old.res.headersSent,false);
    old.res.destroyed=true;old.res.emit("close");
    assert.equal(signal.aborted,false);
    const retry=invoke(f.handler,{...input,requestId:"another-network-attempt",labels:{last_step_index:"14"}},{gateway});
    for(let i=0;i<5;i++)await new Promise(setImmediate);
    assert.equal(calls,1);
    source.resolve(status===200?sse("same result"):new Response(null,{status,headers:{"Retry-After":"198"}}));
    const result=await bounded(retry.done);
    assert.equal(result.status,status,result.text);
    if(status===200)assert.match(result.text,/same result/);
    else assert.equal(result.res.headers["Retry-After"],"198");
    await bounded(old.done);
    assert.equal(calls,1);
  }
});

test("a new gateway message retires a detached pre-header request and recovers the conversation",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-reconnect-cancel-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const started=Promise.withResolvers();
  const calls=[];
  const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(body,options){
      calls.push(body);
      options.onUpstreamStart();
      if(calls.length>1)return sse("recovered");
      started.resolve();
      return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const input={sessionId:"cancel-then-new",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const old=invoke(f.handler,input,{gateway});
  await bounded(started.promise);
  old.res.destroyed=true;old.res.emit("close");
  const next=invoke(f.handler,{...input,contents:[...input.contents,{role:"user",parts:[{text:"new message"}]}]},{gateway});
  const result=await bounded(next.done);
  assert.equal(result.status,200,result.text);
  assert.match(result.text,/recovered/);
  assert.equal(calls.length,2);
  assert.equal(calls[1].tools,undefined);
  await bounded(old.done);
});

test("a late App retry can take over a detached request within the original source deadline", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-late-reconnect-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  const started=Promise.withResolvers(), source=Promise.withResolvers();
  let calls=0;
  const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",copilotTimeoutMs:180_000,
    client:{async chatCompletions(_body,options){
      options.onUpstreamStart();calls++;
      started.resolve(options.signal);
      return Promise.race([source.promise,new Promise((_,reject)=>{
        options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true});
      })]);
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"delayed-reconnect",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(f.handler,request,{gateway});
  const signal=await started.promise;
  t.mock.timers.tick(60_000);
  original.res.destroyed=true;original.res.emit("close");
  t.mock.timers.tick(25_000);
  await new Promise(setImmediate);
  const prematurelyAborted=signal.aborted;
  const retry=invoke(f.handler,{...request,requestId:"retry-after-25s"},{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  t.mock.timers.tick(15_000);
  source.resolve(sse("retained long request"));
  const result=await retry.done;
  assert.equal(result.status,200,result.text);
  assert.equal(prematurelyAborted,false);
  assert.match(result.text,/retained long request/);
  assert.equal(calls,1);
  await original.done;
});

test("reconnecting does not reset a detached request's original header deadline", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-header-deadline-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  const started=Promise.withResolvers();
  let calls=0;
  const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",copilotTimeoutMs:180_000,
    client:{async chatCompletions(_body,options){
      options.onUpstreamStart();calls++;
      started.resolve(options.signal);
      return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"same-deadline",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(f.handler,request,{gateway});
  const signal=await started.promise;
  t.mock.timers.tick(60_000);
  original.res.destroyed=true;original.res.emit("close");
  t.mock.timers.tick(115_000);
  const retry=invoke(f.handler,request,{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  assert.equal(signal.aborted,false);
  t.mock.timers.tick(5_000);
  const reply=await retry.done;
  assert.equal(reply.status,504,reply.text);
  assert.equal(signal.aborted,true);
  assert.equal(calls,1);
  await original.done;
});

test("headers received before the deadline start a bounded delivery window for a detached reply", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-delivery-window-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  for(const reattach of [true,false]){
    const started=Promise.withResolvers(), source=Promise.withResolvers();
    let calls=0, cancelled=false;
    const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",copilotTimeoutMs:180_000,
      client:{async chatCompletions(_body,options){
        options.onUpstreamStart();calls++;started.resolve(options.signal);return source.promise;
      }}});
    const gateway={model:alias,launch:{},method:"streamGenerateContent"};
    const request={sessionId:"delivery-"+reattach,contents:[{role:"user",parts:[{text:"fixture"}]}]};
    const original=invoke(f.handler,request,{gateway});
    const signal=await started.promise;
    t.mock.timers.tick(60_000);
    original.res.destroyed=true;original.res.emit("close");
    t.mock.timers.tick(110_000);
    const replyBody=reattach?sse("reply retained").body:new ReadableStream({cancel(){cancelled=true;}});
    source.resolve(new Response(replyBody));
    await new Promise(setImmediate);
    t.mock.timers.tick(58_000);
    assert.equal(signal.aborted,false);
    if(!reattach){
      t.mock.timers.tick(2_000);
      await original.done;
      assert.equal(cancelled,true);
    }
    const reply=await invoke(f.handler,request,{gateway}).done;
    assert.equal(reply.status,reattach?200:409,reply.text);
    assert.match(reply.text,reattach?/reply retained/:/could not confirm delivery/);
    assert.equal(reply.res.headers["x-should-retry"],reattach?undefined:"false");
    assert.equal(calls,1);
    await original.done;
  }
});

test("source queue refusal before dispatch leaves the same gateway turn retryable across restart", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-queue-"));
  const admission=createSourceAdmission({initialLimit:1,maxQueued:0});
  let store=createAntigravityContinuationStore({home,env:{}}), calls=0;
  t.after(()=>{admission.close();store.close();fs.rmSync(home,{recursive:true,force:true});});
  const descriptor=()=>({source:"github",account:"profile"});
  const occupied=Promise.withResolvers();
  const held=admission.run(descriptor(),()=>occupied.promise,{bytes:0,bodyText:""});
  const open=()=>fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{chatCompletions(body,options){
      return sourceTransport({...options,[SOURCE_HTTP_CONTEXT]:{scheduler:admission,descriptor}},
        {send:()=>{calls++;return sse("sent once");},args:[],bodyText:"fixture",bodyBytes:7,model:body.model,stream:true});
    }}}).handler;
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"queue",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  let handler=open();
  const rejected=await bounded(invoke(handler,request,{gateway}).done);
  assert.equal(rejected.status,503,rejected.text);
  assert.match(rejected.text,/ccdx_source_queue_full/);
  assert.equal(calls,0);
  occupied.resolve(Response.json({}));await (await held).text();
  store.close();store=createAntigravityContinuationStore({home,env:{}});handler=open();
  const reply=await bounded(invoke(handler,request,{gateway:{...gateway,launch:{}}}).done);
  assert.equal(reply.status,200,reply.text);
  assert.match(reply.text,/sent once/);
  assert.equal(calls,1);
});

test("a gateway client that disconnects in the source queue releases its turn before dispatch", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-cancel-queue-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  for(const [method,native] of [["streamGenerateContent",false],["generateContent",false],["streamGenerateContent",true]]){
    const admission=createSourceAdmission({initialLimit:1,maxQueued:1});
    t.after(()=>admission.close());
    const stream=method==="streamGenerateContent";
    const descriptor=()=>({source:native?"api_fixture":"github",account:"profile"});
    const occupied=Promise.withResolvers(),queued=Promise.withResolvers();
    const hold=admission.run(descriptor(),()=>occupied.promise,{bytes:0,bodyText:""});
    let calls=0;
    const submit=(_body,options)=>{
      const task=sourceTransport({...options,[SOURCE_HTTP_CONTEXT]:{scheduler:admission,descriptor}},
        {send:()=>{
          calls++;
          return native?nativeEventStream(geminiFrame(geminiEvent({text:"sent once"}))):stream?sse("sent once")
            :Response.json({choices:[{message:{content:"sent once"},finish_reason:"stop"}]});
        },args:[],bodyText:"fixture",bodyBytes:7,model:"fixture",stream});
      queued.resolve();
      return task;
    };
    const {handler}=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
      client:{chatCompletions:submit},resolveNativeModel:()=>({source:"api_fixture",model:"fixture",transport:{profileId:()=>"profile",client:{gemini:submit}}})});
    const gateway={model:native?"ccdx-gemini-api_fixture-native":alias,launch:{},method};
    const request=nativeInput("cancel-queue-"+method+native);
    const original=invoke(handler,request,{gateway});
    await queued.promise;
    assert.equal(admission.snapshot()[0].queued,1);
    original.res.destroyed=true;original.res.emit("close");
    occupied.resolve(Response.json({}));await (await hold).text();
    await new Promise(setImmediate);
    t.mock.timers.tick(16000);
    await original.done;
    assert.equal(calls,0);
    assert.equal(admission.snapshot()[0].queued,0);
    const reply=await invoke(handler,request,{gateway}).done;
    assert.equal(reply.status,200,reply.text);assert.match(reply.text,/sent once/);assert.equal(calls,1);
  }
});

test("a retry changing generation settings leaves the detached request available for a matching retry",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-different-retry-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const started=Promise.withResolvers(), source=Promise.withResolvers();
  let calls=0;
  const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(_body,options){options.onUpstreamStart();calls++;started.resolve(options.signal);return source.promise;}}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"same-turn",generationConfig:{maxOutputTokens:128},contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(f.handler,request,{gateway});
  const signal=await bounded(started.promise);
  original.res.destroyed=true;original.res.emit("close");
  const changed=await bounded(invoke(f.handler,{...request,generationConfig:{maxOutputTokens:129}},{gateway}).done);
  assert.equal(changed.status,503,changed.text);
  assert.equal(signal.aborted,false);
  const retry=invoke(f.handler,{...request,requestId:"retry"},{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  source.resolve(sse("retained original"));
  const reply=await bounded(retry.done);
  assert.equal(reply.status,200,reply.text);
  assert.match(reply.text,/retained original/);
  assert.equal(calls,1);
  await bounded(original.done);
});

test("a late retry after a detached 429 preserves the original deadline and survives restart", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-refusal-"));
  let store=createAntigravityContinuationStore({home,env:{}}), calls=0;
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  const started=Promise.withResolvers(), source=Promise.withResolvers();
  const open=()=>fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(_body,options){
      options.onUpstreamStart();calls++;
      if(calls>1)return sse("cooldown ended");
      started.resolve();return source.promise;
    }}}).handler;
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"limited-turn",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  let handler=open();
  const old=invoke(handler,request,{gateway});
  await started.promise;
  old.res.destroyed=true;old.res.emit("close");
  source.resolve(new Response(null,{status:429,headers:{"Retry-After":"198"}}));
  await new Promise(setImmediate);
  t.mock.timers.tick(61000);
  await old.done;
  store.close();store=createAntigravityContinuationStore({home,env:{}});handler=open();
  const renewed={...gateway,launch:{}};
  const retry=await invoke(handler,request,{gateway:renewed}).done;
  assert.equal(retry.status,429,retry.text);
  assert.equal(Number(retry.res.headers["Retry-After"]),137);
  assert.equal(calls,1);
  t.mock.timers.tick(138000);
  const reply=await invoke(handler,request,{gateway:renewed}).done;
  assert.equal(reply.status,200,reply.text);
  assert.match(reply.text,/cooldown ended/);
  assert.equal(calls,2);
});

test("a known rejection of tool results releases only their submission, preserving the issued tool", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-tool-refusal-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const sent=[];
  const tool={index:0,id:"issued-tool",type:"function",function:{name:"lookup",arguments:"{}"}};
  const f=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(body,options){
      options.onUpstreamStart();sent.push(body);
      if(sent.length===1)return new Response("data: "+JSON.stringify({choices:[{delta:{tool_calls:[tool]},finish_reason:"tool_calls"}]})+"\n\ndata: [DONE]\n\n");
      if(sent.length===2)throw proveUpstreamNotSent(Object.assign(Error("fixture connect timeout"),{code:"ETIMEDOUT"}));
      if(sent.length===3)return new Response(null,{status:429,headers:{"Retry-After":"0"}});
      if(sent.length===4)return new Response(null,{status:403});
      if(sent.length===5)return new Response(null,{status:413});
      return sse("used confirmed result");
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"retained-tool",tools:[{functionDeclarations:[{name:"lookup"}]}],
    contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const initial=await invoke(f.handler,request,{gateway}).done;
  assert.equal(initial.status,200,initial.text);
  const {functionCall}=initial.text.split("\n").filter(line=>line.startsWith("data: "))
    .map(line=>JSON.parse(line.slice(6))).find(row=>row.candidates[0].content).candidates[0].content.parts[0];
  const result={functionResponse:{name:functionCall.name,id:functionCall.id,response:{value:"done"}}};
  const continued={...request,contents:[...request.contents,{role:"model",parts:[{functionCall}]},{role:"user",parts:[result]}]};
  assert.equal((await invoke(f.handler,continued,{gateway}).done).status,502);
  assert.equal((await invoke(f.handler,continued,{gateway}).done).status,429);
  assert.equal((await invoke(f.handler,continued,{gateway}).done).status,403);
  assert.equal((await invoke(f.handler,continued,{gateway}).done).status,413);
  const reply=await invoke(f.handler,{...continued,generationConfig:{maxOutputTokens:512}},{gateway}).done;
  assert.equal(reply.status,200,reply.text);
  assert.match(reply.text,/used confirmed result/);
  assert.equal(sent.length,6);
  assert.deepEqual(sent[2].messages,sent[1].messages);
  assert.deepEqual(sent[3].messages,sent[1].messages);
  assert.deepEqual(sent[4].messages,sent[1].messages);
  assert.deepEqual(sent[5].messages,sent[1].messages);
});

test("Copilot JSON with contradictory tool completion never issues a tool or a successful reply",async()=>{
  const tool={id:"unexpected",function:{name:"lookup",arguments:"{}"}};
  for(const [finish,message] of [["stop",{tool_calls:[tool]}],["tool_calls",{content:"text only"}]]){
    const {handler}=fixture({client:{async chatCompletions(){
      return Response.json({choices:[{message,finish_reason:finish}]});
    }}});
    const reply=await invoke(handler,{...nativeInput(finish),tools:[{functionDeclarations:[{name:"lookup"}]}]},
      {gateway:{model:alias,launch:{},method:"generateContent"}}).done;
    assert.equal(reply.status,502,reply.text);
    assert.match(reply.text,/Invalid upstream Chat tool completion/);
    assert.doesNotMatch(reply.text,/functionCall|finishReason/);
  }
});

test("a compacted pending serial batch advances only with its verified suffix and matching receipt",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-serial-checkpoint-"));
  const store=createAntigravityContinuationStore({home,env:{}}),owner="owner";
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const contents=Array.from({length:103},(_,i)=>({role:i%2?"model":"user",parts:[{text:"history "+i}]}));
  const tools=[{functionDeclarations:[{name:"lookup"}]}],gateway={model:alias,launch:{},method:"generateContent"};
  const addReceipt=(contents,functionCall)=>[...contents,{role:"model",parts:[{functionCall}]},
    {role:"user",parts:[{functionResponse:{name:functionCall.name,id:functionCall.id,response:{ok:true}}}]}];
  for(const legacy of [false,true]){
    const sent=[];
    const {handler}=fixture({continuationStore:store,continuationOwner:()=>owner,sourceProfile:()=>"profile",
      client:{async chatCompletions(body,options){
        options.onUpstreamStart();sent.push(body);
        const message=sent.length===1?{tool_calls:[0,1].map(n=>({id:"tool-"+n,function:{name:"lookup",arguments:JSON.stringify({n})}}))}
          :{content:"matched receipts"};
        return Response.json({choices:[{message,finish_reason:message.tool_calls?"tool_calls":"stop"}]});
      }}});
    const request={sessionId:"compacted-serial-"+legacy,contents,tools};
    const readCall=reply=>{
      assert.equal(reply.status,200,reply.text);
      return JSON.parse(reply.text).candidates[0].content.parts[0].functionCall;
    };
    const first=readCall(await invoke(handler,request,{gateway}).done);
    if(legacy){
      const {scope}=store.conversation(owner,alias,["session:"+request.sessionId]);
      store.change(scope,owner,db=>{
        const row=db.list("batch",["pending"])[0],{tail,...prior}=row.value;
        db.put("batch",row.id,row.state,prior);
      });
    }
    const compact={...request,contents:addReceipt([{role:"user",parts:[{text:"earlier summary"}]},...contents.slice(-3)],first)};
    const tampered=structuredClone(compact);
    tampered.contents[1].parts[0].text="different suffix";
    assert.equal((await invoke(handler,tampered,{gateway}).done).status,409);
    const second=readCall(await invoke(handler,compact,{gateway}).done);
    assert.equal(second.id,"tool-1");
    assert.equal((await invoke(handler,compact,{gateway}).done).status,409);
    assert.equal(sent.length,1);
    const completed={...compact,contents:addReceipt(compact.contents,second)};
    assert.match((await invoke(handler,completed,{gateway}).done).text,/matched receipts/);
    assert.equal((await invoke(handler,completed,{gateway}).done).status,409);
    assert.deepEqual(sent[1].messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["tool-0","tool-1"]);
    assert.equal(sent.length,2);
  }
});

test("a reattached Copilot flight can issue a same-name batch on the new listener",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-reopen-tool-"));
  const store=createAntigravityContinuationStore({home,env:{}}),started=Promise.withResolvers(),reply=Promise.withResolvers();
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const calls=[],tools=[0,1].map(index=>({index,id:"reopened-"+index,function:{name:"lookup",arguments:JSON.stringify({index})}}));
  const {handler}=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(value,options){
      options.onUpstreamStart();calls.push(value);started.resolve();
      return calls.length===1?reply.promise:sse("both results recorded");
    }}});
  const originalGateway={model:alias,launch:{},method:"streamGenerateContent"},gateway={...originalGateway,launch:{}};
  const request={sessionId:"reopened-tool",tools:[{functionDeclarations:[{name:"lookup"}]}],
    contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(handler,request,{gateway:originalGateway});
  await bounded(started.promise);
  const headers=Promise.withResolvers();
  original.res.once("headers-flushed",headers.resolve);
  let controller;
  reply.resolve(new Response(new ReadableStream({start(value){controller=value;}})));
  await bounded(headers.promise);
  handler.replaceGatewayLaunch(originalGateway.launch,gateway.launch);
  original.res.destroyed=true;original.res.emit("close");
  controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify({choices:[{delta:{tool_calls:tools},finish_reason:"tool_calls"}]})+"\n\ndata: [DONE]\n\n"));
  controller.close();
  await new Promise(setImmediate);
  const retry=invoke(handler,request,{gateway});
  const readCall=result=>{
    assert.equal(result.status,200,result.text);
    const seen=result.text.split("\n").filter(line=>line.startsWith("data: "))
      .flatMap(line=>JSON.parse(line.slice(6)).candidates?.[0]?.content?.parts||[]).flatMap(part=>part.functionCall?[part.functionCall]:[]);
    assert.equal(seen.length,1,result.text);
    return seen[0];
  };
  const addReceipt=(input,functionCall)=>({...input,contents:[...input.contents,{role:"model",parts:[{functionCall}]},
    {role:"user",parts:[{functionResponse:{name:functionCall.name,id:functionCall.id,response:{ok:true}}}]}]});
  const first=addReceipt(request,readCall(await bounded(retry.done)));
  await original.done;
  const final=addReceipt(first,readCall(await invoke(handler,first,{gateway}).done));
  assert.equal(calls.length,1);
  assert.match((await invoke(handler,final,{gateway}).done).text,/both results recorded/);
  assert.equal((await invoke(handler,final,{gateway}).done).status,409);
  assert.deepEqual(calls.at(-1).messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["reopened-0","reopened-1"]);
  assert.equal(calls.length,2);
});

test("a session ID first seen during reattachment can return its verified tool result on its own",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-reconnect-alias-"));
  const store=createAntigravityContinuationStore({home,env:{}}),started=Promise.withResolvers(),reply=Promise.withResolvers();
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const upstreams=[];
  const {handler}=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(value,options){
      options.onUpstreamStart();upstreams.push(value);started.resolve();
      return upstreams.length===1?reply.promise:sse("accepted receipt");
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"prior-id",labels:{root_cascade_id:"stable-root"},tools:[{functionDeclarations:[{name:"lookup"}]}],
    contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(handler,request,{gateway});
  await bounded(started.promise);
  original.res.destroyed=true;original.res.emit("close");
  const retry=invoke(handler,{...request,sessionId:"replacement-id"},{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  const call={index:0,id:"issued-by-original",function:{name:"lookup",arguments:"{}"}};
  reply.resolve(new Response(geminiFrame({choices:[{delta:{tool_calls:[call]},finish_reason:"tool_calls"}]})+"data: [DONE]\n\n"));
  const response=await bounded(retry.done);
  const issued=response.text.split("\n").filter(line=>line.startsWith("data: "))
    .map(line=>JSON.parse(line.slice(6))).find(row=>row.candidates?.[0]?.content).candidates[0].content.parts[0].functionCall;
  assert.equal(issued.id,call.id);
  await original.done;
  const followup={sessionId:"replacement-id",tools:request.tools,contents:[...request.contents,
    {role:"model",parts:[{functionCall:issued}]},{role:"user",parts:[{functionResponse:{name:issued.name,id:issued.id,response:{ok:true}}}]}]};
  const accepted=await invoke(handler,followup,{gateway}).done;
  assert.equal(accepted.status,200,accepted.text);assert.match(accepted.text,/accepted receipt/);
  assert.equal(upstreams.length,2);
  assert.equal(upstreams[1].messages.at(-1).tool_call_id,issued.id);
  assert.equal((await invoke(handler,followup,{gateway}).done).status,409);
  assert.equal(upstreams.length,2);
});

test("account verification during a live Copilot turn preserves the original flight",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-owner-reconnect-"));
  const store=createAntigravityContinuationStore({home,env:{}}),started=Promise.withResolvers(),reply=Promise.withResolvers();
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  let identity={owner:"credential"},calls=0;
  const {handler}=fixture({continuationStore:store,continuationIdentity:()=>identity,sourceProfile:()=>"same-profile",
    guardSource:async()=>"same-profile",client:{async chatCompletions(_body,options){
      options.onUpstreamStart();calls++;started.resolve();return reply.promise;
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"},request=nativeInput("live-account-discovery");
  const original=invoke(handler,request,{gateway});
  await bounded(started.promise);
  original.res.destroyed=true;original.res.emit("close");
  identity={owner:"account",previousOwner:"credential"};
  const retry=invoke(handler,request,{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  reply.resolve(sse("retained original flight"));
  const result=await bounded(retry.done);
  assert.equal(result.status,200,result.text);assert.match(result.text,/retained original flight/);
  assert.equal(calls,1);
  await bounded(original.done);
});

test("Copilot JSON can reattach after source headers and will not attach a streaming request",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-json-reconnect-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const started=Promise.withResolvers();
  let controller,calls=0;
  const upstream=new ReadableStream({start(value){controller=value;}});
  const {handler}=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(value,options){
      options.onUpstreamStart();assert.equal(value.stream,false);calls++;started.resolve();
      return new Response(upstream,{headers:{"content-type":"application/json"}});
    }}});
  const gateway={model:alias,launch:{},method:"generateContent"},request=nativeInput("copilot-json");
  request.contents.push({role:"model",parts:[{text:"previous answer",thoughtSignature:"Y29waWxvdA=="}]},
    {role:"user",parts:[{text:"next input"}]});
  const original=invoke(handler,request,{gateway});
  await bounded(started.promise);
  await new Promise(setImmediate);
  original.res.destroyed=true;original.res.emit("close");
  const incompatible=await bounded(invoke(handler,request,{gateway:{...gateway,method:"streamGenerateContent"}}).done);
  assert.equal(incompatible.status,503,incompatible.text);
  const invalid=await bounded(invoke(handler,{...request,contents:"invalid history"},{gateway}).done);
  assert.equal(invalid.status,400,invalid.text);
  const changed=await bounded(invoke(handler,{...request,generationConfig:{temperature:0.1}},{gateway}).done);
  assert.equal(changed.status,503,changed.text);
  const repackaged=structuredClone(request);
  repackaged.contents[1].parts=[{text:"previous "},{text:"answer"}];
  const retry=invoke(handler,repackaged,{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  controller.enqueue(new TextEncoder().encode(JSON.stringify({choices:[{message:{content:"retained JSON"},finish_reason:"stop"}]})));
  controller.close();
  const result=await bounded(retry.done);
  assert.equal(result.status,200,result.text);
  assert.equal(JSON.parse(result.text).candidates[0].content.parts[0].text,"retained JSON");
  assert.equal(calls,1);
  await bounded(original.done);
});

test("an empty Copilot frame while restoring a split privacy placeholder does not commit delivery",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-masked-reconnect-"));
  const store=createAntigravityContinuationStore({home,env:{}}),empty=Promise.withResolvers();
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  let controller,calls=0;
  const upstream=new ReadableStream({start(value){controller=value;}});
  const {handler}=fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    privacy:{async prepareSession(value){return {body:value,count:1,restoreText:()=>"restored result",release(){}};}},
    client:{async chatCompletions(_body,options){options.onUpstreamStart();calls++;return new Response(upstream);}}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"},request=nativeInput("masked-reconnect");
  const original=invoke(handler,request,{gateway,onWrite(value){if(String(value).includes('"text":""'))empty.resolve();}});
  const chunk=(content,terminal=false)=>geminiFrame({choices:[{delta:{content},...(terminal?{finish_reason:"stop"}:{})}]});
  const encoder=new TextEncoder();
  controller.enqueue(encoder.encode(chunk("{{CCDX_")));
  await bounded(empty.promise);
  original.res.destroyed=true;original.res.emit("close");
  const retry=invoke(handler,request,{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  controller.enqueue(encoder.encode(chunk("a".repeat(24)+"}}",true)+"data: [DONE]\n\n"));
  controller.close();
  const result=await bounded(retry.done);
  assert.equal(result.status,200,result.text);assert.match(result.text,/restored result/);assert.equal(calls,1);
  await bounded(original.done);
});

test("a detached definitive refusal releases its body and is reported once after restart",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-detached-refusal-"));
  let store=createAntigravityContinuationStore({home,env:{}}),calls=0,cancelled=false;
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  const started=Promise.withResolvers(),reply=Promise.withResolvers();
  const open=()=>fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(_body,options){
      options.onUpstreamStart();started.resolve();
      return ++calls===1?reply.promise:sse("available again");
    }}}).handler;
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"known-refusal",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const original=invoke(open(),request,{gateway});
  await started.promise;
  original.res.destroyed=true;original.res.emit("close");
  reply.resolve(new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:403}));
  await new Promise(setImmediate);
  assert.equal(cancelled,true);
  t.mock.timers.tick(61000);
  await original.done;
  store.close();store=createAntigravityContinuationStore({home,env:{}});
  const handler=open(),renewed={...gateway,launch:{}};
  const cached=await invoke(handler,request,{gateway:renewed}).done;
  assert.equal(cached.status,403,cached.text);assert.match(cached.text,/Copilot generation was refused/);assert.equal(calls,1);
  assert.match((await invoke(handler,request,{gateway:renewed}).done).text,/available again/);
  assert.equal(calls,2);
});

test("a Copilot JSON 429 retains its cooldown after service restart",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-json-refusal-"));
  let store=createAntigravityContinuationStore({home,env:{}}),calls=0;
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  const open=()=>fixture({continuationStore:store,continuationOwner:()=>"owner",sourceProfile:()=>"profile",
    client:{async chatCompletions(_body,options){
      options.onUpstreamStart();
      return ++calls===1?new Response(null,{status:429,headers:{"Retry-After":"120"}})
        :Response.json({choices:[{message:{content:"cooldown ended"},finish_reason:"stop"}]});
    }}}).handler;
  const gateway={model:alias,launch:{},method:"generateContent"};
  const request={sessionId:"json-cooldown",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  assert.equal((await invoke(open(),request,{gateway}).done).status,429);
  t.mock.timers.tick(30_000);
  store.close();store=createAntigravityContinuationStore({home,env:{}});
  const handler=open();
  const cached=await invoke(handler,request,{gateway:{...gateway,launch:{}}}).done;
  assert.equal(cached.status,429,cached.text);assert.equal(cached.res.headers["Retry-After"],"90");assert.equal(calls,1);
  t.mock.timers.tick(90_000);
  assert.match((await invoke(handler,request,{gateway}).done).text,/cooldown ended/);assert.equal(calls,2);
});

test("a detached HTTP refusal remains available when the same credential becomes verified",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-owner-refusal-"));
  const store=createAntigravityContinuationStore({home,env:{}}),started=Promise.withResolvers(),reply=Promise.withResolvers();
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1_800_000_000_000});
  let identity={owner:"credential"},calls=0;
  const {handler}=fixture({continuationStore:store,continuationIdentity:()=>identity,sourceProfile:()=>"same-profile",
    guardSource:async()=>"same-profile",client:{async chatCompletions(_body,options){
      options.onUpstreamStart();started.resolve();
      return ++calls===1?reply.promise:sse("later reply");
    }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"},request=nativeInput("account-refusal");
  const original=invoke(handler,request,{gateway});
  await started.promise;
  original.res.destroyed=true;original.res.emit("close");
  reply.resolve(new Response(null,{status:403}));
  await new Promise(setImmediate);
  t.mock.timers.tick(61000);
  await original.done;
  identity={owner:"account",previousOwner:"credential"};
  const cached=await invoke(handler,request,{gateway}).done;
  assert.equal(cached.status,403,cached.text);assert.equal(calls,1);
  assert.match((await invoke(handler,request,{gateway}).done).text,/later reply/);
  assert.equal(calls,2);
});

test("native Gemini non-stream gateway retains the same turn fence after restart", async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-native-json-replay-"));
  let store=createAntigravityContinuationStore({home,env:{}}),calls=0;
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const source={source:"api_fixture",model:"fixture-native",transport:{profileId:()=>"fixture-owner",client:{async gemini(_body,options){
    calls++;options.onUpstreamStart();
    return Response.json({candidates:[{index:0,finishReason:"STOP",content:{role:"model",parts:[{text:"fixture"}]}}]});
  }}}};
  const open=()=>fixture({continuationStore:store,resolveNativeModel:()=>source}).handler;
  const gateway={model:"ccdx-gemini-api_fixture-native",launch:{},method:"generateContent"};
  const request={sessionId:"same-native-turn",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  assert.equal((await invoke(open(),request,{gateway}).done).status,200);
  store.close();store=createAntigravityContinuationStore({home,env:{}});
  const retry=await invoke(open(),request,{gateway:{...gateway,launch:{}}}).done;
  assert.equal(retry.status,409,retry.text);
  assert.equal(calls,1);
});

function nativeGatewayFixture(t,gemini,settings={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-native-gateway-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  const source={source:"api_fixture",model:"fixture-native",transport:{profileId:()=>"native-owner",client:{gemini}}};
  const {handler}=fixture({continuationStore:store,resolveNativeModel:()=>source,...settings});
  return {handler,gateway:{model:"ccdx-gemini-api_fixture-native",launch:{},method:"streamGenerateContent"}};
}

const geminiFrame=value=>"data: "+JSON.stringify(value)+"\n\n";
const geminiEvent=part=>({candidates:[{index:0,finishReason:"STOP",...(part?{content:{role:"model",parts:[part]}}:{})}]});
const nativeInput=sessionId=>({sessionId,contents:[{role:"user",parts:[{text:"fixture"}]}]});
const nativeEventStream=value=>new Response(value,{headers:{"content-type":"text/event-stream"}});

test("native JSON and SSE reject cross-method takeovers and preserve same-method reconnects",async t=>{
  for(const firstMethod of ["streamGenerateContent","generateContent"]){
    const started=Promise.withResolvers(),reply=Promise.withResolvers();
    let calls=0;
    const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
      options.onUpstreamStart();calls++;started.resolve();return reply.promise;
    });
    const originalGateway={...gateway,method:firstMethod};
    const request=nativeInput("method-"+firstMethod),original=invoke(handler,request,{gateway:originalGateway});
    await bounded(started.promise);
    original.res.destroyed=true;original.res.emit("close");
    const other=await bounded(invoke(handler,request,{gateway:{...gateway,method:firstMethod==="generateContent"?"streamGenerateContent":"generateContent"}}).done);
    assert.equal(other.status,503,other.text);
    const retry=invoke(handler,request,{gateway:originalGateway});
    for(let i=0;i<5;i++)await new Promise(setImmediate);
    const value=geminiEvent({text:"original result"});
    reply.resolve(firstMethod==="generateContent"?Response.json(value):nativeEventStream(geminiFrame(value)));
    const returned=await bounded(retry.done);
    assert.equal(returned.status,200);assert.equal(calls,1);
    if(firstMethod==="generateContent")assert.deepEqual(JSON.parse(returned.text),value);
    else assert.match(returned.text,/^data: .*original result/);
    await bounded(original.done);
  }
});

test("native usage-only backpressure can disconnect and reattach before content",async t=>{
  let controller,calls=0;
  const stream=new ReadableStream({start(value){controller=value;}});
  const written=Promise.withResolvers();
  const {handler,gateway}=nativeGatewayFixture(t,async(_input,options)=>{
    options.onUpstreamStart();calls++;return nativeEventStream(stream);
  });
  const request=nativeInput("metadata-reconnect"),old=invoke(handler,request,{gateway,onWrite(value){
    if(String(value).includes("usageMetadata")){written.resolve();return false;}
  }});
  controller.enqueue(new TextEncoder().encode(geminiFrame({usageMetadata:{promptTokenCount:2},
    candidates:[{index:0,content:{role:"model",parts:[{text:""}]}}]})));
  await bounded(written.promise);
  old.res.destroyed=true;old.res.emit("close");
  const retry=invoke(handler,request,{gateway});
  for(let i=0;i<5;i++)await new Promise(setImmediate);
  controller.enqueue(new TextEncoder().encode(geminiFrame(geminiEvent({text:"single retained result"}))));
  controller.close();
  const result=await bounded(retry.done);
  assert.equal(result.status,200,result.text);assert.match(result.text,/single retained result/);assert.equal(calls,1);
  await bounded(old.done);
});

test("native empty STOP fails, while text, tools, images and prompt blocks keep their terminal semantics",async t=>{
  const responses=[["empty",geminiEvent(),null],["thought-only",geminiEvent({text:"internal",thought:true,thoughtSignature:"YQ=="}),null],
    ["text",geminiEvent({text:"fixture answer"}),"completed"],["tool",geminiEvent({functionCall:{name:"lookup",args:{}}}),"completed"],
    ["image",geminiEvent({inlineData:{mimeType:"image/png",data:"YQ=="}}),"completed"],
    ["blocked",{promptFeedback:{blockReason:"SAFETY"}},"incomplete"]];
  for(const method of ["generateContent","streamGenerateContent"]){
    const stream=method==="streamGenerateContent";
    for(const [name,value,outcome] of responses){
      const {handler,gateway}=nativeGatewayFixture(t,async(_input,options)=>{
        options.onUpstreamStart();return stream?nativeEventStream(geminiFrame(value)):Response.json(value);
      });
      const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity");
      const result=await runWithRequestContext({streamPerformance:tracker},()=>invoke(handler,nativeInput(name),{gateway:{...gateway,method}}).done);
      tracker.finish({statusCode:result.status});
      const record=metrics.snapshot().recent_requests.at(-1),timing=record.timings_ms;
      assert.equal(record.outcome,outcome||"failed",result.text);
      if(!outcome){
        assert.equal(result.status,stream?200:502);
        if(stream){assert.equal(result.res.destroyed,true);assert.equal(result.res.writableEnded,false);}
        else assert.match(result.text,/ended without a reply/);
        assert.doesNotMatch(result.text,/"finishReason":"STOP"/);
      }else if(outcome==="completed"){
        assert.equal(result.status,200);
        for(const field of ["upstream_first_bytes","upstream_first_content","downstream_headers","downstream_first_content"])
          assert.ok(Number.isFinite(timing[field]),field+" "+JSON.stringify(timing));
        assert.ok(timing.upstream_first_bytes<=timing.upstream_first_content);
        assert.ok(timing.upstream_first_content<=timing.downstream_first_content);
      }
    }
  }
});

test("native bodies without progress time out and cancel even after upstream headers",async t=>{
  for(const method of ["generateContent","streamGenerateContent"]){
    let cancelled=false;
    const body=new ReadableStream({cancel(){cancelled=true;}});
    const {handler,gateway}=nativeGatewayFixture(t,async(_input,options)=>{
      options.onUpstreamStart();
      return method==="generateContent"?new Response(body,{headers:{"content-type":"application/json"}}):nativeEventStream(body);
    },{upstreamTimeoutMs:20,streamIdleTimeoutMs:20});
    const result=await bounded(invoke(handler,nativeInput("stalled-"+method),{gateway:{...gateway,method}}).done);
    assert.equal(result.status,method==="generateContent"?504:200);
    if(method==="generateContent")assert.match(result.text,/aborted|timed out/);
    else {assert.equal(result.res.destroyed,true);assert.equal(result.res.writableEnded,false);}
    assert.equal(cancelled,true);
    assert.equal(handler.snapshot().active,0);
  }
});

test("native gateway finishes a delivered STOP and keeps later usage from a bounded trailer",async t=>{
  const ledger=[];let cancels=0,timer;
  t.after(()=>clearTimeout(timer));
  const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
    options.onUpstreamStart();
    const encoder=new TextEncoder();
    return nativeEventStream(new ReadableStream({
      start(controller){
        controller.enqueue(encoder.encode(geminiFrame(geminiEvent({text:"finished reply"}))));
        timer=setTimeout(()=>controller.enqueue(encoder.encode(geminiFrame({
          usageMetadata:{promptTokenCount:10,candidatesTokenCount:4,totalTokenCount:14}}))),35);
      },
      cancel(){cancels++;clearTimeout(timer);},
    }));
  },{streamIdleTimeoutMs:20,recordUsageFn:record=>ledger.push(record)});
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity");
  const request=nativeInput("native-stop-trailer");
  const reply=await bounded(runWithRequestContext({streamPerformance:tracker},()=>invoke(handler,request,{gateway}).done));
  tracker.finish({statusCode:reply.status});
  assert.match(reply.text,/"finishReason":"STOP"/);assert.match(reply.text,/"candidatesTokenCount":4/);
  assert.doesNotMatch(reply.text,/"error"/);
  assert.equal(metrics.snapshot().recent_requests.at(-1).outcome,"completed");
  assert.equal(ledger[0].usage.output_tokens,4);assert.equal(cancels,1);
  const duplicate=await invoke(handler,request,{gateway}).done;
  assert.equal(duplicate.status,409);assert.match(duplicate.text,/already received/);
});

test("the native trailer begins only after all declared candidates reach a terminal",async t=>{
  const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
    options.onUpstreamStart();
    const first={...geminiEvent({text:"first"}).candidates[0],finishReason:"MAX_TOKENS"};
    const second={...geminiEvent({text:"second"}).candidates[0],index:1};
    return nativeEventStream(geminiFrame({candidates:[first]})+geminiFrame({candidates:[second]}));
  });
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity");
  const reply=await runWithRequestContext({streamPerformance:tracker},()=>invoke(handler,
    {...nativeInput("two-candidates"),generationConfig:{candidateCount:2}},{gateway}).done);
  tracker.finish({statusCode:reply.status});
  assert.match(reply.text,/first/);assert.match(reply.text,/second/);
  assert.equal(metrics.snapshot().recent_requests.at(-1).outcome,"incomplete");
});

test("a malformed native usage trailer cannot interrupt an already delivered terminal",async t=>{
  const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
    options.onUpstreamStart();
    return nativeEventStream(geminiFrame(geminiEvent({text:"finished reply"}))+"data: malformed trailer\n\n");
  });
  const result=await invoke(handler,nativeInput("native-malformed-trailer"),{gateway}).done;
  assert.match(result.text,/"finishReason":"STOP"/);assert.doesNotMatch(result.text,/"error"/);
  assert.equal(result.res.writableEnded,true);assert.equal(result.res.destroyed,false);
});

test("native gateway errors before stream headers still have a complete HTTP error body",async t=>{
  const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
    options.onUpstreamStart();
    return Response.json({unexpected:"non-streaming response"});
  });
  const result=await invoke(handler,nativeInput("native-non-sse-body"),{gateway}).done;
  assert.equal(result.status,502);assert.match(result.text,/Expected a Gemini response stream/);
  assert.equal(result.res.writableEnded,true);assert.equal(result.res.destroyed,false);
});

test("an empty native candidate does not discard the other requested candidate",async t=>{
  const {handler,gateway}=nativeGatewayFixture(t,async(_body,options)=>{
    options.onUpstreamStart();
    const first={index:0,finishReason:"STOP"};
    const second={...geminiEvent({text:"usable second candidate"}).candidates[0],index:1};
    return nativeEventStream(geminiFrame({candidates:[first]})+geminiFrame({candidates:[second]}));
  });
  const reply=await invoke(handler,{...nativeInput("one-empty-candidate"),generationConfig:{candidateCount:2}},{gateway}).done;
  assert.match(reply.text,/usable second candidate/);
  assert.doesNotMatch(reply.text,/"error"/);
});

test("the native provider preserves pre-send proof without releasing ambiguous dispatches",async t=>{
  for(const proven of [true,false]){
    let attempts=0;
    const root="https://fixture.invalid/v1beta";
    const provider=createApiProvider({config:{id:"api_fixture",name:"Gemini fixture",enabled:true,base_url:root,
      key_env:"TEST_API_KEY",auth_header:"bearer",endpoints:{gemini:root+"/models"},models:[{id:"fixture-native",protocols:["gemini"]}]},
      env:{TEST_API_KEY:"synthetic"},networkFactory:async()=>({close(){},async fetch(){
        if(++attempts>1)return Response.json(geminiEvent({text:"safe retry"}));
        const error=Object.assign(new Error("synthetic transport failure"),{code:"ECONNRESET"});
        throw proven?proveUpstreamNotSent(error):error;
      }})});
    t.after(()=>provider.close());
    const {handler,gateway}=nativeGatewayFixture(t,provider.client.gemini);
    const request=nativeInput("native-pre-send-"+proven),options={gateway:{...gateway,method:"generateContent"}};
    const first=await invoke(handler,request,options).done;
    assert.equal(first.status,502);
    assert.equal(first.res.headers["x-should-retry"],proven?undefined:"false");
    const retry=await invoke(handler,request,options).done;
    assert.equal(retry.status,proven?200:409,retry.text);
    if(!proven){
      assert.equal(retry.res.headers["x-should-retry"],"false");
      assert.match(retry.text,/connection to the source dropped before response headers arrived/);
    }
    assert.equal(attempts,proven?2:1);
  }
});

test("gateway observes tool argument progress before delivering the completed tool call", async () => {
  let time=0, controller;
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"],now:()=>time});
  const tracker=metrics.begin("antigravity",{requestId:"tool-progress"});
  const upstreamReady=Promise.withResolvers();
  const stream=new ReadableStream({start(value){controller=value;}});
  const f=fixture({client:{async chatCompletions(_body,options){
    options.onUpstreamStart();
    time=4500;
    upstreamReady.resolve();
    return new Response(stream,{headers:{"content-type":"text/event-stream"}});
  }}});
  const gateway={model:alias,launch:{},method:"streamGenerateContent"};
  const request={sessionId:"tool-progress",contents:[{role:"user",parts:[{text:"fixture"}]}],
    tools:[{functionDeclarations:[{name:"lookup"}]}]};
  const output=[];
  const run=runWithRequestContext({streamPerformance:tracker},()=>invoke(f.handler,request,{gateway,onWrite:chunk=>output.push(String(chunk))}));
  const send=event=>controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify(event)+"\n\n"));
  await bounded(upstreamReady.promise);
  await new Promise(setImmediate);
  assert.equal(run.res.headersSent,true);
  time=18000;
  send({choices:[{delta:{tool_calls:[{index:0,id:"late",type:"function",function:{name:"lookup",arguments:'{"x":'}}]}}]});
  await new Promise(setImmediate);
  assert.ok(output.every(chunk=>!chunk.includes("functionCall")));
  time=77200;
  send({choices:[{delta:{tool_calls:[{index:0,function:{arguments:"1}"}}]},finish_reason:"tool_calls"}]});
  controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));controller.close();
  const reply=await bounded(run.done);
  tracker.finish({statusCode:reply.status});
  assert.equal(reply.status,200,reply.text);
  assert.equal(output.filter(chunk=>chunk.includes("functionCall")).length,1);
  const timing=metrics.snapshot().recent_requests.at(-1).timings_ms;
  assert.equal(timing.downstream_headers,4500);
  assert.equal(timing.upstream_first_bytes,18000);
  assert.equal(timing.upstream_first_content,18000);
  assert.equal(timing.downstream_first_content,77200);
});

test("gateway interrupts an open stream if its Copilot account changes before committing the terminal", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-agy-terminal-owner-"));
  const store=createAntigravityContinuationStore({home,env:{}});
  t.after(()=>{store.close();fs.rmSync(home,{recursive:true,force:true});});
  let profile="original-profile", dispatched=0;
  const f=fixture({continuationStore:store,continuationOwner:()=>profile,sourceProfile:()=>profile,guardSource:()=>profile,
    client:{async chatCompletions(_body,options){options.onUpstreamStart();dispatched++;return sse("first approved bytes");}}});
  const request={sessionId:"terminal-owner-change",contents:[{role:"user",parts:[{text:"fixture"}]}]};
  const result=await invoke(f.handler,request,{gateway:{model:alias,launch:{},method:"streamGenerateContent"},onWrite(value){
    if(String(value).includes("first approved bytes"))profile="different-profile";
  }}).done;
  assert.equal(result.status,200);
  assert.match(result.text,/first approved bytes/);
  assert.doesNotMatch(result.text,/finishReason|"error"/);
  assert.equal(result.res.destroyed,true);
  assert.equal(result.res.writableEnded,false);
  assert.equal(dispatched,1);
});

test("standalone gateway safely accepts a new message during a serial tool batch", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-antigravity-interrupt-"));
  let store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const calls = ["a", "b"].map((id, index) => ({ index, id, type: "function",
    function: { name: "lookup", arguments: JSON.stringify({ index }) } }));
  const message = text => ({ role: "user", parts: [{ text }] });
  const call = index => ({ role: "model", parts: [{ functionCall: { name: "lookup", args: { index }, id: calls[index].id } }] });
  const result = index => ({ role: "user", parts: [{ functionResponse: { name: "lookup", response: { index } } }] });
  const upstream = [];
  const open = () => fixture({ continuationStore: store, continuationOwner: () => "fixture-owner",
    sourceProfile: () => "fixture-profile",
    client: { async chatCompletions(value, options) {
      options.onUpstreamStart();
      upstream.push(value);
      if (["start", "unexpected-tool-reply"].includes(value.messages.at(-1)?.content)) return new Response("data: "+JSON.stringify({
        choices: [{ delta: { tool_calls: calls }, finish_reason: "tool_calls" }],
      })+"\n\ndata: [DONE]\n\n");
      return sse();
    } },
  }).handler;
  for (const [scenario, tail, keep, advance] of [
    ["empty-tail", [], [], false],
    ["missing-result", [call(0)], [], false],
    ["unissued-step", [call(0), result(0)], ["a"], false],
    ["finished-batch", [call(0), result(0), call(1), result(1)], ["a", "b"], true],
  ]) {
    let handler = open();
    let launch = {};
    const request = contents => invoke(handler, {
      sessionId: scenario, contents, tools: [{ functionDeclarations: [{ name: "lookup" }] }],
    }, { gateway: { model: alias, launch, method: "streamGenerateContent" } }).done;
    const start = message("start");
    const first = await request([start]);
    assert.equal(first.status, 200, first.text);
    assert.match(first.text, /"id":"a"/);
    assert.doesNotMatch(first.text, /"id":"b"/);
    if (advance) {
      const step = await request([start, call(0), result(0)]);
      assert.equal(step.status, 200, step.text);
      assert.match(step.text, /"id":"b"/);
      const changed = result(0);
      changed.parts[0].functionResponse.response.index = 9;
      assert.equal((await request([start, call(0), changed, message("new request")])).status, 409);
    } else {
      const before = upstream.length;
      const forged = await request([start, call(0), result(0), call(1), result(1)]);
      assert.equal(forged.status, 409);
      assert.match(forged.text, /CCDX recovery [a-f0-9]{8}/);
      assert.equal(upstream.length, before);
    }

    store.close();
    store = createAntigravityContinuationStore({ home, env: {} });
    handler = open();
    launch = {};
    const resume = [start, ...tail, message("new request")];
    const before = upstream.length;
    const interrupted = await request(resume);
    assert.equal(interrupted.status, 200, interrupted.text);
    assert.equal(upstream.length, before + 1);
    assert.equal(upstream.at(-1).tools, undefined);
    assert.equal(upstream.at(-1).messages.at(-1).content, "new request");
    assert.deepEqual(upstream.at(-1).messages.filter(item => item.role === "tool").map(item => item.tool_call_id), keep);
    assert.equal((await request(resume)).status, 409);
    assert.equal(upstream.length, before + 1);
    const later = await request([...resume, { role: "model", parts: [{ text: "ok", thoughtSignature: "app-metadata" }] },
      message("continue")]);
    assert.equal(later.status, 200, later.text);
    assert.equal(upstream.length, before + 2);
    assert.equal(upstream.at(-1).tools.length, 1);
    assert.deepEqual(upstream.at(-1).messages.filter(item => item.role === "tool").map(item => item.tool_call_id), keep);
  }

  const handler = open(), gateway = { model: alias, launch: {}, method: "streamGenerateContent" };
  const request = contents => invoke(handler, { sessionId: "unexpected-recovery-output", contents,
    tools: [{ functionDeclarations: [{ name: "lookup" }] }],
  }, { gateway }).done;
  assert.equal((await request([message("start")])).status, 200);
  const intercepted = await request([message("start"), call(0), message("unexpected-tool-reply")]);
  assert.equal(intercepted.status, 200);
  assert.equal(intercepted.res.destroyed, true);
  assert.equal(intercepted.res.writableEnded, false);
  assert.doesNotMatch(intercepted.text, /functionCall|finishReason/);
});

async function bounded(promise){
  let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("fixture did not settle")),1500)})])}finally{clearTimeout(timer)}
}

test("reused upstream tool IDs stay distinct across batches, streaming modes and restart", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-antigravity-tool-ids-"));
  const stores = [];
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const user = text => ({ role: "user", parts: [{ text }] });
  const model = call => ({ role: "model", parts: [{ functionCall: call }] });
  const result = call => ({ role: "user", parts: [{ functionResponse: { name: call.name, id: call.id, response: call.args } }] });
  for (const stream of [false, true]) {
    const opens = [], history = [];
    const open = () => {
      const continuationStore = createAntigravityContinuationStore({ home, env: {} });
      stores.push(continuationStore);
      const handler = fixture({ continuationStore, continuationOwner: () => "owner", sourceProfile: () => "profile",
        client: { async chatCompletions(value, options) {
          options.onUpstreamStart();
          opens.push(value);
          const text = value.messages.at(-1)?.content;
          const n = text === "request one call" ? 1 : text === "request two calls" ? 2 : 0;
          const tool_calls = Array.from({ length: n }, (_value, index) => ({ index, id: "fc_0", type: "function",
            function: { name: "lookup", arguments: JSON.stringify({ index, n }) } }));
          const reply = n ? { tool_calls, reasoning_opaque: "opaque-for-" + n } : { content: "ok" };
          const choice = { [stream ? "delta" : "message"]: reply, finish_reason: n ? "tool_calls" : "stop" };
          return stream ? new Response("data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n")
            : Response.json({ choices: [choice] });
        } },
      }).handler;
      const gateway = { model: alias, launch: {}, method: stream ? "streamGenerateContent" : "generateContent" };
      return async () => {
        const reply = await invoke(handler, { sessionId: "tool-ids-" + stream, contents: history,
          tools: [{ functionDeclarations: [{ name: "lookup" }] }] }, { gateway }).done;
        assert.equal(reply.status, 200, reply.text);
        const chunks = stream ? reply.text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
          : [JSON.parse(reply.text)];
        return chunks.flatMap(chunk => chunk.candidates[0].content?.parts ?? []);
      };
    };
    let send = open();
    history.push(user("request one call"));
    const [{ functionCall: first }] = await send();
    assert.equal(first.id, "fc_0");
    history.push(model(first), result(first));
    assert.deepEqual(await send(), [{ text: "ok" }]);
    history.push({ role: "model", parts: [{ text: "ok" }] }, user("request two calls"));
    const [{ functionCall: a }] = await send();
    assert.notEqual(a.id, first.id);
    history.push(model(a), result(a));
    const [{ functionCall: b }] = await send();
    assert.equal(opens.length, 3);
    assert.notEqual(b.id, first.id);
    assert.notEqual(b.id, a.id);
    stores.at(-1).close();
    send = open();
    history.push(model(b), result(b));
    assert.deepEqual(await send(), [{ text: "ok" }]);
    const { messages } = opens.at(-1), toolTurn = messages.find(message => message.tool_calls?.length === 2);
    assert.equal(toolTurn.reasoning_opaque, "opaque-for-2");
    assert.deepEqual(toolTurn.tool_calls.map(call => call.id), ["fc_0", b.id]);
    assert.deepEqual(messages.filter(message => message.role === "tool").map(message => message.tool_call_id), ["fc_0", "fc_0", b.id]);
    await assert.rejects(send, /409/);
    assert.equal(opens.length, 4);
  }
});

test("prompt-only Gemini blocks survive native JSON and SSE as a content filter result", async () => {
  const blocked = { promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "fixture" } };
  for (const stream of [false, true]) {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const tracker = metrics.begin("antigravity", { application: "gemini_app" });
    const f = fixture({ resolveNativeModel: () => ({ source: "api_fixture", model: "gemini-fixture", transport: { client: {
      async gemini(_body, options) {
        options.onUpstreamStart();
        return stream ? new Response(`data: ${JSON.stringify(blocked)}\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(blocked);
      },
    } } }) });
    const result = await runWithRequestContext({ streamPerformance: tracker }, () =>
      invoke(f.handler, body("ccdx-gemini-fixture"), stream ? {} : { url: "/antigravity/v1internal:generateContent" }).done);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200);
    const envelope = JSON.parse(stream ? result.text.split("\n")[0].slice(6) : result.text);
    assert.deepEqual(envelope.response.promptFeedback, blocked.promptFeedback);
    const observation = metrics.snapshot().recent_requests.at(-1);
    assert.equal(observation.outcome, "incomplete");
    assert.equal(observation.stop_reason, "content_filter");
  }
});

test("Copilot Antigravity preserves retry guidance and correlation without exposing the source body or retrying",async()=>{
  let calls=0;const evidence=[],gate=createRequestAdmission({maxBytes:4096});
  const f=fixture({acquireRequest:gate,client:{chatCompletions:async()=>{
    calls++;return new Response("private source body",{status:429,headers:{"Retry-After":"23.2","X-GitHub-Request-Id":"abc:123","Set-Cookie":"private=example"}});
  }}});
  const result=await runWithRequestContext({onHttpError:value=>evidence.push(value)},()=>invoke(f.handler,body()).done);
  assert.equal(result.status,429);assert.equal(calls,1);
  const headers=new Headers(result.res.headers);
  assert.equal(headers.get("Retry-After"),"24");assert.equal(headers.get("X-Upstream-Request-Id"),"abc:123");
  assert.equal(headers.has("Set-Cookie"),false);assert.doesNotMatch(result.text,/private/);
  assert.equal(evidence.at(-1)?.origin,"upstream_http");
  assert.equal(gate.diagnostics().activeBytes,0, "Upstream failure releases request-body admission");
});

test("held Google and Copilot streams release body admission before another client enters",async()=>{
  for(const native of [true,false])for(const compressed of [true,false]){
    const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:500}),opened=Promise.withResolvers();
    let responseBody,privacySession,restorationReleased=0;
    const response=new Response(new ReadableStream({start(controller){responseBody=controller}}),{headers:{"content-type":"text/event-stream"}});
    const f=fixture({acquireRequest:gate,privacy:{prepareSession:async value=>(privacySession={body:value,count:0,restoreValue:value=>value,restoreToolValue:value=>value,release(){restorationReleased++}})},
      fetchGoogle:async()=>response,client:{chatCompletions:async()=>response}});
    const request=body(native?"native-model":alias);request.request.contents[0].parts[0].text="private history ".repeat(80);
    const raw=compressed?gzipSync(JSON.stringify(request)):JSON.stringify(request);
    const headers=compressed?{"content-encoding":"gzip"}:{};
    const call=invoke(f.handler,request,{raw,headers,onWrite:()=>opened.resolve()});
    responseBody.enqueue(new TextEncoder().encode(native?'data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\n':'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
    try{
      await bounded(opened.promise);
      assert.equal(call.res.writableEnded,false);assert.equal(f.handler.snapshot().active,1);
      assert.equal(gate.diagnostics().activeBytes,0);assert.equal(gate.diagnostics().decodedBodyBytes,0);
      if(!native){assert.equal(privacySession.body,null);assert.equal(restorationReleased,0,"Response restoration stays alive until stream completion")}
      const releaseOther=await bounded(gate({headers:{"content-length":"2"}}));releaseOther();
      assert.equal(gate.diagnostics().timedOut,0);
    }finally{
      responseBody.enqueue(new TextEncoder().encode(native?'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n':'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      responseBody.close();await bounded(call.done);
    }
    assert.equal(gate.diagnostics().activeRequests,0);if(!native)assert.equal(restorationReleased,1);
  }
});

test("preparation and compaction retain input admission until their last upstream request completes",async()=>{
  for(const native of [true,false]){
    const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:500}),preparing=Promise.withResolvers(),prepared=Promise.withResolvers(),recovering=Promise.withResolvers(),recovered=Promise.withResolvers();
    const f=fixture({acquireRequest:gate,guardSource:async()=>{preparing.resolve();await prepared.promise},resolveCompactionSource:()=>({source:native?"google":"github",model:native?"native-model":alias}),
      compaction:{run:async({body:input,native:open,options})=>{recovering.resolve();await recovered.promise;assert.ok(input.request||input.messages);return open(input,options)}}});
    const value=body(native?"native-model":alias);value.requestType="summarization";value.request.labels={root_cascade_id:"admission-fixture"};
    const bytes=Buffer.byteLength(JSON.stringify(value));
    const call=invoke(f.handler,value);let other;
    try{
      await bounded(preparing.promise);assert.equal(gate.diagnostics().activeBytes,bytes);
      other=gate({headers:{"content-length":"2"}});await bounded(other);assert.equal(gate.diagnostics().queued,0);
      prepared.resolve();await bounded(recovering.promise);assert.equal(gate.diagnostics().activeBytes,bytes+2);assert.equal(gate.diagnostics().queued,0);
    }finally{prepared.resolve();recovered.resolve();await bounded(call.done);if(other)(await bounded(other))()}
    assert.equal(gate.diagnostics().activeBytes,0);
  }
});

test("Antigravity can send a short chunked generation while another app still holds a small reservation", async () => {
  const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:40}),held=await gate({headers:{"content-length":"256"}});
  const f=fixture({acquireRequest:gate}),value=body();
  try {
    const result=await bounded(invoke(f.handler,value,{headers:{"transfer-encoding":"chunked"}}).done);
    assert.equal(result.status,200);assert.equal(f.copilot.length,1);
    assert.equal(gate.diagnostics().queuedTotal,0);assert.equal(gate.stats().activeBytes,256);
  } finally { held(); }
  assert.equal(gate.stats().activeBytes,0);
});

test("only clearly bodyless control GETs skip the shared request-body queue",async()=>{
  const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:40}),held=await gate({headers:{}});
  const f=fixture({acquireRequest:gate}),url="/antigravity/v1internal:loadCodeAssist";
  try{
    const result=await bounded(invoke(f.handler,null,{url,method:"GET"}).done);
    assert.equal(result.status,200);assert.equal(f.google[0].request.method,"GET");assert.equal(f.google[0].request.body,undefined);
    assert.equal(gate.diagnostics().queuedTotal,0);assert.equal(gate.diagnostics().total,1);
    for(const input of [{method:"GET",headers:{"transfer-encoding":"chunked"}},{method:"GET",headers:{"content-length":"1"}},{}]){
      const attempt=await bounded(invoke(f.handler,{}, {url,...input}).done);assert.equal(attempt.status,503);
    }
    assert.equal(f.google.length,1);assert.equal(gate.diagnostics().timedOut,3);
  }finally{held()}
});

test("short read-only control POSTs progress behind a queued whole-pool upload",async()=>{
  const gate=createRequestAdmission({maxBytes:32768,waitTimeoutMs:2000}),held=await gate({headers:{"content-length":"512"}});
  const f=fixture({acquireRequest:gate}),controlURL="/antigravity/v1internal:fetchUserInfo";
  const exclusive=gate({headers:{"content-length":"32768"}});
  const raw=JSON.stringify({project:"local-test-fixture"});
  const headers={"content-length":String(Buffer.byteLength(raw))};
  const blocked=[];
  try{
    const result=await bounded(invoke(f.handler,null,{url:controlURL,raw,headers}).done);
    assert.equal(result.status,200);assert.equal(f.google.length,1);
    for(const options of [
      {url:"/antigravity/v1internal:writeTrajectoryAcls",headers},
      {url:controlURL,headers:{"transfer-encoding":"chunked"}},
      {url:controlURL,headers:{"content-length":"8193"}},
      {url:controlURL,headers:{...headers,"content-encoding":"gzip"}},
    ])blocked.push(invoke(f.handler,null,{raw,...options}));
    assert.equal(gate.diagnostics().queued,5);assert.equal(f.google.length,1);
  }finally{
    for(const request of blocked)request.req.emit("aborted");
    await bounded(Promise.all(blocked.map(request=>request.done)));
    held();(await exclusive)();
  }
  assert.equal(gate.stats().activeBytes,0);
});

test("short control lane bounds concurrent fetches and gives the slot back after a disconnect",async()=>{
  const pending=[];
  const f=fixture({fetchGoogle:(_url,{signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});pending.push(resolve);
  })});
  const options={url:"/antigravity/v1internal:fetchUserInfo",raw:"{}",headers:{"content-length":"2"}};
  const reads=Array.from({length:5},()=>invoke(f.handler,null,options));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length,4);
  assert.equal(f.handler.snapshot().short_control_queue.waiting,1);
  reads[0].req.emit("aborted");
  await bounded(reads[0].done);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length,5);
  for(const resolve of pending.slice(1))resolve(Response.json({}));
  assert.deepEqual(await Promise.all(reads.slice(1).map(read=>bounded(read.done).then(reply=>reply.status))),[200,200,200,200]);
  assert.equal(f.handler.snapshot().short_control_queue.active,0);
});

test("Copilot success headers without a stream return 502 before opening downstream SSE",async()=>{
  const f=fixture({client:{chatCompletions:async()=>new Response(null)}});
  const result=await invoke(f.handler,body()).done;
  assert.equal(result.status,502);assert.match(new Headers(result.res.headers).get("content-type"),/application\/json/i);
  assert.match(result.text,/stream has no body/);
});

test("admission timeout stays local 503 and does not consume the request-body deadline",async()=>{
  const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:40}),held=await gate({headers:{}}),errors=[];
  const performance=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=performance.begin("antigravity");
  const f=fixture({acquireRequest:gate,requestBodyTimeoutMs:5});
  try{
    const result=await bounded(runWithRequestContext({streamPerformance:tracker,onHttpError:value=>errors.push(value)},()=>invoke(f.handler,body()).done));
    tracker.finish({statusCode:result.status});
    assert.equal(result.status,503);assert.equal(f.copilot.length+f.google.length,0);
    assert.equal(result.res.headers["Retry-After"],"1");
    assert.equal(gate.diagnostics().timedOut,1);assert.equal(gate.diagnostics().aborted,0);assert.equal(gate.diagnostics().queued,0);
    assert.equal(errors[0].origin,"transport");assert.equal(errors[0].code,"ccdx_request_admission_unavailable");
    const recent=performance.snapshot().recent_requests[0];assert.ok(recent.timings_ms.admission>=5);assert.equal(recent.upstream_attempts,0);
  }finally{held()}
});

test("source waiting rejection keeps Retry-After and source admission attribution",async()=>{
  const errors=[],f=fixture({client:{chatCompletions:async()=>{throw Object.assign(new Error("Source recovery is pending"),{
    code:"ccdx_source_limited",origin:"source_admission",statusCode:429,retryAfterMs:60000})}}});
  const result=await runWithRequestContext({onHttpError:value=>errors.push(value)},()=>invoke(f.handler,body()).done);
  assert.equal(result.status,429);assert.equal(result.res.headers["Retry-After"],"60");
  assert.equal(errors[0].origin,"source_admission");assert.equal(errors[0].code,"ccdx_source_limited");
});

test("body, upstream and compaction deadlines return their own status and release all admission",async()=>{
  for(const reason of ["body","upstream","compaction"]){
    const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:500}),errors=[];
    const waitForAbort=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener("abort",()=>reject(signal.reason),{once:true})});
    const f=fixture({acquireRequest:gate,requestBodyTimeoutMs:20,upstreamTimeoutMs:20,streamIdleTimeoutMs:20,
      ...(reason==="compaction"?{compaction:{run:async({options,onActivity})=>{onActivity();return waitForAbort(options.signal)}}}:{}),client:{chatCompletions:async(_,{signal})=>waitForAbort(signal)}});
    const value=body();if(reason==="compaction")value.requestType="summarization";
    const call=runWithRequestContext({onHttpError:value=>errors.push(value)},()=>invoke(f.handler,value,reason==="body"?{input:new Readable({read(){}})}:{}));
    const result=await bounded(call.done);
    assert.equal(result.status,reason==="body"?408:504);assert.equal(errors[0].origin,"transport");
    assert.equal(errors[0].code,reason==="body"?"request_body_timeout":reason==="compaction"?"compaction_idle_timeout":"upstream_timeout");
    assert.equal(gate.diagnostics().activeRequests,0);assert.equal(gate.diagnostics().decodedBodyBytes,0);assert.equal(f.handler.snapshot().active,0);
  }
});

test("the Copilot headers override does not extend the wait for the first stream chunk", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = Promise.withResolvers();
  const f = fixture({ copilotTimeoutMs: 500, streamIdleTimeoutMs: 80, client: { chatCompletions: async (_, { signal, onUpstreamStart }) => {
    onUpstreamStart();
    return new Response(new ReadableStream({
      start(controller) { signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }); },
      pull() { reading.resolve(signal); },
    }));
  } } });
  const done = invoke(f.handler, body()).done;
  const signal = await reading.promise;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(79);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  const result = await done;
  assert.equal(result.status, 200);
  assert.match(result.text, /"code":504/);
});

test("a completed one-shot send releases local input before headers, while compaction retains it", async () => {
  for (const compacting of [false, true]) {
    const gate = createRequestAdmission({ maxBytes: 4096 }), opened = Promise.withResolvers(), pending = Promise.withResolvers();
    const f = fixture({ acquireRequest: gate, client: { chatCompletions: async (_, options) => {
      opened.resolve(options.onBodySent);
      return pending.promise;
    } } });
    const request = body(alias, compacting ? "summarization" : "agent");
    const call = invoke(f.handler, request);
    const sent = await bounded(opened.promise);
    assert.ok(gate.diagnostics().activeBytes > 0);
    if (compacting) assert.equal(sent, undefined);
    else {
      sent();sent();
      assert.equal(gate.diagnostics().activeRequests, 0);
      assert.equal(gate.diagnostics().activeBytes, 0);
      assert.equal(call.res.headersSent, false);
    }
    pending.resolve(sse("fixture"));
    assert.equal((await call.done).status, 200);
    assert.equal(gate.diagnostics().activeBytes, 0);
  }
});

test("an explicitly selected native Gemini alias preserves tool numbers and uses only that source", async () => {
  const id = "ccdx-gemini-api_fixture-gemini-model", calls = [], guarded = [];
  const selected = { id, model: "gemini-model", source: "api_fixture", maxTokens: 1000000, transport: {
    profileId: () => "api-fixture-profile",
    client: { gemini: async (value, options) => {
      options.onUpstreamStart();
      calls.push({ value, options });
      if (options.countTokens) return Response.json({ totalTokens: 32 });
      return new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"lookup","args":{"key":9007199254740993}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":2,"totalTokenCount":14}}\n\n',
        { headers: { "content-type": "text/event-stream" } });
    } },
  } };
  const f = fixture({ resolveNativeModel: model => model === id ? selected : null, guardSource: (_, source) => guarded.push(source) });
  const request = body(id);
  request.request.contents.push({ role: "user", parts: [] });
  const result = await invoke(f.handler, request).done;
  assert.equal(result.status, 200);
  assert.match(result.text, /"response":\{"candidates".*9007199254740993/);
  assert.equal(calls[0].value.model, "gemini-model");
  assert.deepEqual(calls[0].value.request.contents, request.request.contents);
  assert.equal(calls[0].options.stream, true);
  assert.deepEqual(guarded, ["api_fixture"]);
  assert.equal(f.records[0].provider, "api_fixture");
  assert.equal(f.records[0].usage.total_tokens, 14);
  assert.equal((await invoke(f.handler, body(id), { url: "/antigravity/v1internal:countTokens" }).done).text, '{"totalTokens":32}');
  assert.equal((await invoke(f.handler, body(id + "-removed")).done).status, 503);
  assert.equal(f.handler.snapshot().custom_generation, 1);
  assert.equal(f.google.length + f.copilot.length, 0);
});

test("queued client cancellation is 499 and leaves no reservation or upstream call",async()=>{
  const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:500}),held=await gate({headers:{}}),errors=[];
  const f=fixture({acquireRequest:gate});
  const call=runWithRequestContext({onHttpError:value=>errors.push(value)},()=>invoke(f.handler,body()));
  try{
    assert.equal(gate.diagnostics().queued,1);call.req.emit("aborted");
    assert.equal((await bounded(call.done)).status,499);assert.equal(errors[0].origin,"client_disconnect");
    assert.equal(gate.diagnostics().aborted,1);assert.equal(gate.diagnostics().queued,0);assert.equal(f.copilot.length+f.google.length,0);
  }finally{held()}
  assert.equal(gate.diagnostics().activeRequests,0);
});

test("invalid plain and compressed bodies release every reservation before returning",async()=>{
  for(const headers of [{},{"content-encoding":"gzip"}]){
    const gate=createRequestAdmission({maxBytes:4096,waitTimeoutMs:500}),f=fixture({acquireRequest:gate});
    const result=await invoke(f.handler,null,{raw:"invalid JSON or gzip",headers}).done;
    assert.equal(result.status,400);assert.equal(f.google.length+f.copilot.length,0);
    const state=gate.diagnostics();assert.equal(state.activeRequests,0);assert.equal(state.decodedBodyBytes,0);assert.equal(state.decompressionsActive,0);
  }
});

test("catalog merging preserves native models, defaults, and quotas without enum collisions",()=>{
  const native={models:{native:{model:"MODEL_PLACEHOLDER_M500",quotaInfo:{remaining:10}}},defaultAgentModelId:"native",agentModelSorts:[{groups:[{modelIds:["native"]}]}],entitlements:{keep:true}};
  const before=structuredClone(native),result=mergeAntigravityModels(native,catalog);
  assert.deepEqual(native,before);assert.deepEqual(result.models.native,before.models.native);assert.equal(result.defaultAgentModelId,"native");assert.deepEqual(result.entitlements,{keep:true});
  assert.equal(new Set(Object.values(result.models).map(x=>x.model)).size,7);assert.equal(result.agentModelSorts[0].groups[0].modelIds[0],"native");
  assert.ok(antigravityCopilotModels(catalog).every(model=>model.displayName.toLowerCase().includes("gemini")),"Gemini App filters models by their display label");
  assert.equal(result.agentModelSorts[0].groups[0].modelIds.length,7,"Native and Copilot models must share the first group for Gemini App");
  assert.equal(mergeAntigravityModels(native,[]),native);
});
test("an Antigravity default changes only a compatible agent catalog, not explicit requests",async()=>{
  const preferred="ccdx-copilot-gemini-4-argon-medium";
  const native={models:{native:{model:"NATIVE",maxTokens:123}},defaultModelId:"native",defaultAgentModelId:"native"};
  const f=fixture({defaultModel:()=>preferred,fetchGoogle:async()=>Response.json(native)});
  const result=await invoke(f.handler,{}, {url:"/antigravity/v1internal:fetchAvailableModels"}).done,merged=JSON.parse(result.text);
  assert.equal(merged.defaultAgentModelId,preferred);assert.equal(merged.defaultModelId,"native");assert.deepEqual(merged.models.native,native.models.native);
  assert.equal(f.handler.snapshot().catalog_default_model,preferred);
  assert.equal((await invoke(f.handler,body()).done).status,200);assert.equal(f.copilot[0].value.model,"gemini-4-carbon");assert.equal(f.copilot[0].value.reasoning_effort,"high");
  assert.equal(mergeAntigravityModels(native,catalog,[alias],preferred).defaultAgentModelId,"native");
  assert.equal(Object.hasOwn(mergeAntigravityModels({models:native.models},catalog,null,preferred),"defaultAgentModelId"),false);
  assert.equal(mergeAntigravityModels({...native,defaultAgentModelId:23},catalog,null,preferred).defaultAgentModelId,23);
});
test("native grouped choices route and pin the exact selected alias in a conversation",async()=>{
  const parent="ccdx-copilot-gemini-4-carbon",level=parent+"-medium",pins=[];
  const native={models:{native:{model:"NATIVE"},"native-low":{model:"NATIVE_LOW"},"native-high":{model:"NATIVE_HIGH"}},
    groupedModels:{native:{displayName:"Native",defaultThinkingSuffix:"low",
      supportedThinkingLevels:[{thinkingSuffix:"low",thinkingDisplayName:"Low"},{thinkingSuffix:"high",thinkingDisplayName:"High"}]}},
    defaultAgentModelId:"native",agentModelSorts:[{groups:[{modelIds:["native"]}]}]};
  const f=fixture({defaultModel:()=>level,prepareConversationBinding:body=>{pins.push(body.model);},fetchGoogle:async()=>Response.json(native)});
  assert.equal((await invoke(f.handler,{}, {url:"/antigravity/v1internal:fetchAvailableModels"}).done).status,200);
  assert.ok(!f.handler.snapshot().catalog_models.includes(parent));
  assert.equal(f.handler.snapshot().catalog_group_count,2);
  assert.equal((await invoke(f.handler,body(parent)).done).status,200);
  const groupedHigh=body(parent);
  groupedHigh.request.generationConfig.thinkingConfig.thinkingLevel="HIGH";
  assert.equal((await invoke(f.handler,groupedHigh).done).status,200);
  assert.equal((await invoke(f.handler,body(alias)).done).status,200);
  groupedHigh.request.generationConfig.thinkingConfig.thinkingLevel="MAX";
  assert.equal((await invoke(f.handler,groupedHigh).done).status,400);
  assert.deepEqual(f.copilot.map(call=>call.value.reasoning_effort),["medium","high","high"]);
  assert.deepEqual(pins,[level,alias,alias]);
});

test("an explicit grouped effort survives a flat catalog read by another client and honors revoked selection", async () => {
  const parent = "ccdx-copilot-gemini-4-carbon";
  const catalogPath = "/antigravity/v1internal:fetchAvailableModels";
  let grant = null;
  let nativeGeneration = 0;
  const native = { models: { native: { model: "NATIVE" } } };
  const options = {
    groupCapable: agent => agent === "grouped-client",
    generationSettings: () => ({ selection: grant }),
    selectedModels: () => grant,
    fetchGoogle: async url => {
      if (!url.endsWith("fetchAvailableModels")) nativeGeneration++;
      return Response.json(native);
    },
  };
  const f = fixture(options);
  const request = body(parent);
  request.request.generationConfig.thinkingConfig.thinkingLevel = "HIGH";
  const grouped = await invoke(f.handler, {}, { url: catalogPath, headers: { "user-agent": "grouped-client" } }).done;
  assert.ok(JSON.parse(grouped.text).groupedModels[parent]);
  const flat = await invoke(f.handler, {}, { url: catalogPath, headers: { "user-agent": "flat-client" } }).done;
  assert.equal(JSON.parse(flat.text).groupedModels, undefined);
  assert.equal(f.handler.snapshot().catalog_group_count, 0);
  assert.equal((await invoke(f.handler, request).done).status, 200);
  assert.equal(f.copilot[0].value.model, "gemini-4-carbon");
  assert.equal(f.copilot[0].value.reasoning_effort, "high");
  assert.equal((await invoke(f.handler, body(parent)).done).status, 200);
  assert.equal(f.copilot[1].value.reasoning_effort, "medium");

  const restarted = fixture(options);
  assert.equal((await invoke(restarted.handler, body(parent)).done).status, 503);
  assert.equal((await invoke(restarted.handler, request).done).status, 200);
  assert.equal(restarted.copilot[0].value.reasoning_effort, "high");
  grant = [parent + "-low"];
  assert.equal((await invoke(f.handler, request).done).status, 503);
  assert.equal(f.copilot.length, 2);
  assert.equal(nativeGeneration, 0);
});
test("Copilot main requests use the advertised model and level without forwarding Google authorization",async()=>{
  const f=fixture(),result=await invoke(f.handler,body()).done;
  assert.equal(result.status,200);assert.equal(f.google.length,0);assert.equal(f.copilot.length,1);
  assert.equal(f.copilot[0].value.model,"gemini-4-carbon");assert.equal(f.copilot[0].value.reasoning_effort,"high");assert.equal(JSON.stringify(f.copilot).includes("GOOGLE_FIXTURE"),false);
  assert.match(result.text,/"finishReason":"STOP"/);assert.deepEqual(f.copilot[0].options.retryOptions,{retries:2,requireUnsent:true});
});
test("native Google main requests retain their model and authorization",async()=>{
  const f=fixture();assert.equal((await invoke(f.handler,body("gemini-4-argon")).done).status,200);
  assert.equal(f.copilot.length,0);assert.equal(f.google.length,1);assert.equal(f.google[0].request.headers.authorization,"Bearer GOOGLE_FIXTURE");
  assert.equal(JSON.parse(f.google[0].request.body).model,"gemini-4-argon");
});
test("unattributed background summaries use Copilot even when the requested model is Google",async()=>{
  const f=fixture();const result=await invoke(f.handler,body("gemini-3.8-flash","checkpoint")).done;
  assert.equal(result.status,200);assert.equal(f.google.length,0);assert.equal(f.copilot[0].value.model,"gemini-4-carbon");assert.equal(f.copilot[0].value.reasoning_effort,"low");
});
test("search uses Copilot sources and never Google's inference service",async()=>{
  const queries=[],f=fixture({searchFn:async(value)=>{queries.push(value);return Response.json({output:"Fixture excerpt",results:[{type:"text_result",url:"https://example.test/actual",title:"Fixture"}]})}});
  const result=await invoke(f.handler,body("gemini-3.8-flash","web_search"),{url:"/antigravity/v1internal:generateContent"}).done;
  assert.equal(result.status,200);assert.equal(f.google.length,0);assert.equal(f.copilot.length,0);assert.equal(queries[0].commands.search_query[0].q,"fixture");
  assert.equal(JSON.parse(result.text).response.candidates[0].groundingMetadata.groundingChunks[0].web.uri,"https://example.test/actual");
});
test("unsupported or paused Copilot requests never fall back to Google",async()=>{
  let background=0;
  const f=fixture({models:()=>({data:[]}),searchFn:async()=>{background++},imageFn:async()=>{background++}});
  for(const type of ["agent","checkpoint","web_search","image_gen"])assert.equal((await invoke(f.handler,body(alias,type)).done).status,503);
  assert.equal(f.google.length,0);assert.equal(background,0);
  const unknown=fixture();assert.equal((await invoke(unknown.handler,body(alias,"unknown_activity")).done).status,400);assert.equal(unknown.google.length,0);
});
test("ordinary Gemini endpoints and browser-origin callers cannot enter the Antigravity bridge",async()=>{
  const f=fixture();assert.equal((await invoke(f.handler,body(),{url:"/gemini/chat"}).done).status,404);
  assert.equal((await invoke(f.handler,body(),{headers:{origin:"https://example.test"}}).done).status,403);assert.equal(f.google.length+f.copilot.length,0);
});
test("large tool integers survive the incoming request and outgoing function call",async()=>{
  let seen;const f=fixture({sourceProfile:()=>"fixture-profile",guardSource:()=>"fixture-profile",client:{chatCompletions:async value=>{seen=value;return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"read","arguments":"{\\"n\\":9007199254740993}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')}}});
  const value=body();value.request.labels={root_cascade_id:"precise-tool-fixture"};value.request.tools=[{functionDeclarations:[{name:"read",parameters:{type:"OBJECT",properties:{n:{type:"INTEGER"}}}}]}];
  assert.equal((await invoke(f.handler,value).done).status,200);
  value.request.contents.push({role:"model",parts:[{functionCall:{id:"call",name:"read",args:{n:1}}}]},{role:"user",parts:[{functionResponse:{id:"call",name:"read",response:{output:"ok"}}}]});
  const raw=JSON.stringify(value).replace('"n":1','"n":9007199254740993');const result=await invoke(f.handler,value,{raw}).done;
  assert.equal(result.status,200);assert.match(seen.messages.find(x=>x.tool_calls).tool_calls[0].function.arguments,/9007199254740993/);assert.match(result.text,/9007199254740993/);
});
test("a truncated upstream stream after partial output destroys the response instead of ending 200 cleanly",async()=>{
  const f=fixture({client:{chatCompletions:async()=>new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')}}),result=await invoke(f.handler,body()).done;
  assert.equal(result.status,200);assert.match(result.text,/partial/);
  assert.equal(result.res.destroyed,true);assert.equal(result.res.writableEnded,false);
  assert.doesNotMatch(result.text,/"finishReason":"STOP"|"error"/);
});
test("a malformed Copilot event after output fails the same stream on the wire without replay", async()=>{
  let calls=0;
  const perf=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=perf.begin("antigravity");
  const f=fixture({client:{chatCompletions:async()=>{
    calls++;return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: not-json\n\n');
  }}});
  const result=await runWithRequestContext({streamPerformance:tracker},()=>invoke(f.handler,body()).done);
  tracker.finish({statusCode:result.status});
  assert.equal(result.status,200);assert.equal(calls,1);
  assert.match(result.text,/partial/);assert.equal(result.res.destroyed,true);assert.equal(result.res.writableEnded,false);
  assert.doesNotMatch(result.text,/"finishReason":"STOP"|"error"/);
  assert.equal(perf.snapshot().recent_requests.at(-1).outcome,"failed");
});
test("privacy sessions restore split text tokens and release on completion",async()=>{
  const token="{{CCDX_"+"a".repeat(24)+"}}";let released=false,masked=false;
  const f=fixture({privacy:{prepareSession:async value=>{value.messages[0].content=token;masked=true;return {body:value,count:1,restoreText:text=>text.replaceAll(token,"fixture-secret"),restoreValue:value=>value,restoreToolValue:value=>value,release(){released=true}}}},
    client:{chatCompletions:async()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:token.slice(0,12)}}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{content:token.slice(12)},finish_reason:"stop"}]})+'\n\ndata: [DONE]\n\n')}});
  const result=await invoke(f.handler,body()).done;assert.equal(masked,true);assert.equal(released,true);assert.match(result.text,/fixture-secret/);assert.doesNotMatch(result.text,/CCDX_aaaa/);
});

test("unselected Copilot models are absent from discovery and rejected before either provider receives history",async()=>{
  const native={models:{native:{model:"NATIVE"}},agentModelSorts:[{groups:[{modelIds:["native"]}]}]};
  const merged=mergeAntigravityModels(native,catalog,[alias]);assert.deepEqual(Object.keys(merged.models),["native",alias]);
  assert.deepEqual(mergeAntigravityModels(native,catalog,[]),native);
  const f=fixture({selectedModels:()=>[]});const result=await invoke(f.handler,body()).done;
  assert.equal(result.status,503);assert.equal(f.google.length,0);assert.equal(f.copilot.length,0);
  const background=await invoke(f.handler,body("gemini-3.8-flash","checkpoint")).done;
  assert.equal(background.status,200);assert.equal(f.copilot.length,1);
});

test("successful native model discovery acknowledges the latest configuration",async()=>{
  const f=fixture({fetchGoogle:async()=>Response.json({models:{native:{model:"NATIVE"}}})});
  const result=await invoke(f.handler,{}, {url:"/antigravity/v1internal:fetchAvailableModels"}).done;
  assert.equal(result.status,200);assert.ok(f.handler.snapshot().catalog_models.includes(alias));assert.ok(JSON.parse(result.text).models[alias]);
});

test("model placeholders from an old client never enter Google or Copilot generation", async () => {
  const f=fixture();
  for(const path of [":generateContent","/generateContent",":streamGenerateContent","/streamGenerateContent"]){
    const reply=await invoke(f.handler,body("MODEL_PLACEHOLDER_M501"),{url:"/antigravity/v1internal"+path}).done;
    assert.equal(reply.status,409);
    assert.match(reply.text,/internal model identifier/);
  }
  assert.equal(f.handler.snapshot().generation,4);
  assert.equal(f.handler.snapshot().google_generation,0);
  assert.equal(f.google.length,0);
  assert.equal(f.copilot.length,0);
});

test("late discovery replies respect the latest local authorization and cannot replace a newer snapshot", async () => {
  const oldStarted=Promise.withResolvers(),oldFinished=Promise.withResolvers();
  let calls=0,allowed=true;
  const f=fixture({models:()=>allowed?catalog:[],fetchGoogle:async()=>{
    if(++calls===1){oldStarted.resolve();await oldFinished.promise;return Response.json({models:{old:{}},defaultAgentModelId:"old"});}
    return Response.json({models:{new:{}}});
  }});
  const url="/antigravity/v1internal:fetchAvailableModels";
  const older=invoke(f.handler,{},{url}).done;
  await oldStarted.promise;
  allowed=false;
  const newer=await invoke(f.handler,{},{url}).done;
  assert.deepEqual(Object.keys(JSON.parse(newer.text).models),["new"]);
  oldFinished.resolve();
  assert.deepEqual(Object.keys(JSON.parse((await older).text).models),["old"]);
  assert.deepEqual(f.handler.snapshot().catalog_models,[]);
  assert.equal(f.handler.snapshot().catalog_default_supported,false);
  assert.equal(f.handler.snapshot().catalog,2);
  assert.equal((await invoke(f.handler,body()).done).status,503);
  assert.equal(f.copilot.length,0);
});

test("Copilot JSON usage reaches the Gemini ledger without dropping zero cache or reasoning counts",async()=>{
  const usage={prompt_tokens:100,completion_tokens:25,total_tokens:125,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:10}};
  const copilot_usage={token_details:[{token_type:"input",token_count:100},{token_type:"output",token_count:25}],total_nano_aiu:123};
  const f=fixture({client:{chatCompletions:async()=>Response.json({id:"usage-json",model:"gemini-4-carbon",usage,copilot_usage,choices:[{finish_reason:"stop",message:{content:"ok"}}]})}});
  const result=await invoke(f.handler,body(),{url:"/antigravity/v1internal:generateContent"}).done;assert.equal(result.status,200);
  assert.equal(f.records.length,1);assert.equal(f.records[0].model,"gemini-4-carbon");assert.equal(f.records[0].provider,"github");assert.equal(f.records[0].surface,"antigravity");
  assert.deepEqual(f.records[0].usage,{input_tokens:100,cached_input_tokens:0,output_tokens:25,reasoning_output_tokens:10,total_tokens:125});
  assert.equal(f.records[0].copilot_usage.total_nano_aiu,123);
  assert.equal(f.records[0].outcome,"completed");assert.equal(f.records[0].partial,undefined);
  assert.equal(summarizeUsage(f.records).byModel["gemini-4-carbon"].input_tokens,100);
});
test("streamed Gemini usage records once and keeps billed partial usage on truncated streams",async()=>{
  const event={id:"usage-sse",usage:{prompt_tokens:40,completion_tokens:5,total_tokens:45,prompt_tokens_details:{cached_tokens:12}},choices:[]};
  for(const truncated of [false,true]){
    const data='data: '+JSON.stringify(event)+'\n\ndata: '+JSON.stringify(event)+'\n\n'+(truncated?'':'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    const model=truncated?"gemini-4-argon":"gemini-4-carbon",id=antigravityCopilotModels(catalog).find(entry=>entry.model===model).id;
    const f=fixture({client:{chatCompletions:async()=>new Response(data)}});await invoke(f.handler,body(id)).done;
    assert.equal(f.records.length,1);assert.equal(f.records[0].usage.cached_input_tokens,12);assert.equal(f.records[0].usage.output_tokens,5);
    assert.equal(f.records[0].outcome,truncated?"failed":"completed");assert.equal(f.records[0].partial,truncated?true:undefined);
    assert.equal(summarizeUsage(f.records).bySourceModel["github / "+model].output_tokens,5);
  }
  const absent=fixture();await invoke(absent.handler,body()).done;assert.equal(absent.records.length,0,"Missing upstream usage cannot be invented");
});

test("Gemini usage without cache metadata keeps cache unknown and attributes background tasks to the actual Copilot model",async()=>{
  const f=fixture({client:{chatCompletions:async()=>Response.json({usage:{prompt_tokens:10,completion_tokens:2},choices:[{finish_reason:"stop",message:{content:"ok"}}]})}});
  await invoke(f.handler,body("gemini-3.8-flash","checkpoint"),{url:"/antigravity/v1internal:generateContent"}).done;
  assert.equal(f.records.length,1);assert.equal(f.records[0].model,"gemini-4-carbon");assert.equal(f.records[0].usage.cached_input_tokens,undefined);
  assert.equal(f.records[0].usage.total_tokens,12);
});

test("client cancellation retains returned Gemini usage once and releases admission",async()=>{
  let released=0,call;
  const f=fixture({acquireRequest:async()=>()=>{released++},client:{chatCompletions:async(_,{signal})=>new Response(new ReadableStream({start(controller){
    signal.addEventListener("abort",()=>controller.error(new Error("cancelled")),{once:true});
    controller.enqueue(new TextEncoder().encode('data: {"usage":{"prompt_tokens":10,"completion_tokens":1},"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  }}))}});
  call=invoke(f.handler,body(),{onWrite:()=>{call.res.destroyed=true;call.res.emit("close")}});await call.done;
  assert.equal(f.records.length,1);assert.equal(f.records[0].outcome,"cancelled");assert.equal(f.records[0].partial,true);
  assert.equal(f.records[0].usage.output_tokens,1);assert.equal(released,1);assert.equal(f.handler.snapshot().active,0);
});

test("request identity survives Copilot alias resolution and remains attached to usage",async()=>{
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity",{requestId:"identity",application:"gemini_app"});
  const context={requestId:"identity",streamPerformance:tracker};
  const f=fixture({client:{chatCompletions:async()=>Response.json({usage:{prompt_tokens:2,completion_tokens:1,prompt_tokens_details:{cached_tokens:0}},choices:[{finish_reason:"stop",message:{content:"ok"}}]})}});
  await runWithRequestContext(context,()=>invoke(f.handler,body(),{url:"/antigravity/v1internal:generateContent"}).done);tracker.finish({statusCode:200});
  assert.equal(context.requestedModel,alias);assert.equal(context.model,"gemini-4-carbon");
  assert.equal(f.records[0].request_id,"identity");assert.equal(f.records[0].requested_model,alias);
  const recent=metrics.snapshot().recent_requests[0];assert.equal(recent.context.requested_model,alias);assert.equal(recent.context.usage_state,"reported");
});

test("native Google JSON preserves response bytes and separates cached input and thought tokens",async()=>{
  const wire=JSON.stringify({response:{responseId:"google-json",modelVersion:"gemini-native-version",usageMetadata:{promptTokenCount:100,toolUsePromptTokenCount:5,candidatesTokenCount:20,thoughtsTokenCount:10,cachedContentTokenCount:0,totalTokenCount:135},candidates:[{finishReason:"STOP",content:{parts:[{text:"原样返回"}]}}]}});
  const f=fixture({fetchGoogle:async()=>new Response(wire,{headers:{"content-type":"application/json"}})});
  const result=await invoke(f.handler,body("gemini-native"),{url:"/antigravity/v1internal:generateContent"}).done;
  assert.equal(result.text,wire);assert.equal(f.records.length,1);assert.equal(f.records[0].provider,"google");assert.equal(f.records[0].model,"gemini-native-version");
  assert.deepEqual(f.records[0].usage,{input_tokens:105,cached_input_tokens:0,output_tokens:30,reasoning_output_tokens:10,total_tokens:135});
  assert.equal(summarizeUsage(f.records).providers.google,1);
});

test("fragmented native Google SSE remains byte-exact and records cumulative usage once",async()=>{
  const final={response:{usageMetadata:{promptTokenCount:12,candidatesTokenCount:3,cachedContentTokenCount:4},candidates:[{finishReason:"STOP"}]}};
  const wire=': heartbeat\r\ndata: {"response":{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}}\r\n\r\ndata: '+JSON.stringify(final)+'\r\n\r\ndata: '+JSON.stringify(final)+'\r\n\r\n';
  const bytes=Buffer.from(wire);let offset=0;
  const f=fixture({fetchGoogle:async()=>new Response(new ReadableStream({pull(controller){if(offset===bytes.length)controller.close();else controller.enqueue(bytes.subarray(offset,++offset));}}),{headers:{"content-type":"text/event-stream"}})});
  const result=await invoke(f.handler,body("gemini-native")).done;
  assert.equal(result.text,wire);assert.equal(f.records.length,1);assert.equal(f.records[0].usage.input_tokens,12);assert.equal(f.records[0].usage.cached_input_tokens,4);assert.equal(f.records[0].outcome,"completed");
});

test("Google metadata observation stays bounded and cannot fabricate usage from text",()=>{
  const seen=[],observer=createGoogleResponseObserver({streaming:true,maxBytes:150,onEvent:event=>seen.push(event)});
  observer.push(Buffer.from('data: '+JSON.stringify({text:'"usageMetadata": {"promptTokenCount":999}',padding:"x".repeat(200)})+'\r\n\r\n'));
  observer.push(Buffer.from('data: {"response":{\r\ndata: "usageMetadata":{"promptTokenCount":0}}}\r\n\r\n'));
  assert.equal(observer.finish().unavailable,true);assert.equal(seen.length,1);assert.equal(seen[0].response.usageMetadata.promptTokenCount,0);
  const trailing=[],raw=createGoogleResponseObserver({streaming:true,maxBytes:70,onEvent:event=>trailing.push(event)});
  raw.push(Buffer.from('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'));
  for(const line of ['{\n','"error":{\n','"message":"'+'a'.repeat(50)+'",\n','"code":503\n','}\n','}\n'])raw.push(Buffer.from(line));
  assert.equal(raw.finish().unavailable,true);assert.equal(trailing.length,1);
  const json=createGoogleResponseObserver({streaming:false,maxBytes:10,onEvent:()=>assert.fail("oversized metadata must be skipped")});json.push(Buffer.from('{"text":"a very large response"}'));assert.equal(json.finish().unavailable,true);
});

test("native forwarding stops at downstream backpressure and cancellation keeps already returned usage",async()=>{
  let pulls=0,cancelled=false,call,signalWritten;const written=new Promise(resolve=>{signalWritten=resolve});
  const first='data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\n';
  const f=fixture({fetchGoogle:async()=>new Response(new ReadableStream({pull(controller){pulls++;controller.enqueue(Buffer.from(first));},cancel(){cancelled=true}},{highWaterMark:0}),{headers:{"content-type":"text/event-stream"}})});
  call=invoke(f.handler,body("gemini-native"),{onWrite:()=>signalWritten()});const write=call.res.write;call.res.write=function(value){write.call(this,value);return false};
  await written;assert.equal(pulls,1);call.res.destroyed=true;call.res.emit("close");await call.done;
  assert.equal(cancelled,true);assert.equal(pulls,1);assert.equal(f.records.length,1);assert.equal(f.records[0].outcome,"cancelled");assert.equal(f.records[0].usage.output_tokens,1);
});

test("sparse usage frames retain the last reported fields and invalid usage stays missing",async()=>{
  const data='data: {"usage":{"prompt_tokens":9,"prompt_tokens_details":{"cached_tokens":0}},"choices":[]}\n\ndata: {"usage":{"completion_tokens":2},"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: {"usage":{},"copilot_usage":{"token_details":{}},"choices":[]}\n\ndata: [DONE]\n\n';
  const f=fixture({client:{chatCompletions:async()=>new Response(data)}});
  const reply=await invoke(f.handler,body()).done;
  assert.match(reply.text,/"usageMetadata":\{"promptTokenCount":9,"candidatesTokenCount":2,"cachedContentTokenCount":0\}/);
  assert.doesNotMatch(reply.text,/"totalTokenCount":0/);
  assert.equal(f.records.length,1);assert.equal(f.records[0].usage.input_tokens,9);assert.equal(f.records[0].usage.output_tokens,2);assert.equal(f.records[0].usage.cached_input_tokens,0);
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity",{requestId:"invalid-usage",application:"gemini_app"});
  const bad=fixture({client:{chatCompletions:async()=>Response.json({usage:{prompt_tokens:-1,completion_tokens:"3"},choices:[{finish_reason:"stop",message:{content:"ok"}}]})}});
  const result=await runWithRequestContext({streamPerformance:tracker},()=>invoke(bad.handler,body(),{url:"/antigravity/v1internal:generateContent"}).done);tracker.finish({statusCode:result.status});
  assert.equal(result.status,200);assert.equal(bad.records.length,0);assert.equal(metrics.snapshot().recent_requests[0].context.usage_state,"missing");
});

test("a native Google stream failure after a finish frame remains failed with returned usage",async()=>{
  let step=0;const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity",{requestId:"cut",application:"gemini_app"});
  const f=fixture({fetchGoogle:async()=>new Response(new ReadableStream({pull(controller){
    if(step++===0)controller.enqueue(Buffer.from('data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"finishReason":"STOP"}]}}\n\n'));
    else controller.error(new Error("stream cut"));
  }}),{headers:{"content-type":"text/event-stream"}})});
  await runWithRequestContext({requestId:"cut",streamPerformance:tracker},()=>invoke(f.handler,body("gemini-native")).done);tracker.finish({statusCode:200});
  assert.equal(f.records.length,1);assert.equal(f.records[0].outcome,"failed");assert.equal(f.records[0].partial,true);
  assert.equal(metrics.snapshot().recent_requests[0].outcome,"failed");
});


test("a bare Google JSON error after a finish frame preserves bytes but fails the request", async () => {
  const metrics=createStreamPerformanceMetrics({routeNames:["antigravity"]}),tracker=metrics.begin("antigravity",{requestId:"bare-tail",application:"gemini_app"});
  const frames=['data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"finishReason":"STOP"}]}}\n\n',
    '{\r\n  "er', 'ror": {"code": 503, "message": "fixture refusal"}\r\n}'];
  const f=fixture({fetchGoogle:async()=>new Response(new ReadableStream({start(controller){for(const chunk of frames)controller.enqueue(Buffer.from(chunk));controller.close()}}),{headers:{"content-type":"text/event-stream"}})});
  const result=await runWithRequestContext({requestId:"bare-tail",streamPerformance:tracker},()=>invoke(f.handler,body("gemini-native")).done);tracker.finish({statusCode:result.status});
  assert.equal(result.status,200);assert.equal(result.text,frames.join(""));assert.equal(f.records.length,1);
  assert.equal(f.records[0].outcome,"failed");assert.equal(f.records[0].partial,true);
  const row=metrics.snapshot().recent_requests[0];assert.equal(row.outcome,"failed");assert.equal(row.origin,"upstream_event");
});

test("equal saved and default response-header budgets both switch to stream idle on headers",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for(const copilotTimeoutMs of [undefined,30]){
    let controller, signal;
    const f=fixture({upstreamTimeoutMs:30,copilotTimeoutMs,streamIdleTimeoutMs:120,client:{async chatCompletions(_,{signal:requestSignal,onUpstreamStart}){
      signal=requestSignal;onUpstreamStart();
      return new Response(new ReadableStream({start(value){
        controller=value;signal.addEventListener("abort",()=>controller.error(signal.reason),{once:true});
      }}),{headers:{"Content-Type":"text/event-stream"}});
    }}});
    const call=invoke(f.handler,body());
    for(let i=0;i<8&&!call.res.headersSent;i++)await new Promise(setImmediate);
    assert.equal(call.res.headersSent,true);
    t.mock.timers.tick(60);
    assert.equal(signal.aborted,false);
    controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    controller.close();
    assert.match((await call.done).text,/"finishReason":"STOP"/);
  }
});

test("Copilot sends downstream SSE headers before waiting over a minute for the first data event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let upstream, released = false;
  const f = fixture({ streamIdleTimeoutMs: 120_000, client: { async chatCompletions(_body, options) {
    options.onUpstreamStart();
    return new Response(new ReadableStream({ start(controller) { upstream = controller; } }), {
      headers: { "content-type": "text/event-stream" },
    });
  } } });
  const call = invoke(f.handler, body(), { onWrite: () => { released = true; } });
  await bounded(new Promise(resolve => call.res.once("headers-flushed", resolve)));
  assert.equal(call.res.headers["Content-Type"], "text/event-stream");
  t.mock.timers.tick(61_000);
  assert.equal(released, false);
  upstream.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  upstream.close();
  assert.match((await call.done).text, /"finishReason":"STOP"/);
});

test("Neon xhigh resets the stream idle timer for reasoning progress and expires on empty frames", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const neon = { ...catalog.data[0], id: "gemini-4-neon", capabilities: { ...catalog.data[0].capabilities,
    supports: { reasoning_effort: ["high", "xhigh"] } } };
  for (const field of ["reasoning_content", "reasoning_text", "reasoning", null]) {
    let stream, signal;
    const f = fixture({ models: () => ({ data: [neon] }), streamIdleTimeoutMs: 120_000,
      client: { async chatCompletions(body, options) {
        assert.equal(body.model, "gemini-4-neon");
        assert.equal(body.reasoning_effort, "xhigh");
        signal = options.signal;
        options.onUpstreamStart();
        return new Response(new ReadableStream({ start(controller) {
          stream = controller;
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      } } });
    const call = invoke(f.handler, body("ccdx-copilot-gemini-4-neon-xhigh"));
    await bounded(new Promise(resolve => call.res.once("headers-flushed", resolve)));
    t.mock.timers.tick(30_500);
    const delta = field ? { [field]: "working" } : {};
    stream.enqueue(Buffer.from("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"));
    await new Promise(setImmediate);
    t.mock.timers.tick(89_500);
    assert.equal(signal.aborted, !field);
    if (field) {
      stream.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      stream.close();
      assert.match((await call.done).text, /"finishReason":"STOP"/);
    } else {
      const result = await call.done;
      assert.equal(result.status, 200);
      assert.match(result.text, /"code":504/);
      assert.doesNotMatch(result.text, /"finishReason":"STOP"/);
    }
  }
});

test("only the default Neon gateway stream with enabled tools gets extra idle headroom", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const neon = { ...catalog.data[0], id: "gemini-4-neon" };
  for (const [id, tools, streamIdleTimeoutConfigured, survives] of [
    ["gemini-4-neon", true, false, true],
    ["gemini-4-neon", true, true, false],
    ["gemini-4-neon", false, false, false],
    ["gemini-4-carbon", true, false, false],
  ]) {
    let source, signal;
    const { handler } = fixture({ models: () => ({ data: [neon, catalog.data[0]] }), streamIdleTimeoutMs: 120_000,
      streamIdleTimeoutConfigured, client: { async chatCompletions(_body, options) {
        await options.onUpstreamStart();
        assert.equal(options.retryOptions.windowsRequestTimeoutMs, survives ? 300_000 : undefined);
        signal = options.signal;
        return new Response(new ReadableStream({ start(controller) {
          source = controller;
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      } } });
    const request = { contents: [{ role: "user", parts: [{ text: "fixture" }] }],
      ...(tools ? { tools: [{ functionDeclarations: [{ name: "lookup" }] }] } : {}) };
    const gateway = { model: "ccdx-copilot-" + id + "-high", launch: {}, method: "streamGenerateContent" };
    const call = invoke(handler, request, { gateway });
    await bounded(new Promise(resolve => call.res.once("headers-flushed", resolve)));
    t.mock.timers.tick(120_001);
    assert.equal(signal.aborted, !survives);
    if (survives) {
      source.enqueue(Buffer.from('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"fixture-call","type":"function","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'));
      source.close();
      assert.match((await call.done).text, /"functionCall":/);
    } else assert.doesNotMatch((await call.done).text, /"finishReason":"STOP"/);
  }
});

test("Antigravity Copilot stream idle override honors explicit budgets and preserves Neon tool floor only on defaults", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const neon = { ...catalog.data[0], id: "gemini-4-neon" };
  for (const { id, streamIdleTimeoutMs = 120_000, streamIdleTimeoutConfigured = false, copilotStreamIdleTimeoutMs, explicit = false, expectedMs, expectedWindowsMs } of [
    { id: "gemini-4-carbon", copilotStreamIdleTimeoutMs: 300_000, explicit: false, expectedMs: 300_000, expectedWindowsMs: 300_000 },
    { id: "gemini-4-neon", copilotStreamIdleTimeoutMs: 300_000, explicit: false, expectedMs: 300_000, expectedWindowsMs: 300_000 },
    { id: "gemini-4-neon", copilotStreamIdleTimeoutMs: 180_000, explicit: true, expectedMs: 180_000, expectedWindowsMs: 180_000 },
    { id: "gemini-4-carbon", copilotStreamIdleTimeoutMs: 360_000, explicit: true, expectedMs: 360_000, expectedWindowsMs: 360_000 },
    { id: "gemini-4-neon", streamIdleTimeoutMs: 180_000, streamIdleTimeoutConfigured: true, copilotStreamIdleTimeoutMs: 180_000, explicit: false, expectedMs: 180_000, expectedWindowsMs: 180_000 },
  ]) {
    let signal;
    const { handler } = fixture({
      models: () => ({ data: [neon, catalog.data[0]] }),
      streamIdleTimeoutMs,
      streamIdleTimeoutConfigured,
      generationSettings: () => ({
        selection: null,
        copilotTimeoutMs: 180_000,
        copilotStreamIdleTimeoutMs,
        copilotStreamIdleTimeoutExplicit: explicit,
        preferred: null,
      }),
      client: {
        async chatCompletions(_body, options) {
          await options.onUpstreamStart();
          assert.equal(options.retryOptions.windowsRequestTimeoutMs, expectedWindowsMs);
          signal = options.signal;
          return new Response(new ReadableStream({ start(controller) {
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          } }), { headers: { "content-type": "text/event-stream" } });
        },
      },
    });
    const request = { contents: [{ role: "user", parts: [{ text: "fixture" }] }],
      tools: [{ functionDeclarations: [{ name: "lookup" }] }] };
    const gateway = { model: "ccdx-copilot-" + id + "-high", launch: {}, method: "streamGenerateContent" };
    const call = invoke(handler, request, { gateway });
    await bounded(new Promise(resolve => call.res.once("headers-flushed", resolve)));
    t.mock.timers.tick(expectedMs - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    const result = await call.done;
    assert.equal(result.status, 200);
    assert.doesNotMatch(result.text, /"finishReason":"STOP"/);
  }
});

test("Copilot summarization retains the shared stream deadline after upstream headers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const { handler } = fixture({
    streamIdleTimeoutMs: 120_000,
    streamIdleTimeoutConfigured: true,
    copilotStreamIdleTimeoutMs: 300_000,
    resolveCompactionSource: () => ({ source: "github", model: alias }),
    client: {
      async chatCompletions(_body, options) {
        await options.onUpstreamStart();
        assert.equal(options.retryOptions.windowsRequestTimeoutMs, undefined);
        signal = options.signal;
        return new Response(new ReadableStream({ start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  const call = invoke(handler, body(alias, "summarization"));
  await bounded(new Promise(resolve => call.res.once("headers-flushed", resolve)));
  t.mock.timers.tick(119_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await call.done;
});

test("upstream rate rejection stays an HTTP 429 even after a long wait for headers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dispatched=Promise.withResolvers(), source=Promise.withResolvers();
  const f = fixture({ client: { async chatCompletions() {
    dispatched.resolve();
    return source.promise;
  } } });
  const call = invoke(f.handler, body());
  let flushed = false;
  call.res.once("headers-flushed", () => { flushed = true; });
  await bounded(dispatched.promise);
  t.mock.timers.tick(61_000);
  assert.equal(call.res.headersSent,false);
  source.resolve(new Response(null, { status: 429, headers: { "Retry-After": "198" } }));
  const result = await call.done;
  assert.equal(flushed, false);
  assert.equal(result.status, 429);
  assert.equal(Object.entries(result.res.headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1], "198");
});

test("an unbound background task can use an eligible model when Carbon is absent",async()=>{
  const models=()=>({data:catalog.data.filter(model=>model.id==="gemini-4-argon")});
  const f=fixture({models});
  for(const type of ["title","summarization"]){
    const reply=await invoke(f.handler,body("ccdx-copilot-gemini-4-argon-high",type)).done;
    assert.equal(reply.status,200);
  }
  assert.deepEqual(f.copilot.map(call=>[call.value.model,call.value.reasoning_effort]),[["gemini-4-argon","low"],["gemini-4-argon","low"]]);
});

test("unbound background tasks prefer a low variant over a high default and step down small Gemini 4 output budgets",async()=>{
  const models=()=>({data:catalog.data.filter(model=>model.id==="gemini-4-argon")});
  const withHighDefault=fixture({models,defaultModel:()=>"ccdx-copilot-gemini-4-argon-high"});
  assert.equal((await invoke(withHighDefault.handler,body("ccdx-copilot-gemini-4-argon-high","title")).done).status,200);
  assert.deepEqual([withHighDefault.copilot[0].value.model,withHighDefault.copilot[0].value.reasoning_effort],["gemini-4-argon","low"]);

  const highOnlySelection=fixture({models,selection:()=>["ccdx-copilot-gemini-4-argon-high"],defaultModel:()=>"ccdx-copilot-gemini-4-argon-high"});
  const smallTitle=body("ccdx-copilot-gemini-4-argon-high","title");
  smallTitle.request.generationConfig={maxOutputTokens:512};
  assert.equal((await invoke(highOnlySelection.handler,smallTitle).done).status,200);
  assert.equal(highOnlySelection.copilot[0].value.reasoning_effort,"low");

  const smallAgent=body("ccdx-copilot-gemini-4-argon-high","agent");
  smallAgent.request.generationConfig={maxOutputTokens:512};
  assert.equal((await invoke(highOnlySelection.handler,smallAgent).done).status,200);
  assert.equal(highOnlySelection.copilot[1].value.reasoning_effort,"high");
});

test("a structured SSE rate rejection records safe upstream evidence without replay",async()=>{
  let calls=0;const observed=[];
  const f=fixture({client:{chatCompletions:async()=>{
    calls++;
    return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"code":"rate_limit_exceeded","message":"private fixture text"}}\n\n',{headers:{"Retry-After":"5","X-Request-Id":"fixture-id"}});
  }}});
  const result=await runWithRequestContext({onHttpError:value=>observed.push(value)},()=>invoke(f.handler,body()).done);
  assert.equal(result.status,200);assert.equal(calls,1);assert.match(result.text,/partial/);assert.doesNotMatch(result.text,/private fixture text|finishReason/);
  assert.equal(observed[0].origin,"upstream_event");assert.equal(observed[0].upstream_code,"rate_limit_exceeded");assert.equal(observed[0].headers.get("retry-after"),"5");
});

test("detaching between writeHead and flushHeaders does not crash a streaming gateway flight", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-flush-detach-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close();fs.rmSync(home, { recursive: true, force: true }); });
  const started = Promise.withResolvers(), source = Promise.withResolvers();
  let calls = 0;
  const f = fixture({ continuationStore: store, continuationOwner: () => "owner", sourceProfile: () => "profile",
    client: { async chatCompletions(_body, options) {
      options.onUpstreamStart();calls++;started.resolve();return source.promise;
    } } });
  const gateway = { model: alias, launch: {}, method: "streamGenerateContent" };
  const request = { sessionId: "flush-detach", contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
  const original = invoke(f.handler, request, { gateway });
  const writeHead = original.res.writeHead.bind(original.res);
  original.res.writeHead = (...args) => {
    writeHead(...args);
    original.res.destroyed = true;
    original.res.emit("close");
  };
  await started.promise;
  source.resolve(sse("survived flushHeaders detach"));
  await new Promise(setImmediate);
  const retry = await invoke(f.handler, request, { gateway }).done;
  assert.equal(retry.status, 200, retry.text);
  assert.match(retry.text, /survived flushHeaders detach/);
  assert.equal(calls, 1);
  await original.done;
});

test("Chat gateway streaming with privacy placeholders restores split text once and keeps OpenAI SSE framing", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-chat-privacy-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close();fs.rmSync(home, { recursive: true, force: true }); });
  const placeholder = "{{CCDX_0123456789abcdef01234567}}";
  const secret = "restored-secret";
  const restore = value => typeof value === "string" ? value.replaceAll(placeholder, secret) : value;
  const restoreDeep = value => Array.isArray(value) ? value.map(restoreDeep)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreDeep(v)]))
    : restore(value);
  const f = fixture({ continuationStore: store, continuationOwner: () => "owner", sourceProfile: () => "profile",
    privacy: { async prepareSession(input) {
      return { body: input, count: 1, restoreText: restore, restoreValue: restoreDeep, restoreToolValue: restoreDeep, release() {} };
    } },
    client: { async chatCompletions(_body, options) {
      options.onUpstreamStart();
      const frames = [
        { id: "chatcmpl-privacy", choices: [{ delta: { content: "Hi " + placeholder.slice(0, 12) } }] },
        { id: "chatcmpl-privacy", choices: [{ delta: { content: placeholder.slice(12) + "!" } }] },
        { id: "chatcmpl-privacy", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function",
          function: { name: "lookup", arguments: JSON.stringify({ token: placeholder }) } }] }, finish_reason: "tool_calls" }] },
      ];
      return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } } });
  const gateway = { launch: {}, method: "chat-completions" };
  const request = { model: alias, stream: true,
    messages: [{ role: "system", content: "fixture" }, { role: "user", content: "<USER_REQUEST>hello</USER_REQUEST>" }],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { token: { type: "string" } } } } }] };
  const result = await invoke(f.handler, request, { gateway }).done;
  assert.equal(result.status, 200, result.text);
  const payloads = result.text.split("\n\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(line => JSON.parse(line.slice(6)));
  assert.ok(payloads.every(frame => !Object.hasOwn(frame, "candidates")), "no Gemini frames leak into OpenAI SSE");
  const text = payloads.map(frame => frame.choices?.[0]?.delta?.content || "").join("");
  assert.equal(text, "Hi restored-secret!");
  const toolCall = payloads.flatMap(frame => frame.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.equal(toolCall?.function?.name, "lookup");
  assert.deepEqual(JSON.parse(toolCall.function.arguments), { token: secret });
});

test("detached Chat tool-only and GenAI thought-only terminals require a recipient before committing continuation", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-terminal-detach-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close();fs.rmSync(home, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });

  for (const mode of ["chat-tools", "genai-thought-only"]) {
    const started = Promise.withResolvers();
    let calls = 0, controller;
    const f = fixture({ continuationStore: store, continuationOwner: () => "owner", sourceProfile: () => "profile",
      client: { async chatCompletions(_body, options) {
        options.onUpstreamStart();calls++;started.resolve();
        return new Response(new ReadableStream({ start(c) { controller = c; } }),
          { headers: { "content-type": "text/event-stream" } });
      } } });
    const gateway = mode === "chat-tools"
      ? { launch: {}, method: "chat-completions" }
      : { model: alias, launch: {}, method: "streamGenerateContent" };
    const request = mode === "chat-tools"
      ? { model: alias, stream: true,
        messages: [{ role: "system", content: "fixture" }, { role: "user", content: "<USER_REQUEST>detached tool</USER_REQUEST>" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] }
      : { sessionId: "detached-thought-only", contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
    const original = invoke(f.handler, request, { gateway });
    const headersFlushed = new Promise(resolve => original.res.once("headers-flushed", resolve));
    await started.promise;
    await headersFlushed;
    original.res.destroyed = true;original.res.emit("close");
    const payload = mode === "chat-tools"
      ? 'data: {"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
      : 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    controller.enqueue(Buffer.from(payload));
    controller.close();
    await new Promise(setImmediate);
    t.mock.timers.tick(61_000);
    await original.done;
    const retry = await invoke(f.handler, request, { gateway }).done;
    assert.equal(retry.status, 409, `${mode}: ${retry.text}`);
    assert.equal(retry.res.headers["x-should-retry"], "false", mode);
    assert.match(retry.text, /could not confirm delivery/, mode);
    assert.equal(calls, 1, mode);
  }
});

for (const model of ["gemini-4-carbon", "gemini-4-neon"])
test(`standalone GenAI gateway resumes a new authored turn on ${model} without WebUI confirmation`, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-genai-legacy-resume-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", sessionId = "legacy-genai-session";
  const alias = "ccdx-copilot-" + model + "-high";
  store.conversation(owner, alias, ["session:" + sessionId]);
  const sent = [];
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: model }] }),
    continuationStore: store, continuationOwner: () => owner, sourceProfile: () => "profile",
    guardSource: () => "profile", resolveCopilotConversationModel: () => alias,
    client: { async chatCompletions(value, options) {
      await options.onUpstreamStart();
      sent.push(value);
      if (sent.length === 1) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
            controller.error(new Error("upstream stream reset"));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      return sse("recovered cleanly");
    } },
  });
  const gateway = { launch: {}, method: "streamGenerateContent", model: alias };
  const user = text => ({ role: "user", parts: [{ text }] });
  const reply = text => ({ role: "model", parts: [{ text }] });
  const framed = (text, time, context = "") => user(
    "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nThe current local time is: " + time
    + "\n</ADDITIONAL_METADATA>" + context);
  const call = contents => invoke(handler, {
    sessionId, contents, tools: [{ functionDeclarations: [{ name: "lookup" }] }],
  }, { gateway }).done;

  const history = [user("initial request"),
    { role: "model", parts: [{ functionCall: { id: "predates-ledger", name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "predates-ledger", name: "lookup", response: { data: "old" } } }] },
    reply("confirmed reply")];
  const settings = "\n\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>";
  const first = [...history, framed("continue in gateway", "14:40", settings)];
  await call(first);
  assert.equal(sent.length, 1);

  // Automatic App retry after stream interruption tells the user to send a new message instead of opening WebUI.
  const autoRetry = await call([...first, user("The generation failed. Try again.")]);
  assert.equal(autoRetry.status, 409);
  assert.equal(autoRetry.res.headers["x-should-retry"], "false");
  assert.match(autoRetry.text, /CCDX already received this request\. Send a new message/);
  assert.doesNotMatch(autoRetry.text, /CCDX WebUI/);
  assert.equal(sent.length, 1);

  // Even without a replay index (matching pre-fix 1.6.2 records), an automatic retry still asks for a new message instead of WebUI.
  const { scope } = store.conversation(owner, alias, ["session:" + sessionId]);
  store.change(scope, owner, db => {
    for (const { id } of db.list("attempt-index")) db.remove("attempt-index", id);
  });
  const preFixAutoRetry = await call([...first, user("The generation failed. Try again.")]);
  assert.equal(preFixAutoRetry.status, 409);
  assert.match(preFixAutoRetry.text, /The previous reply was interrupted\. Send a new message/);
  assert.doesNotMatch(preFixAutoRetry.text, /CCDX WebUI/);
  assert.equal(sent.length, 1);

  // Even if Antigravity drops the settings-change notice on the prior turn and the new message carries an image attachment,
  // sending a distinct framed user turn resumes automatically with zero WebUI click.
  const repackaged = [...history, framed("continue in gateway", "14:40")];
  const multimodalNewTurn = {
    role: "user",
    parts: [
      { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
      { text: "<USER_REQUEST>\nplease continue\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nThe current local time is: 14:45\n</ADDITIONAL_METADATA>" },
    ],
  };
  const resumed = await call([...repackaged, user("The generation failed. Try again."), multimodalNewTurn]);
  assert.equal(resumed.status, 200, resumed.text);
  assert.match(resumed.text, /recovered cleanly/);
  assert.equal(sent.length, 2);
  if (model === "gemini-4-neon") {
    assert.equal(sent[1].tools?.[0].function.name, "lookup");
    assert.equal(sent[1].tool_choice, "none");
    assert.match(sent[1].messages.findLast(message => message.role === "system").content, /no tools are available/);
  } else assert.equal(sent[1].tools, undefined);

  // Subsequent turn restores normal tools.
  const next = await call([...repackaged, user("The generation failed. Try again."), multimodalNewTurn, reply("recovered cleanly"), framed("run tools now", "14:46")]);
  assert.equal(next.status, 200, next.text);
  assert.equal(sent.length, 3);
  assert.ok(sent[2].tools?.length);

  // Unframed legacy interruption fallback still sets x-should-retry: false when WebUI confirmation is genuinely needed.
  const unframedSession = "legacy-genai-unframed";
  store.conversation(owner, alias, ["session:" + unframedSession]);
  const unframedFirst = [...history, user("unframed legacy prompt")];
  sent.length = 0;
  await invoke(handler, { sessionId: unframedSession, contents: unframedFirst }, { gateway }).done;
  assert.equal(sent.length, 1);
  const blocked = await invoke(handler, { sessionId: unframedSession, contents: [...unframedFirst, user("App retry")] }, { gateway }).done;
  assert.equal(blocked.status, 409);
  assert.equal(blocked.res.headers["x-should-retry"], "false");
  assert.match(blocked.text, /old conversation recovery was interrupted/);
  assert.equal(sent.length, 1);
});

test("gemini-4-carbon normalizes union tool schemas on both GenAI and Chat gateways without altering non-Carbon models", async () => {
  const unionSchema = {
    type: "OBJECT",
    required: ["id"],
    anyOf: [
      { properties: { id: { type: "STRING" } }, additionalProperties: false },
      { properties: { id: { type: "INTEGER", nullable: true } }, additionalProperties: false },
    ],
  };
  const chatUnionSchema = {
    type: "object",
    required: ["id"],
    anyOf: [
      { properties: { id: { type: "string" } }, additionalProperties: false },
      { properties: { id: { type: ["integer", "null"] } }, additionalProperties: false },
    ],
  };
  const sent = [];
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }, { ...catalog.data[0], id: "gemini-4-argon" }] }),
    client: { async chatCompletions(value, options) { await options.onUpstreamStart(); sent.push(value); return sse("ok"); } },
  });

  // GenAI gateway + Carbon
  const genaiRes = await invoke(handler, {
    contents: [{ role: "user", parts: [{ text: "run tool" }] }],
    tools: [{ functionDeclarations: [{ name: "write_report", parameters: unionSchema }] }],
  }, { gateway: { launch: {}, method: "streamGenerateContent", model: "ccdx-copilot-gemini-4-carbon-high" } }).done;
  assert.equal(genaiRes.status, 200, genaiRes.text);
  const genaiParams = sent.at(-1).tools[0].function.parameters;
  assert.equal(genaiParams.type, undefined);
  assert.equal(genaiParams.required, undefined);
  assert.equal(genaiParams.properties, undefined);
  assert.deepEqual(genaiParams.anyOf, [
    { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties: false },
    { type: "object", required: ["id"], properties: { id: { type: ["integer", "null"] } }, additionalProperties: false },
  ]);

  // Chat gateway + Carbon
  const chatRes = await invoke(handler, {
    model: "ccdx-copilot-gemini-4-carbon-high",
    stream: true,
    messages: [{ role: "user", content: "run tool" }],
    tools: [{ type: "function", function: { name: "write_report", parameters: chatUnionSchema } }],
  }, { gateway: { launch: {}, method: "chat-completions" } }).done;
  assert.equal(chatRes.status, 200, chatRes.text);
  const chatParams = sent.at(-1).tools[0].function.parameters;
  assert.equal(chatParams.type, undefined);
  assert.equal(chatParams.required, undefined);
  assert.deepEqual(chatParams.anyOf, [
    { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties: false },
    { type: "object", required: ["id"], properties: { id: { type: ["integer", "null"] } }, additionalProperties: false },
  ]);

  // GenAI gateway + non-Carbon keeps top-level type/required undistributed
  const argonRes = await invoke(handler, {
    contents: [{ role: "user", parts: [{ text: "run tool" }] }],
    tools: [{ functionDeclarations: [{ name: "write_report", parameters: unionSchema }] }],
  }, { gateway: { launch: {}, method: "streamGenerateContent", model: "ccdx-copilot-gemini-4-argon-high" } }).done;
  assert.equal(argonRes.status, 200, argonRes.text);
  const argonParams = sent.at(-1).tools[0].function.parameters;
  assert.equal(argonParams.type, "object");
  assert.deepEqual(argonParams.required, ["id"]);
});

test("stream interruption recovery preserves tools when toolMayHaveRun is false on GenAI and Chat gateways, including post-tool turns", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-recovery-tools-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", alias = "ccdx-copilot-gemini-4-carbon-high";
  const sent = [];
  let mode = "tool";
  const brokenStream = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      controller.error(new Error("stream_idle_timeout"));
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store, continuationOwner: () => owner, sourceProfile: () => "profile",
    guardSource: () => "profile", resolveCopilotConversationModel: () => alias,
    client: { async chatCompletions(value, options) {
      await options.onUpstreamStart();
      sent.push(value);
      if (mode === "tool") {
        return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.md\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      if (mode === "break") return brokenStream();
      return sse("done");
    } },
  });
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;

  // 1) GenAI gateway: post-tool-result turn breaks mid-stream -> recovery keeps tools!
  const genaiSession = "genai-tool-recovery";
  const genaiGateway = { launch: {}, method: "streamGenerateContent", model: alias };
  const genaiTools = [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }, { name: "write_to_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }];
  const g1 = [{ role: "user", parts: [{ text: framed("inspect a.md", "14:00") }] }];
  mode = "tool";
  const g1Res = await invoke(handler, { sessionId: genaiSession, contents: g1, tools: genaiTools }, { gateway: genaiGateway }).done;
  assert.equal(g1Res.status, 200, g1Res.text);
  const g2 = [
    ...g1,
    { role: "model", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "a.md" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { ok: true } } }] },
  ];
  mode = "break";
  await invoke(handler, { sessionId: genaiSession, contents: g2, tools: genaiTools }, { gateway: genaiGateway }).done;
  mode = "ok";
  const gRecover = await invoke(handler, {
    sessionId: genaiSession,
    contents: [...g2, { role: "user", parts: [{ text: framed("write report.md now", "14:05") }] }],
    tools: genaiTools,
  }, { gateway: genaiGateway }).done;
  assert.equal(gRecover.status, 200, gRecover.text);
  assert.deepEqual(sent.at(-1).tools?.map(tool => tool.function.name), ["read_file", "write_to_file"]);
  assert.ok(!sent.at(-1).messages.some(message => message.role === "system" && message.content.includes("no tools are available")));

  // 2) Chat gateway: direct framed turn breaks mid-stream -> automatic retry rejected (409), new framed turn keeps tools!
  const chatGateway = { launch: {}, method: "chat-completions" };
  const chatTools = [{ type: "function", function: { name: "write_to_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
  const chatBase = [{ role: "system", content: "fixture" }, { role: "user", content: framed("start report", "15:00") }];
  mode = "break";
  await invoke(handler, { model: alias, stream: true, messages: chatBase, tools: chatTools }, { gateway: chatGateway, headers: { "x-session-id": "chat-recovery" } }).done;
  mode = "ok";
  const chatRetry = await invoke(handler, {
    model: alias, stream: true,
    messages: [...chatBase, { role: "user", content: "The generation failed. Try again." }],
    tools: chatTools,
  }, { gateway: chatGateway, headers: { "x-session-id": "chat-recovery" } }).done;
  assert.equal(chatRetry.status, 409);
  const chatRecover = await invoke(handler, {
    model: alias, stream: true,
    messages: [...chatBase, { role: "user", content: "The generation failed. Try again." }, { role: "user", content: framed("write report.md now", "15:05") }],
    tools: chatTools,
  }, { gateway: chatGateway, headers: { "x-session-id": "chat-recovery" } }).done;
  assert.equal(chatRecover.status, 200, chatRecover.text);
  assert.deepEqual(sent.at(-1).tools?.map(tool => tool.function.name), ["write_to_file"]);
  assert.ok(!sent.at(-1).messages.some(message => message.role === "system" && message.content.includes("no tools are available")));

  // 3) Interrupted tool_wait turn (toolMayHaveRun === true) MUST still block tools!
  const toolWaitSession = "genai-tool-wait";
  const tw1 = [{ role: "user", parts: [{ text: framed("run tool", "16:00") }] }];
  mode = "tool";
  const tw1Res = await invoke(handler, { sessionId: toolWaitSession, contents: tw1, tools: genaiTools }, { gateway: genaiGateway }).done;
  assert.equal(tw1Res.status, 200, tw1Res.text);
  const [toolRow] = handler.continuation.recoveryRows(owner).filter(row => row.state === "tool");
  assert.ok(toolRow);
  handler.continuation.arm(owner, toolRow.id);
  mode = "ok";
  const twRecover = await invoke(handler, {
    sessionId: toolWaitSession,
    contents: [...tw1, { role: "model", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "a.md" } } }] }, { role: "user", parts: [{ text: framed("skip tool", "16:05") }] }],
    tools: genaiTools,
  }, { gateway: genaiGateway }).done;
  assert.equal(twRecover.status, 200, twRecover.text);
  assert.equal(sent.at(-1).tools, undefined);
  assert.match(sent.at(-1).messages.findLast(message => message.role === "system").content, /no tools are available/);
});

test("Antigravity metrics record output_tokens, accurate tool_use/end_turn stop reasons, and isolate local tool-batch replays", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-metrics-replay-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });

  let step = 0;
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const { handler } = fixture({
    continuationStore: store, continuationOwner: () => "owner", sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveNativeModel: model => model === "ccdx-gemini-api_fixture-native" ? {
      id: model, model: "gemini-native-custom", source: "api_fixture", maxTokens: 1000000,
      transport: {
        profileId: () => "api-fixture-profile",
        client: {
          async gemini(_body, options) {
            markUpstreamStarted(true);
            options.onUpstreamStart();
            return new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"nat_1","name":"lookup","args":{}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":7,"totalTokenCount":17}}\n\n',
              { headers: { "content-type": "text/event-stream" } });
          },
        },
      },
    } : null,
    client: {
      async chatCompletions(_body, options) {
        markUpstreamStarted(true);
        options.onUpstreamStart();
        step++;
        if (step === 1) {
          // Two parallel tool calls returned by upstream -> gateway serializes call 2 as local replay.
          return new Response(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"fc_a","type":"function","function":{"name":"lookup","arguments":"{\\"k\\":1}"}},{"index":1,"id":"fc_b","type":"function","function":{"name":"lookup","arguments":"{\\"k\\":2}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":31}}\n\n'
            + 'data: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"all done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":19}}\n\n'
          + 'data: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  });

  const runTracked = async (requestId, payload, options) => {
    const tracker = metrics.begin("antigravity", { requestId, application: "gemini_app" });
    const res = await runWithRequestContext({ requestId, streamPerformance: tracker }, () => invoke(handler, payload, options).done);
    tracker.finish({ statusCode: res.status });
    return res;
  };
  const partsOf = res => res.text.split("\n").filter(line => line.startsWith("data: ")).flatMap(line => {
    const frame = JSON.parse(line.slice(6));
    return (frame.response || frame).candidates?.flatMap(c => c.content?.parts || []) || [];
  });

  const gateway = { model: alias, launch: {}, method: "streamGenerateContent" };
  const tools = [{ functionDeclarations: [{ name: "lookup" }] }];
  const history = [{ role: "user", parts: [{ text: "run two lookups" }] }];

  // Turn 1: upstream emits two tool calls; gateway returns call 1 to client and stages call 2.
  const turn1 = await runTracked("req-tool-1", { sessionId: "serial-metrics", contents: history, tools }, { gateway });
  assert.equal(turn1.status, 200, turn1.text);
  const [call1] = partsOf(turn1).map(p => p.functionCall).filter(Boolean);
  assert.ok(call1);

  // Turn 2: client returns call 1 result -> gateway serves staged call 2 via local replay (0 upstream calls).
  history.push(
    { role: "model", parts: [{ functionCall: call1 }] },
    { role: "user", parts: [{ functionResponse: { id: call1.id, name: call1.name, response: { ok: 1 } } }] },
  );
  const turn2 = await runTracked("req-replay-2", { sessionId: "serial-metrics", contents: history, tools }, { gateway });
  assert.equal(turn2.status, 200, turn2.text);
  const [call2] = partsOf(turn2).map(p => p.functionCall).filter(Boolean);
  assert.ok(call2);
  assert.equal(step, 1);

  // Turn 3: client returns call 2 result -> upstream returns final text.
  history.push(
    { role: "model", parts: [{ functionCall: call2 }] },
    { role: "user", parts: [{ functionResponse: { id: call2.id, name: call2.name, response: { ok: 2 } } }] },
  );
  const turn3 = await runTracked("req-final-3", { sessionId: "serial-metrics", contents: history, tools }, { gateway });
  assert.equal(turn3.status, 200, turn3.text);
  assert.equal(step, 2);

  // Turn 4: custom native Gemini tool call -> stop_reason: "tool_use", origin: "upstream_response".
  const turn4 = await runTracked("req-custom-4", body("ccdx-gemini-api_fixture-native"), {});
  assert.equal(turn4.status, 200, turn4.text);

  const snap = metrics.snapshot();
  const byId = id => snap.recent_requests.find(row => row.request_id === id);

  // Bug #6 & #7: output_tokens, stop_reason, origin
  assert.equal(byId("req-tool-1").context.output_tokens, 31);
  assert.equal(byId("req-tool-1").stop_reason, "tool_use");
  assert.equal(byId("req-tool-1").origin, "chat_completion");

  assert.equal(byId("req-final-3").context.output_tokens, 19);
  assert.equal(byId("req-final-3").stop_reason, "end_turn");
  assert.equal(byId("req-final-3").origin, "chat_completion");

  assert.equal(byId("req-custom-4").context.output_tokens, 7);
  assert.equal(byId("req-custom-4").stop_reason, "tool_use");
  assert.equal(byId("req-custom-4").origin, "upstream_response");

  // Bug #9: local replay stays visible in recent_requests but does not pollute counters, outcomes, or TTFT
  const replayRow = byId("req-replay-2");
  assert.equal(replayRow.phase, "local_replay");
  assert.equal(replayRow.origin, "local_replay");
  assert.equal(replayRow.stop_reason, "tool_use");
  assert.equal(replayRow.context.gateway_tool_batch_replay, 1);
  assert.equal(replayRow.upstream_attempts, 0);

  const route = snap.by_route.antigravity;
  assert.equal(route.terminal_outcomes.totals.completed, 3);
  assert.equal(route.by_provider.github.requests, 2);
  assert.equal(route.by_provider.github.finished, 2);
  assert.equal(route.by_provider.github.terminal_outcomes.totals.completed, 2);
  assert.equal(route.ttft_ms.samples, 3);
  assert.equal(route.request_ttft_ms.samples, 3);
  assert.equal(route.by_provider.github.request_ttft_ms.samples, 2);

  const handlerSnap = handler.snapshot();
  assert.equal(handlerSnap.generation, 3);
  assert.equal(handlerSnap.gateway_generation, 2);
  assert.equal(handlerSnap.copilot, 2);
  assert.equal(handlerSnap.gateway_tool_steps, 1);
});

test("GenAI and OpenAI chat gateways link session_id and transition tool activity across waiting, returned, and failed", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-tool-session-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });

  let step = 0;
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const { handler } = fixture({
    continuationStore: store, continuationOwner: () => "owner", sourceProfile: () => "profile",
    guardSource: () => "profile",
    client: {
      async chatCompletions(_body, options) {
        options.onUpstreamStart();
        step++;
        if (step === 1 || step === 3) {
          return new Response(
            `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_${step}","type":"function","function":{"name":"run_cmd","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n`
            + 'data: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n'
          + 'data: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  });

  const runTracked = async (requestId, payload, options) => {
    const tracker = metrics.begin("antigravity", { requestId, application: "gemini_app" });
    const res = await runWithRequestContext({ requestId, streamPerformance: tracker }, () => invoke(handler, payload, options).done);
    tracker.finish({ statusCode: res.status });
    return res;
  };

  // 1) GenAI gateway: sessionId linked, tool transitions waiting -> failed when functionResponse carries isError
  const genaiGateway = { model: alias, launch: {}, method: "streamGenerateContent" };
  const genaiTools = [{ functionDeclarations: [{ name: "run_cmd" }] }];
  const g1 = await runTracked("genai-1", { sessionId: "genai-sess-1", contents: [{ role: "user", parts: [{ text: "run" }] }], tools: genaiTools }, { gateway: genaiGateway });
  assert.equal(g1.status, 200, g1.text);
  const gCall = g1.text.split("\n").filter(l => l.startsWith("data: ")).flatMap(l => JSON.parse(l.slice(6)).candidates?.flatMap(c => c.content?.parts || []) || []).find(p => p.functionCall)?.functionCall;
  assert.ok(gCall);
  assert.equal(metrics.snapshot().tool_activity.items[0]?.state, "waiting");
  assert.ok(metrics.snapshot().recent_requests.find(r => r.request_id === "genai-1").session_id);

  const g2 = await runTracked("genai-2", {
    sessionId: "genai-sess-1",
    contents: [
      { role: "user", parts: [{ text: "run" }] },
      { role: "model", parts: [{ functionCall: gCall }] },
      { role: "user", parts: [{ functionResponse: { id: gCall.id, name: gCall.name, isError: true, response: { err: true } } }] },
    ],
    tools: genaiTools,
  }, { gateway: genaiGateway });
  assert.equal(g2.status, 200, g2.text);
  assert.equal(metrics.snapshot().tool_activity.items.find(item => item.name === "run_cmd")?.state, "failed");
  assert.equal(
    metrics.snapshot().recent_requests.find(r => r.request_id === "genai-2").session_id,
    metrics.snapshot().recent_requests.find(r => r.request_id === "genai-1").session_id,
  );

  // 2) OpenAI chat gateway streaming: tool call recorded as waiting, then returned on role:"tool" follow-up
  const chatGateway = { launch: {}, method: "chat-completions" };
  const chatTools = [{ type: "function", function: { name: "run_cmd", parameters: { type: "object" } } }];
  const c1 = await runTracked("chat-1", {
    model: alias, stream: true,
    messages: [{ role: "system", content: "sys" }, { role: "user", content: "<USER_REQUEST>run chat tool</USER_REQUEST>" }],
    tools: chatTools,
  }, { gateway: chatGateway });
  assert.equal(c1.status, 200, c1.text);
  const cCall = c1.text.split("\n\n").filter(l => l.startsWith("data: ") && l !== "data: [DONE]")
    .flatMap(l => JSON.parse(l.slice(6)).choices?.[0]?.delta?.tool_calls || [])[0];
  assert.ok(cCall?.id);
  const chatSession1 = metrics.snapshot().recent_requests.find(r => r.request_id === "chat-1").session_id;
  assert.ok(chatSession1);
  assert.equal(metrics.snapshot().tool_activity.items[0]?.state, "waiting");

  const c2 = await runTracked("chat-2", {
    model: alias, stream: true,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "<USER_REQUEST>run chat tool</USER_REQUEST>" },
      { role: "assistant", content: null, tool_calls: [{ id: cCall.id, type: "function", function: { name: "run_cmd", arguments: "{}" } }] },
      { role: "tool", tool_call_id: cCall.id, content: '{"ok":true}' },
    ],
    tools: chatTools,
  }, { gateway: chatGateway });
  assert.equal(c2.status, 200, c2.text);
  assert.equal(metrics.snapshot().recent_requests.find(r => r.request_id === "chat-2").session_id, chatSession1);
  assert.equal(metrics.snapshot().tool_activity.items[0]?.state, "returned");
});

test("Chat gateway validates tool history directly and preserves native Chat wire fields without Gemini round-trip", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-chat-direct-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", alias = "ccdx-copilot-gemini-4-argon-high";
  const sent = [];
  let turn = 0;
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-argon" }] }),
    continuationStore: store, continuationOwner: () => owner, sourceProfile: () => "profile",
    guardSource: () => "profile", resolveCopilotConversationModel: () => alias,
    client: { async chatCompletions(value, options) {
      await options.onUpstreamStart();
      sent.push(value);
      turn++;
      if (turn === 1) {
        return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-direct-1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"README.md\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      return sse("done");
    } },
  });
  const chatGateway = { launch: {}, method: "chat-completions" };
  const chatTools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
  const baseUser = { role: "user", content: "<USER_REQUEST>\ninspect README.md\n</USER_REQUEST>" };

  const r1 = await invoke(handler, {
    model: alias, stream: true, max_completion_tokens: 4096, parallel_tool_calls: true,
    messages: [{ role: "system", content: "sys" }, baseUser],
    tools: chatTools,
  }, { gateway: chatGateway }).done;
  assert.equal(r1.status, 200, r1.text);
  assert.equal(sent[0].max_completion_tokens, 4096);
  assert.equal(sent[0].parallel_tool_calls, true);
  assert.deepEqual(sent[0].tools, chatTools);

  // Unanswered verified tool call is still rejected with incomplete_tool_turn.
  const assistantTool = {
    role: "assistant", content: null,
    tool_calls: [{ id: "call-direct-1", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }],
  };
  const missingResult = await invoke(handler, {
    model: alias, stream: true,
    messages: [{ role: "system", content: "sys" }, baseUser, assistantTool],
    tools: chatTools,
  }, { gateway: chatGateway }).done;
  assert.equal(missingResult.status, 400);
  assert.match(missingResult.text, /no matching response/);

  // Duplicate tool response for the same call ID is still rejected.
  const toolResult = { role: "tool", tool_call_id: "call-direct-1", content: '{"ok":true}' };
  const duplicateResult = await invoke(handler, {
    model: alias, stream: true,
    messages: [{ role: "system", content: "sys" }, baseUser, assistantTool, toolResult, toolResult],
    tools: chatTools,
  }, { gateway: chatGateway }).done;
  assert.equal(duplicateResult.status, 400);
  assert.match(duplicateResult.text, /no matching call/);

  // Properly paired tool call/result passes directly with native Chat wire payload intact.
  const r2 = await invoke(handler, {
    model: alias, stream: true, max_completion_tokens: 4096, parallel_tool_calls: true,
    messages: [{ role: "system", content: "sys" }, baseUser, assistantTool, toolResult],
    tools: chatTools,
  }, { gateway: chatGateway }).done;
  assert.equal(r2.status, 200, r2.text);
  assert.equal(sent.at(-1).messages.length, 4);
  assert.equal(sent.at(-1).messages[3].role, "tool");
  assert.equal(sent.at(-1).messages[3].tool_call_id, "call-direct-1");
  assert.equal(sent.at(-1).parallel_tool_calls, true);
});

test("zero-output post-headers stream_idle_timeout records reply_not_delivered without weakening partial-output conflicts", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-zero-timeout-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", modelAlias = "ccdx-copilot-gemini-4-carbon-high";
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;

  for (const mode of ["genai", "chat"]) {
    let calls = 0, behavior = "zero-timeout";
    const { handler } = fixture({
      models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
      continuationStore: store, continuationOwner: () => owner, sourceProfile: () => "profile",
      guardSource: () => "profile", resolveCopilotConversationModel: () => modelAlias,
      streamIdleTimeoutMs: 25,
      client: {
        async chatCompletions(_value, options) {
          await options.onUpstreamStart();
          calls++;
          if (behavior === "zero-timeout") {
            return new Response(new ReadableStream({
              start(controller) {
                // Thinking-only frame produces zero visible text or tool calls before stalling.
                controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"planning"}}]}\n\n'));
                options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
              },
            }), { headers: { "content-type": "text/event-stream" } });
          }
          if (behavior === "partial-timeout") {
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n'));
                options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
              },
            }), { headers: { "content-type": "text/event-stream" } });
          }
          return sse("recovered");
        },
      },
    });
    const gateway = mode === "chat"
      ? { launch: {}, method: "chat-completions" }
      : { launch: {}, method: "streamGenerateContent", model: modelAlias };
    const tools = mode === "chat"
      ? [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }]
      : [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: {} } }] }];
    const build = (sessionId, texts) => mode === "chat"
      ? { model: modelAlias, stream: true, tools, messages: [{ role: "system", content: "sys" }, ...texts.map(text => ({ role: "user", content: text }))] }
      : { sessionId, tools, contents: texts.map(text => ({ role: "user", parts: [{ text }] })) };

    // 1) Zero-output stream_idle_timeout -> exact & synthetic retries get 409 reply_not_delivered (noRetry) without redispatching.
    const t1 = framed(`zero timeout ${mode}`, "11:00");
    const first = await bounded(invoke(handler, build(`zero-${mode}`, [t1]), { gateway }).done);
    assert.equal(first.res.destroyed, true, mode);
    assert.equal(calls, 1, mode);

    behavior = "ok";
    const exactRetry = await invoke(handler, build(`zero-${mode}`, [t1]), { gateway }).done;
    assert.equal(exactRetry.status, 409, `${mode}: ${exactRetry.text}`);
    assert.equal(exactRetry.res.headers["x-should-retry"], "false", mode);
    assert.match(exactRetry.text, /could not confirm delivery/, mode);
    assert.equal(calls, 1, mode);

    const autoRetry = await invoke(handler, build(`zero-${mode}`, [t1, "The generation failed. Try again."]), { gateway }).done;
    assert.equal(autoRetry.status, 409, `${mode}: ${autoRetry.text}`);
    assert.equal(autoRetry.res.headers["x-should-retry"], "false", mode);
    assert.match(autoRetry.text, /could not confirm delivery/, mode);
    assert.equal(calls, 1, mode);

    const recovered = await invoke(handler, build(`zero-${mode}`, [t1, "The generation failed. Try again.", framed(`continue ${mode}`, "11:01")]), { gateway }).done;
    assert.equal(recovered.status, 200, `${mode}: ${recovered.text}`);
    assert.equal(calls, 2, mode);

    // 2) Partial visible output before stream_idle_timeout -> retry still gets 409 outcome_unknown (not reply_not_delivered).
    behavior = "partial-timeout";
    const p1 = framed(`partial timeout ${mode}`, "11:05");
    const partial = await bounded(invoke(handler, build(`partial-${mode}`, [p1]), { gateway }).done);
    assert.equal(partial.res.destroyed, true, mode);
    assert.equal(calls, 3, mode);

    behavior = "ok";
    const partialRetry = await invoke(handler, build(`partial-${mode}`, [p1]), { gateway }).done;
    assert.equal(partialRetry.status, 409, `${mode}: ${partialRetry.text}`);
    assert.equal(partialRetry.res.headers["x-should-retry"], "false", mode);
    assert.match(partialRetry.text, /previous reply was interrupted/, mode);
    assert.equal(calls, 3, mode);
  }

  // 3) Native Gemini zero-output stream_idle_timeout also records 409 reply_not_delivered without duplicate upstream dispatch.
  let nativeCalls = 0;
  const { handler: nativeHandler, gateway: nativeGateway } = nativeGatewayFixture(t, async (_input, options) => {
    options.onUpstreamStart();
    nativeCalls++;
    return nativeEventStream(new ReadableStream({
      start(controller) {
        options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
      },
    }));
  }, { streamIdleTimeoutMs: 25 });
  const nativeReq = nativeInput("native-zero-timeout");
  const nativeFirst = await bounded(invoke(nativeHandler, nativeReq, { gateway: nativeGateway }).done);
  assert.equal(nativeFirst.res.destroyed, true);
  assert.equal(nativeCalls, 1);
  const nativeRetry = await invoke(nativeHandler, nativeReq, { gateway: nativeGateway }).done;
  assert.equal(nativeRetry.status, 409, nativeRetry.text);
  assert.equal(nativeRetry.res.headers["x-should-retry"], "false");
  assert.match(nativeRetry.text, /could not confirm delivery/);
  assert.equal(nativeCalls, 1);
});

test("restoreChatGatewayFrame strips gateway-only fields and restores deltas without mutating input", () => {
  const frame = {
    id: "chatcmpl_1",
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        delta: {
          role: "assistant",
          reasoning_opaque: "opaque-token",
          tool_calls: [{ id: "call_1" }],
          content: "hello [MASK]",
          refusal: "refuse [MASK]",
          reasoning_content: "think [MASK]",
        },
      },
      {
        index: 1,
        finish_reason: null,
        delta: {
          content: [
            { type: "text", text: "part [MASK]" },
            { type: "custom", value: "raw [MASK]" },
          ],
        },
      },
    ],
  };
  const snapshot = structuredClone(frame);
  const swap = value => value.replaceAll("[MASK]", "VALUE");
  const restored = restoreChatGatewayFrame(frame, {
    text: { push: swap },
    refusal: { push: swap },
    reasoningFragments: true,
    reasoningRestorer: () => ({ push: swap }),
    session: { count: 1, restoreValue: value => ({ ...value, value: swap(value.value) }) },
  });

  assert.deepEqual(frame, snapshot, "original chat gateway frame must never be mutated");
  assert.equal(restored.choices[0].finish_reason, null);
  assert.equal("reasoning_opaque" in restored.choices[0].delta, false);
  assert.equal("tool_calls" in restored.choices[0].delta, false);
  assert.equal(restored.choices[0].delta.content, "hello VALUE");
  assert.equal(restored.choices[0].delta.refusal, "refuse VALUE");
  assert.equal(restored.choices[0].delta.reasoning_content, "think VALUE");
  assert.deepEqual(restored.choices[1].delta.content, [
    { type: "text", text: "part VALUE" },
    { type: "custom", value: "raw VALUE" },
  ]);
});

test("Copilot JSON and SSE replies unmask kept tool-arg keys and thought deltas, and native SSE unmasks cross-chunk placeholders", async t => {
  const token = "{{CCDX_" + "a".repeat(24) + "}}", secret = "internal-host-value";
  const swap = value => value.replaceAll(token, secret);
  const restoreDeep = (value, inTool) => {
    if (typeof value === "string") return swap(value);
    if (Array.isArray(value)) return value.map(item => restoreDeep(item, inTool));
    if (!value || typeof value !== "object") return value;
    if (!inTool && value.thought) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!inTool && (k === "url" || k === "name" || k === "data")) out[k] = v;
      else out[k] = restoreDeep(v, inTool || k === "args");
    }
    return out;
  };
  const privacy = {
    prepareSession: async body => ({
      count: 1, body,
      restoreText: swap,
      restoreValue: value => restoreDeep(value, false),
      restoreToolValue: value => restoreDeep(value, true),
      release() {},
    }),
  };

  // 1. Non-streaming Copilot JSON reply unmasks kept-named tool arg keys (url/name/data) and thought text.
  const jsonClient = {
    async chatCompletions(_body, options) {
      options.onUpstreamStart();
      return Response.json({
        id: "chatcmpl-json",
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            reasoning_content: `checking ${token}`,
            tool_calls: [{ id: "call-1", type: "function", function: { name: "fetch_doc", arguments: JSON.stringify({ url: `https://${token}/api`, name: token }) } }],
          },
        }],
      });
    },
  };
  const { handler: jsonHandler } = fixture({ client: jsonClient, privacy });
  const jsonRes = await invoke(jsonHandler, {
    ...body(),
    request: {
      contents: [{ role: "user", parts: [{ text: "run tool" }] }],
      tools: [{ functionDeclarations: [{ name: "fetch_doc", parameters: { type: "OBJECT", properties: { url: { type: "STRING" }, name: { type: "STRING" } } } }] }],
    },
  }, { url: "/antigravity/v1internal:generateContent" }).done;
  assert.equal(jsonRes.status, 200, jsonRes.text);
  const jsonParts = JSON.parse(jsonRes.text).response.candidates[0].content.parts;
  assert.equal(jsonParts.find(p => p.thought)?.text, `checking ${secret}`);
  assert.deepEqual(jsonParts.find(p => p.functionCall)?.functionCall.args, { url: `https://${secret}/api`, name: secret });

  // 2. Streaming Copilot -> Gemini SSE unmasks cross-chunk placeholders in thought deltas.
  const streamClient = {
    async chatCompletions(_body, options) {
      options.onUpstreamStart();
      const split1 = token.slice(0, 12), split2 = token.slice(12);
      const wire = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `step ${split1}` } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `${split2} done` } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "answer ok" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(wire, { headers: { "content-type": "text/event-stream" } });
    },
  };
  const { handler: streamHandler } = fixture({ client: streamClient, privacy });
  const streamRes = await invoke(streamHandler, {
    ...body(),
    request: { contents: [{ role: "user", parts: [{ text: "think" }] }] },
  }).done;
  assert.equal(streamRes.status, 200, streamRes.text);
  const thoughtCombined = streamRes.text.split("\n\n").filter(Boolean)
    .flatMap(frame => JSON.parse(frame.slice(6)).response?.candidates?.[0]?.content?.parts || [])
    .filter(part => part.thought).map(part => part.text).join("");
  assert.equal(thoughtCombined, `step ${secret} done`);
  assert.doesNotMatch(streamRes.text, /\{\{CCDX_/);

  // 3. Native Gemini SSE unmasks split placeholders across chunks and handles post-terminal client close cleanly.
  const split1 = token.slice(0, 10), split2 = token.slice(10);
  let bindingCommitted = 0;
  const trailerHold = Promise.withResolvers();
  const { handler: nativeHandler, gateway: nativeGateway } = nativeGatewayFixture(t, async (_body, options) => {
    options.onUpstreamStart();
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode(geminiFrame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: `hello ${split1}` }] } }] })));
        controller.enqueue(enc.encode(geminiFrame({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: `${split2}!` }] } }] })));
        trailerHold.promise.then(() => { try { controller.close(); } catch {} });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }, {
    privacy,
    prepareConversationBinding: () => async () => { bindingCommitted++; },
  });
  const nativeCall = invoke(nativeHandler, nativeInput("native-split-and-close"), { gateway: nativeGateway });
  // Wait for terminal frame delivery, then immediately close client socket during the 250ms usage trailer window.
  await new Promise(resolve => setTimeout(resolve, 40));
  nativeCall.res.destroyed = true;
  nativeCall.res.emit("close");
  trailerHold.resolve();
  const nativeResult = await bounded(nativeCall.done);
  assert.equal(nativeResult.status, 200, nativeResult.text);
  const nativeCombined = nativeResult.text.split("\n\n").filter(Boolean)
    .flatMap(frame => JSON.parse(frame.slice(6)).candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "").join("");
  assert.equal(nativeCombined, `hello ${secret}!`);
  assert.doesNotMatch(nativeResult.text, /\{\{CCDX_/);
  assert.equal(bindingCommitted, 1);
});

test("Chat gateway compaction on toolless conversation binds checkpoint alias and owner migration resolves anchor before tool lookup", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-chat-fix-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  let identity = { owner: "legacy-owner" };
  let turn = 0;
  const { handler } = fixture({
    continuationStore: store,
    continuationIdentity: () => identity,
    sourceProfile: () => "same-profile",
    guardSource: async () => "same-profile",
    client: {
      async chatCompletions(_body, options) {
        options.onUpstreamStart();
        turn++;
        if (turn === 1) {
          return Response.json({ id: "c1", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "<summary>ok</summary>" } }] });
        }
        if (turn === 2) {
          return Response.json({
            id: "c2",
            choices: [{
              finish_reason: "tool_calls",
              message: { role: "assistant", content: "", tool_calls: [{ id: "call-mig-1", type: "function", function: { name: "ping", arguments: "{}" } }] },
            }],
          });
        }
        return Response.json({ id: "c3", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "migrated ok" } }] });
      },
    },
  });
  const gateway = { model: alias, launch: {}, protocol: "openai", method: "chat-completions" };
  const compactReq = {
    model: alias,
    stream: false,
    messages: [
      { role: "system", content: "Summarize this conversation." },
      { role: "user", content: "<USER_REQUEST>\ninitial turn\n</USER_REQUEST>" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "You have been working on the task described above but have not yet completed\nit. Write a continuation summary now.\nWrap your response in <summary></summary> tags." },
    ],
  };
  const compacted = await invoke(handler, compactReq, { gateway }).done;
  assert.equal(compacted.status, 200, compacted.text);
  assert.match(JSON.parse(compacted.text).choices[0].message.content, /<!--ccdx-chat:[a-f0-9]{64}-->/);

  // Turn 2 issues a tool under legacy-owner with multi-part (image + <USER_REQUEST>) first turn.
  const firstTurnMsg = {
    role: "user",
    content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
      { type: "text", text: "<USER_REQUEST>\nimage anchored turn\n</USER_REQUEST>" },
    ],
  };
  const issued = await invoke(handler, {
    model: alias,
    stream: false,
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
    messages: [firstTurnMsg],
  }, { gateway }).done;
  assert.equal(issued.status, 200, issued.text);

  // Rotate owner (previousOwner -> owner) before submitting tool result.
  identity = { owner: "new-owner", previousOwner: "legacy-owner" };
  const resumed = await invoke(handler, {
    model: alias,
    stream: false,
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
    messages: [
      firstTurnMsg,
      { role: "assistant", content: "", tool_calls: [{ id: "call-mig-1", type: "function", function: { name: "ping", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-mig-1", content: "pong plain text" },
    ],
  }, { gateway }).done;
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(JSON.parse(resumed.text).choices[0].message.content, "migrated ok");
});

test("deliverCopilotJsonReply persists pending checkpoint once for compacting chatGateway replies and handler.busy tracks in-flight requests", async () => {
  for (const chatGateway of [true, false]) {
    let pendingSaves = 0, chatSaves = 0;
    const chunks = [];
    const res = {
      writeHead() {},
      end(value) { chunks.push(String(value)); },
    };
    const upstream = Response.json({
      id: "chat-1",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "<summary>ok</summary>" } }],
    });
    await deliverCopilotJsonReply({
      res,
      state: { session: { count: 0, restoreValue: value => structuredClone(value) } },
      upstream,
      converted: { originalNames: new Map() },
      target: { id: alias, model: "gemini-4-carbon" },
      gateway: {},
      chatGateway,
      compacting: true,
      handoff: null,
      reconnectKey: null,
      continued: false,
      scope: null,
      checkpoint: { pending: true },
      abort: new AbortController(),
      opaqueReasoning: { remember() {} },
      generationReply: value => ({ response: value }),
      captureUsage() {},
      finishContinuation: () => null,
      savePendingCheckpoint: () => { pendingSaves++; return "<!--ccdx-pending-->"; },
      saveChatCheckpoint: () => { chatSaves++; return "<!--ccdx-chat-->"; },
      confirmBinding: async () => {},
      recordTerminal() {},
    });
    assert.equal(pendingSaves, 1);
    assert.equal(chatSaves, chatGateway ? 1 : 0);
    const bodyText = chunks.join("");
    assert.match(bodyText, /<!--ccdx-pending-->/);
    if (chatGateway) assert.match(bodyText, /<!--ccdx-chat-->/);
  }

  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { handler } = fixture({
    client: {
      async chatCompletions(_value, options) {
        options.onUpstreamStart();
        entered.resolve();
        await release.promise;
        return sse("done");
      },
    },
  });
  assert.equal(handler.busy(), false);
  const pending = invoke(handler, body()).done;
  await entered.promise;
  assert.equal(handler.busy(), true);
  release.resolve();
  assert.equal((await pending).status, 200);
  assert.equal(handler.busy(), false);
});

test("pre-header upstream ECONNRESET returns 502 then 409 noRetry transport conflict without looping", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-econnreset-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;
  let calls = 0, fail = true;
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store,
    continuationOwner: () => "owner",
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => alias,
    client: {
      async chatCompletions(_value, options) {
        await options.onUpstreamStart();
        calls++;
        if (fail) throw Object.assign(new Error("fetch failed: ECONNRESET"), { code: "ECONNRESET" });
        return sse("recovered cleanly");
      },
    },
  });
  const gateway = { launch: {}, method: "streamGenerateContent", model: alias };
  const turn1 = framed("run audit", "12:00");
  const request1 = { sessionId: "econnreset-session", contents: [{ role: "user", parts: [{ text: turn1 }] }] };

  const first = await invoke(handler, request1, { gateway }).done;
  assert.equal(first.status, 502, first.text);
  assert.equal(first.res.headers["x-should-retry"], "false");
  assert.equal(calls, 1);

  fail = false;
  const retry = await invoke(handler, request1, { gateway }).done;
  assert.equal(retry.status, 409, retry.text);
  assert.equal(retry.res.headers["x-should-retry"], "false");
  assert.match(retry.text, /connection to the source dropped before response headers arrived/);
  assert.equal(calls, 1);

  const autoRetry = await invoke(handler, {
    sessionId: "econnreset-session",
    contents: [
      { role: "user", parts: [{ text: turn1 }] },
      { role: "user", parts: [{ text: "The generation failed. Try again." }] },
    ],
  }, { gateway }).done;
  assert.equal(autoRetry.status, 409, autoRetry.text);
  assert.equal(autoRetry.res.headers["x-should-retry"], "false");
  assert.match(autoRetry.text, /connection to the source dropped before response headers arrived/);
  assert.equal(calls, 1);

  const recovered = await invoke(handler, {
    sessionId: "econnreset-session",
    contents: [
      { role: "user", parts: [{ text: turn1 }] },
      { role: "user", parts: [{ text: framed("continue", "12:01") }] },
    ],
  }, { gateway }).done;
  assert.equal(recovered.status, 200, recovered.text);
  assert.match(recovered.text, /recovered cleanly/);
  assert.equal(calls, 2);
});

test("Antigravity Copilot and Google passthrough turns record history and serialization preparation_ms samples", async () => {
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const f = fixture();
  const copilotTracker = metrics.begin("antigravity", { requestId: "ag-prep-copilot", method: "POST" });
  const copilotResult = await runWithRequestContext(
    { requestId: "ag-prep-copilot", streamPerformance: copilotTracker },
    () => invoke(f.handler, body()).done,
  );
  copilotTracker.finish({ statusCode: copilotResult.status });
  assert.equal(copilotResult.status, 200);

  const googleTracker = metrics.begin("antigravity", { requestId: "ag-prep-google", method: "POST" });
  const googleResult = await runWithRequestContext(
    { requestId: "ag-prep-google", streamPerformance: googleTracker },
    () => invoke(f.handler, body("gemini-3.8-flash-tiered")).done,
  );
  googleTracker.finish({ statusCode: googleResult.status });
  assert.equal(googleResult.status, 200);

  const prep = metrics.snapshot().by_route.antigravity.preparation_ms;
  assert.equal(prep.admission.samples, 2);
  assert.equal(prep.body.samples, 2);
  assert.ok(prep.history.samples >= 2, `expected history samples >= 2, got ${prep.history.samples}`);
  assert.ok(prep.serialization.samples >= 2, `expected serialization samples >= 2, got ${prep.serialization.samples}`);
});

test("video attachments fail fast on Copilot routes while native Google and Custom Native Gemini preserve them", async () => {
  const videoBytes = Buffer.from("synthetic-mp4-video-stream").toString("base64");
  const nativeSeen = [];
  const f = fixture({
    privacy: {
      async prepareSession(input) {
        return { body: input, count: 0, restoreText: v => v, restoreValue: v => v, restoreToolValue: v => v, release() {} };
      },
    },
    resolveNativeModel: model => model === "ccdx-gemini-api_fixture-native" ? {
      id: model,
      model: "gemini-native-video",
      source: "api_fixture",
      maxTokens: 1_000_000,
      transport: {
        profileId: () => "api-fixture-profile",
        client: {
          async gemini(payload, options) {
            options.onUpstreamStart();
            nativeSeen.push(payload);
            return new Response(
              'data: {"candidates":[{"content":{"role":"model","parts":[{"file_data":{"mime_type":"video/mp4","file_uri":"gs://bucket/rendered.mp4"}}]},"finishReason":"STOP"}]}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        },
      },
    } : null,
  });

  const videoParts = [
    { text: "describe this clip" },
    { inlineData: { mimeType: "video/mp4", data: videoBytes }, videoMetadata: { fps: 1 } },
  ];

  // 1) Copilot route rejects video/mp4 locally with 400 + x-should-retry: false without calling Copilot.
  const copilotRes = await invoke(f.handler, {
    model: alias,
    requestType: "agent",
    request: { contents: [{ role: "user", parts: videoParts }] },
  }).done;
  assert.equal(copilotRes.status, 400, copilotRes.text);
  assert.equal(copilotRes.res.headers["x-should-retry"], "false");
  assert.match(copilotRes.text, /Video attachments are not supported by the Copilot Chat route/);
  assert.equal(f.copilot.length, 0);

  // 2) Native Google passthrough preserves video/mp4 inlineData and videoMetadata verbatim.
  const googleRes = await invoke(f.handler, {
    model: "gemini-3.8-flash-tiered",
    requestType: "agent",
    request: { contents: [{ role: "user", parts: videoParts }] },
  }).done;
  assert.equal(googleRes.status, 200, googleRes.text);
  assert.equal(f.google.length, 1);
  assert.deepEqual(JSON.parse(f.google[0].request.body).request.contents[0].parts, videoParts);

  // 3) Custom Native Gemini preserves video/mp4 inlineData, videoMetadata, and snake_case file_data/file_uri
  //    both inbound and as a visible outbound file_data.file_uri response part.
  const customParts = [
    ...videoParts,
    { file_data: { mime_type: "video/mp4", file_uri: "gs://bucket/demo.mp4" } },
  ];
  const customRes = await invoke(f.handler, {
    contents: [{ role: "user", parts: customParts }],
  }, { gateway: { model: "ccdx-gemini-api_fixture-native", launch: {}, method: "streamGenerateContent" } }).done;
  assert.equal(customRes.status, 200, customRes.text);
  assert.equal(nativeSeen.length, 1);
  assert.deepEqual(nativeSeen[0].request.contents[0].parts, customParts);
  assert.match(customRes.text, /"file_uri":"gs:\/\/bucket\/rendered\.mp4"/);
});

test("Copilot Gemini turns split combined assistant text from tool_calls while keeping reasoning_opaque on the tool_calls message", async () => {
  const sent = [];
  const f = fixture({
    sourceProfile: () => "fixture-profile",
    guardSource: () => "fixture-profile",
    client: {
      async chatCompletions(payload, options) {
        options.onUpstreamStart?.();
        sent.push(structuredClone(payload));
        if (sent.length === 1) {
          return new Response(
            "data: " + JSON.stringify({
              choices: [{
                delta: {
                  content: "Checking the file before editing.",
                  reasoning_opaque: "opaque-gemini-sig",
                  tool_calls: [{ index: 0, id: "call_read_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }],
                },
                finish_reason: "tool_calls",
              }],
            }) + "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return sse("done");
      },
    },
  });
  const model = alias;
  const tools = [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }];
  const initial = {
    model,
    requestType: "agent",
    request: {
      labels: { root_cascade_id: "split-gemini-turn" },
      contents: [{ role: "user", parts: [{ text: "read a.txt" }] }],
      tools,
    },
  };
  const turn1 = await invoke(f.handler, initial).done;
  assert.equal(turn1.status, 200, turn1.text);
  const turn1Parts = turn1.text
    .split("\n")
    .filter(line => line.startsWith("data: "))
    .flatMap(line => JSON.parse(line.slice(6)).response?.candidates?.[0]?.content?.parts || []);
  const issued = turn1Parts.find(part => part.functionCall)?.functionCall;
  assert.ok(issued?.id);

  const next = structuredClone(initial);
  next.request.contents.push(
    { role: "model", parts: turn1Parts },
    { role: "user", parts: [{ functionResponse: { id: issued.id, name: issued.name, response: { output: "hello" } } }] },
  );
  const turn2 = await invoke(f.handler, next).done;
  assert.equal(turn2.status, 200, turn2.text);
  assert.equal(sent.length, 2);
  const assistantMessages = sent[1].messages.filter(message => message.role === "assistant");
  assert.equal(assistantMessages.length, 2);
  assert.deepEqual(assistantMessages[0], { role: "assistant", content: "Checking the file before editing." });
  assert.equal(assistantMessages[1].content, null);
  assert.equal(assistantMessages[1].tool_calls[0].id, "call_read_1");
  assert.equal(assistantMessages[1].reasoning_opaque, "opaque-gemini-sig");
});

test("Copilot Antigravity keeps X-Interaction-Id stable within a user turn and compaction, rotates on a new turn, and omits it on unassigned/title/fallback summary calls", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-ag-interaction-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const compaction = createContextCompactionService();
  const captured = [];
  let failPrimaryCompaction = false;
  let callIndex = 0;

  const { handler } = fixture({
    continuationStore: store,
    continuationIdentity: () => ({ owner: "acct-interaction", previousOwner: null }),
    sourceProfile: () => "acct-interaction",
    guardSource: () => "acct-interaction",
    compaction,
    client: {
      async chatCompletions(value, options) {
        callIndex++;
        options.onUpstreamStart?.();
        captured.push({
          model: value.model,
          interactionId: options.interactionId,
          messages: value.messages,
        });
        if (callIndex === 1) {
          return Response.json({
            id: "c1",
            choices: [{
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "call-int-1", type: "function", function: { name: "ping", arguments: "{}" } }],
              },
            }],
          });
        }
        if (failPrimaryCompaction && value.messages.some(m => typeof m.content === "string" && m.content.includes("Wrap your response in <summary></summary>"))) {
          failPrimaryCompaction = false;
          return Response.json({ error: { code: "context_length_exceeded", message: "too long" } }, { status: 400 });
        }
        if (value.stream) {
          return new Response(
            "data: " + JSON.stringify({ choices: [{ delta: { content: "<summary>condensed</summary>" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + "\n\ndata: [DONE]\n\n",
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        return Response.json({
          id: "c-" + callIndex,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        });
      },
    },
  });

  const gateway = { model: alias, launch: {}, protocol: "openai", method: "chat-completions" };
  const tools = [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }];
  const turn1User = { role: "user", content: "<USER_REQUEST>\nfirst question\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 08:00\n</ADDITIONAL_METADATA>" };

  // Turn 1 Step 1 (initial user prompt)
  const r1 = await invoke(handler, { model: alias, stream: false, tools, messages: [turn1User] }, { gateway }).done;
  assert.equal(r1.status, 200, r1.text);

  // Turn 1 Step 2 (agent tool continuation)
  const r2 = await invoke(handler, {
    model: alias,
    stream: false,
    tools,
    messages: [
      turn1User,
      { role: "assistant", content: "", tool_calls: [{ id: "call-int-1", type: "function", function: { name: "ping", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-int-1", content: "pong" },
    ],
  }, { gateway }).done;
  assert.equal(r2.status, 200, r2.text);

  // Turn 1 Step 3 (compaction during Turn 1)
  const summaryPrompt = "You have been working on the task described above but have not yet completed\nit. Write a continuation summary now.\nWrap your response in <summary></summary> tags.";
  const r3 = await invoke(handler, {
    model: alias,
    stream: false,
    tools,
    messages: [
      { role: "system", content: "You are an assistant." },
      turn1User,
      { role: "assistant", content: "", tool_calls: [{ id: "call-int-1", type: "function", function: { name: "ping", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-int-1", content: "pong" },
      { role: "user", content: summaryPrompt },
    ],
  }, { gateway }).done;
  assert.equal(r3.status, 200, r3.text);

  // Turn 2 Step 1 (new user turn rotates X-Interaction-Id)
  const turn2User = { role: "user", content: "<USER_REQUEST>\nsecond question\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 08:05\n</ADDITIONAL_METADATA>" };
  const r4 = await invoke(handler, {
    model: alias,
    stream: false,
    tools,
    messages: [
      turn1User,
      { role: "assistant", content: "", tool_calls: [{ id: "call-int-1", type: "function", function: { name: "ping", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-int-1", content: "pong" },
      { role: "assistant", content: "ok" },
      turn2User,
    ],
  }, { gateway }).done;
  assert.equal(r4.status, 200, r4.text);

  // Internal local-compaction fallback summarizer clears interactionId while native retries keep it.
  const fallbackTurnUser = { role: "user", content: "<USER_REQUEST>\nfallback compaction question\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nTime: 08:10\n</ADDITIONAL_METADATA>" };
  failPrimaryCompaction = true;
  const r5 = await invoke(handler, {
    model: alias,
    stream: false,
    messages: [
      { role: "system", content: "You are an assistant." },
      fallbackTurnUser,
      { role: "assistant", content: "a".repeat(2000) },
      { role: "user", content: "follow up " + "b".repeat(2000) },
      { role: "assistant", content: "c".repeat(2000) },
      { role: "user", content: summaryPrompt },
    ],
  }, { gateway }).done;
  assert.equal(r5.status, 200, r5.text);

  // Code Assist title and unassigned background summarization omit interactionId.
  const titleReq = {
    model: alias,
    requestType: "title",
    request: { labels: { root_cascade_id: "cascade-title" }, contents: [{ role: "user", parts: [{ text: "Title?" }] }] },
  };
  assert.equal((await invoke(handler, titleReq).done).status, 200);
  const bgReq = {
    model: alias,
    requestType: "summarization",
    request: { contents: [{ role: "user", parts: [{ text: "Summarize orphan" }] }] },
  };
  assert.equal((await invoke(handler, bgReq).done).status, 200);

  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(captured[0].interactionId, uuidV4);
  assert.equal(captured[1].interactionId, captured[0].interactionId, "tool continuation reuses Turn 1 X-Interaction-Id");
  assert.equal(captured[2].interactionId, captured[0].interactionId, "bound compaction reuses Turn 1 X-Interaction-Id");
  assert.match(captured[3].interactionId, uuidV4);
  assert.notEqual(captured[3].interactionId, captured[0].interactionId, "new user turn rotates X-Interaction-Id");

  // r5 triggered: primary 400 (has fallback turn ID), internal summary chunk call (undefined), final native rewrite (same fallback turn ID).
  const fallbackSlice = captured.slice(4, captured.length - 2);
  assert.ok(fallbackSlice.length >= 3, `expected compaction fallback sequence, got ${fallbackSlice.length}`);
  assert.match(fallbackSlice[0].interactionId, uuidV4);
  assert.equal(fallbackSlice[1].interactionId, undefined, "internal chunk summarizer omits X-Interaction-Id");
  assert.equal(fallbackSlice.at(-1).interactionId, fallbackSlice[0].interactionId);

  const [titleCall, bgCall] = captured.slice(-2);
  assert.equal(titleCall.interactionId, undefined, "title calls omit X-Interaction-Id");
  assert.equal(bgCall.interactionId, undefined, "unassigned background calls omit X-Interaction-Id");

  // Code Assist agent turn and bound summarization on the same cascade share X-Interaction-Id.
  const caCaptured = [];
  const ca = fixture({
    resolveCompactionSource: () => ({ source: "github", model: alias, background: false }),
    client: {
      async chatCompletions(_value, options) {
        options.onUpstreamStart?.();
        caCaptured.push(options.interactionId);
        return sse();
      },
    },
  });
  const caTurn = {
    model: alias,
    requestType: "agent",
    request: {
      labels: { root_cascade_id: "cascade-shared-affinity" },
      contents: [{ role: "user", parts: [{ text: "<USER_REQUEST>\ncheck build\n</USER_REQUEST>" }] }],
    },
  };
  assert.equal((await invoke(ca.handler, caTurn).done).status, 200);
  const caCompact = {
    ...caTurn,
    requestType: "summarization",
    request: {
      labels: { root_cascade_id: "cascade-shared-affinity" },
      contents: [
        ...caTurn.request.contents,
        { role: "model", parts: [{ text: "working on it" }] },
        { role: "user", parts: [{ text: "Summarize progress." }] },
      ],
    },
  };
  assert.equal((await invoke(ca.handler, caCompact).done).status, 200);
  assert.match(caCaptured[0], uuidV4);
  assert.equal(caCaptured[1], caCaptured[0], "bound Code Assist summarization reuses agent turn X-Interaction-Id");
});

test("Google-mode compaction destroys the SSE stream on mid-stream or zero-output upstream reset instead of ending 200 cleanly", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-google-compact-reset-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  let mode = "tool";
  const sent = [];
  const f = fixture({
    continuationStore: store,
    continuationOwner: () => "owner",
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => alias,
    resolveCompactionSource: () => ({ source: "github", model: alias }),
    client: {
      async chatCompletions(value, options) {
        await options.onUpstreamStart();
        sent.push(value);
        if (mode === "tool") {
          return new Response(
            "data: " + JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{ index: 0, id: "call_compact_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }],
                },
                finish_reason: "tool_calls",
              }],
            }) + "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (mode === "partial_reset" || mode === "zero_reset") {
          let emitted = mode === "zero_reset";
          const stream = new ReadableStream({
            pull(controller) {
              if (!emitted) {
                emitted = true;
                controller.enqueue(Buffer.from("data: " + JSON.stringify({
                  choices: [{ delta: { content: "truncated compaction summary" } }],
                }) + "\n\n"));
                return;
              }
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        return sse(mode === "compact_ok" ? "complete compaction summary" : "continued after compaction");
      },
    },
  });
  const tools = [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }];
  const baseContents = [{ role: "user", parts: [{ text: "inspect a.txt" }] }];
  const turn1 = await invoke(f.handler, {
    model: alias,
    requestType: "agent",
    request: { labels: { root_cascade_id: "google-compact-reset" }, contents: baseContents, tools },
  }).done;
  assert.equal(turn1.status, 200, turn1.text);
  const issued = turn1.text.split("\n").filter(line => line.startsWith("data: "))
    .flatMap(line => JSON.parse(line.slice(6)).response?.candidates?.[0]?.content?.parts || [])
    .find(part => part.functionCall)?.functionCall;
  assert.ok(issued?.id);

  const compactReq = {
    model: alias,
    requestType: "checkpoint",
    request: {
      labels: { root_cascade_id: "google-compact-reset" },
      contents: [
        ...baseContents,
        { role: "model", parts: [{ functionCall: issued }] },
        { role: "user", parts: [{ functionResponse: { id: issued.id, name: issued.name, response: { output: "file-data" } } }] },
        { role: "user", parts: [{ text: "Summarize the conversation." }] },
      ],
    },
  };

  mode = "partial_reset";
  const cutPartial = await invoke(f.handler, compactReq).done;
  assert.equal(cutPartial.status, 200);
  assert.match(cutPartial.text, /truncated compaction summary/);
  assert.equal(cutPartial.res.destroyed, true);
  assert.equal(cutPartial.res.writableEnded, false);
  assert.doesNotMatch(cutPartial.text, /"finishReason"|"error"|<!--ccdx-pending:/);

  mode = "zero_reset";
  const cutZero = await invoke(f.handler, compactReq).done;
  assert.equal(cutZero.status, 200);
  assert.equal(cutZero.res.destroyed, true);
  assert.equal(cutZero.res.writableEnded, false);
  assert.doesNotMatch(cutZero.text, /"finishReason"|"error"|<!--ccdx-pending:/);

  mode = "compact_ok";
  const completedCompact = await invoke(f.handler, compactReq).done;
  assert.equal(completedCompact.status, 200, completedCompact.text);
  assert.equal(completedCompact.res.destroyed, false);
  assert.equal(completedCompact.res.writableEnded, true);
  const markerMatch = completedCompact.text.match(/<!--ccdx-pending:[a-f0-9]+-->/);
  assert.ok(markerMatch, completedCompact.text);

  mode = "continue";
  const resumed = await invoke(f.handler, {
    model: alias,
    requestType: "agent",
    request: {
      labels: { root_cascade_id: "google-compact-reset" },
      contents: [{ role: "user", parts: [{ text: "complete compaction summary\n" + markerMatch[0] }] }],
      tools,
    },
  }).done;
  assert.equal(resumed.status, 200, resumed.text);
  assert.match(resumed.text, /continued after compaction/);
  assert.equal(sent.at(-1).messages.some(message => message.role === "tool" && message.content.includes("file-data")), true);
});

test("native Google SSE destroys the stream after partial output on error frame, missing terminal result, truncated tail, or socket reset", async () => {
  const partialFrame = 'data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"content":{"parts":[{"text":"partial native text"}]}}]}}\n\n';
  const errorFrame = 'data: {"error":{"code":503,"message":"fixture failure"}}\n\n';
  const finishFrame = 'data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2},"candidates":[{"finishReason":"STOP"}]}}\n\n';
  const cases = [
    {
      name: "socket_reset",
      stream: () => {
        let emitted = false;
        return new ReadableStream({
          pull(controller) {
            if (!emitted) {
              emitted = true;
              controller.enqueue(Buffer.from(partialFrame));
              return;
            }
            controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
          },
        });
      },
      expectedOrigin: "transport",
    },
    {
      name: "error_frame_eof",
      stream: () => new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(partialFrame));
          controller.enqueue(Buffer.from(errorFrame));
          controller.close();
        },
      }),
      expectedOrigin: "upstream_event",
    },
    {
      name: "missing_terminal_eof",
      stream: () => new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(partialFrame));
          controller.close();
        },
      }),
      expectedOrigin: "upstream_event",
    },
    {
      name: "truncated_tail_eof",
      stream: () => new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(partialFrame));
          controller.enqueue(Buffer.from('data: {"response":{"candidates":[{"content":{"parts":[{"text":"cut'));
          controller.close();
        },
      }),
      expectedOrigin: "upstream_event",
    },
  ];

  for (const scenario of cases) {
    let confirmed = 0;
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const tracker = metrics.begin("antigravity", { requestId: `native-${scenario.name}`, application: "gemini_app" });
    const f = fixture({
      prepareConversationBinding: () => () => { confirmed++; },
      fetchGoogle: async () => new Response(scenario.stream(), { headers: { "content-type": "text/event-stream" } }),
    });
    const result = await runWithRequestContext(
      { requestId: `native-${scenario.name}`, streamPerformance: tracker },
      () => invoke(f.handler, body("gemini-native")).done,
    );
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200, scenario.name);
    assert.match(result.text, /partial native text/, scenario.name);
    assert.equal(result.res.destroyed, true, scenario.name);
    assert.equal(result.res.writableEnded, false, scenario.name);
    assert.equal(confirmed, 0, scenario.name);
    assert.equal(f.handler.snapshot().failed, 1, scenario.name);
    assert.equal(f.records.length, 1, scenario.name);
    assert.equal(f.records[0].outcome, "failed", scenario.name);
    assert.equal(f.records[0].partial, true, scenario.name);
    const row = metrics.snapshot().recent_requests[0];
    assert.equal(row.outcome, "failed", scenario.name);
    assert.equal(row.origin, scenario.expectedOrigin, scenario.name);
  }

  let confirmedOk = 0;
  const okFixture = fixture({
    prepareConversationBinding: () => () => { confirmedOk++; },
    fetchGoogle: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(partialFrame));
        controller.enqueue(Buffer.from(finishFrame));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  const completed = await invoke(okFixture.handler, body("gemini-native")).done;
  assert.equal(completed.status, 200);
  assert.equal(completed.res.destroyed, false);
  assert.equal(completed.res.writableEnded, true);
  assert.equal(confirmedOk, 1);
  assert.equal(okFixture.handler.snapshot().failed, 0);
  assert.equal(okFixture.records[0].outcome, "completed");
});

test("native Google SSE requires a terminal result for every requested candidate", async () => {
  const twoCandidateBody = () => {
    const payload = body("gemini-native");
    payload.request.generationConfig = { candidateCount: 2 };
    return payload;
  };
  const cand0Stop = 'data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"index":0,"content":{"parts":[{"text":"candidate zero"}]},"finishReason":"STOP"}]}}\n\n';
  const cand0MaxTokens = 'data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":1},"candidates":[{"index":0,"content":{"parts":[{"text":"candidate zero"}]},"finishReason":"MAX_TOKENS"}]}}\n\n';
  const cand1Partial = 'data: {"response":{"candidates":[{"index":1,"content":{"parts":[{"text":"candidate one partial"}]}}]}}\n\n';
  const cand1Stop = 'data: {"response":{"candidates":[{"index":1,"content":{"parts":[{"text":"candidate one done"}]},"finishReason":"STOP"}]}}\n\n';
  const usageTrailer = 'data: {"response":{"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":3}}}\n\n';

  const incompleteCases = [
    { name: "second_candidate_partial_without_finish", frames: [cand0Stop, cand1Partial] },
    { name: "second_candidate_missing_before_eof", frames: [cand0Stop] },
  ];
  for (const scenario of incompleteCases) {
    let confirmed = 0;
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const tracker = metrics.begin("antigravity", { requestId: `native-mc-${scenario.name}`, application: "gemini_app" });
    const f = fixture({
      prepareConversationBinding: () => () => { confirmed++; },
      fetchGoogle: async () => new Response(new ReadableStream({
        start(controller) {
          for (const frame of scenario.frames) controller.enqueue(Buffer.from(frame));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    });
    const result = await runWithRequestContext(
      { requestId: `native-mc-${scenario.name}`, streamPerformance: tracker },
      () => invoke(f.handler, twoCandidateBody()).done,
    );
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200, scenario.name);
    assert.equal(result.res.destroyed, true, scenario.name);
    assert.equal(result.res.writableEnded, false, scenario.name);
    assert.equal(confirmed, 0, scenario.name);
    assert.equal(f.handler.snapshot().failed, 1, scenario.name);
    assert.equal(f.records[0].outcome, "failed", scenario.name);
    const row = metrics.snapshot().recent_requests[0];
    assert.equal(row.outcome, "failed", scenario.name);
    assert.equal(row.origin, "upstream_event", scenario.name);
  }

  for (const [name, frames, expectedOutcome, expectedConfirmed] of [
    ["all_stop_with_usage_trailer", [cand0Stop, cand1Partial, cand1Stop, usageTrailer], "completed", 1],
    ["mixed_max_tokens_and_stop", [cand0MaxTokens, cand1Stop], "incomplete", 0],
  ]) {
    let confirmed = 0;
    const f = fixture({
      prepareConversationBinding: () => () => { confirmed++; },
      fetchGoogle: async () => new Response(new ReadableStream({
        start(controller) {
          for (const frame of frames) controller.enqueue(Buffer.from(frame));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    });
    const result = await invoke(f.handler, twoCandidateBody()).done;
    assert.equal(result.status, 200, name);
    assert.equal(result.res.destroyed, false, name);
    assert.equal(result.res.writableEnded, true, name);
    assert.equal(confirmed, expectedConfirmed, name);
    assert.equal(f.handler.snapshot().failed, 0, name);
    assert.equal(f.records[0].outcome, expectedOutcome, name);
  }

  let customConfirmed = 0;
  const customSource = {
    source: "api_fixture",
    model: "fixture-native",
    transport: {
      profileId: () => "native-owner",
      client: {
        async gemini(_body, options) {
          options.onUpstreamStart();
          return nativeEventStream(
            geminiFrame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "c0" }] }, finishReason: "STOP" }] })
            + geminiFrame({ candidates: [{ index: 1, content: { role: "model", parts: [{ text: "c1 partial" }] } }] }),
          );
        },
      },
    },
  };
  const customFixture = fixture({
    resolveNativeModel: () => customSource,
    prepareConversationBinding: () => () => { customConfirmed++; },
  });
  const customPayload = body("ccdx-gemini-api_fixture-native");
  customPayload.request.generationConfig = { candidateCount: 2 };
  const customResult = await invoke(customFixture.handler, customPayload).done;
  assert.equal(customResult.status, 200);
  assert.equal(customResult.res.destroyed, true);
  assert.equal(customResult.res.writableEnded, false);
  assert.equal(customConfirmed, 0);
});

test("zero-output post-headers transport reset allows bounded retries while preserving partial-output and protocol fences", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-zero-retry-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", modelAlias = "ccdx-copilot-gemini-4-carbon-high";
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;

  const makeResetStream = (frames, errorFactory) => {
    let index = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (index < frames.length) {
          controller.enqueue(new TextEncoder().encode(frames[index++]));
          return;
        }
        controller.error(errorFactory());
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };

  for (const mode of ["genai", "chat"]) {
    let calls = 0, behavior = "usage-only-reset";
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { handler } = fixture({
      models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
      continuationStore: store,
      continuationOwner: () => owner,
      sourceProfile: () => "profile",
      guardSource: () => "profile",
      resolveCopilotConversationModel: () => modelAlias,
      client: {
        async chatCompletions(_value, options) {
          await options.onUpstreamStart();
          calls++;
          if (behavior === "usage-only-reset") {
            return makeResetStream(
              [
                'data: {"id":"chatcmpl-info","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
                'data: {"id":"chatcmpl-info","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":0,"total_tokens":12}}\n\n',
              ],
              () => new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }),
            );
          }
          if (behavior === "thinking-reset") {
            return makeResetStream(
              ['data: {"choices":[{"delta":{"reasoning_content":"planning step"}}]}\n\n'],
              () => new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }),
            );
          }
          if (behavior === "buffered-tool-reset") {
            return makeResetStream(
              ['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_buf_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\""}}]}}]}\n\n'],
              () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
            );
          }
          if (behavior === "partial-reset") {
            return makeResetStream(
              ['data: {"choices":[{"delta":{"content":"visible partial output"}}]}\n\n'],
              () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
            );
          }
          if (behavior === "upstream-error-frame") {
            return new Response(
              'data: {"error":{"type":"server_error","message":"Request terminated by policy"}}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          if (behavior === "emit-tool") {
            return new Response(
              `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_retry_${mode}_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          return sse(`recovered-${mode}-${calls}`);
        },
      },
    });
    const gateway = mode === "chat"
      ? { launch: {}, method: "chat-completions" }
      : { launch: {}, method: "streamGenerateContent", model: modelAlias };
    const tools = mode === "chat"
      ? [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }]
      : [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }];
    const build = (sessionId, texts) => mode === "chat"
      ? { model: modelAlias, stream: true, tools, messages: [{ role: "system", content: "sys" }, ...texts.map(text => ({ role: "user", content: text }))] }
      : { sessionId, tools, contents: texts.map(text => ({ role: "user", parts: [{ text }] })) };

    // 1) Informational usage-only reset -> retry #1 (buffered tool reset) -> retry #2 succeeds!
    const t1 = framed(`retry recover ${mode}`, "13:00");
    const req1 = build(`recover-${mode}`, [t1]);
    behavior = "usage-only-reset";
    const tracker1 = metrics.begin("antigravity", { requestId: `zero-retry-${mode}-1`, method: "POST" });
    const attempt1 = await runWithRequestContext(
      { requestId: `zero-retry-${mode}-1`, streamPerformance: tracker1 },
      () => invoke(handler, req1, { gateway }).done,
    );
    tracker1.finish({ statusCode: attempt1.status });
    assert.equal(attempt1.res.destroyed, true, mode);
    assert.equal(attempt1.text, "", `${mode}: informational usage-only reset must deliver no turn state`);
    assert.equal(calls, 1, mode);
    const recent1 = metrics.snapshot().recent_requests.find(row => row.request_id === `zero-retry-${mode}-1`);
    assert.equal(recent1?.context?.zero_delivery_retry_allowed, 1, mode);

    behavior = "buffered-tool-reset";
    const attempt2 = await invoke(handler, req1, { gateway }).done;
    assert.equal(attempt2.res.destroyed, true, mode);
    assert.equal(attempt2.text, "", `${mode}: buffered partial tool call must deliver no turn state`);
    assert.equal(calls, 2, mode);

    behavior = "ok";
    const attempt3 = await invoke(handler, req1, { gateway }).done;
    assert.equal(attempt3.status, 200, `${mode}: ${attempt3.text}`);
    assert.equal(attempt3.res.destroyed, false, mode);
    assert.match(attempt3.text, new RegExp(`recovered-${mode}-3`), mode);
    assert.equal(calls, 3, mode);

    // 2) Exhausting the cap (default 2 retries = 3 total attempts) fences attempt #4 with 409 outcome_unknown.
    const t2 = framed(`retry cap ${mode}`, "13:05");
    const req2 = build(`cap-${mode}`, [t2]);
    behavior = "usage-only-reset";
    for (let i = 0; i < 3; i++) {
      const failed = await invoke(handler, req2, { gateway }).done;
      assert.equal(failed.res.destroyed, true, `${mode} attempt ${i + 1}`);
    }
    assert.equal(calls, 6, mode);
    behavior = "ok";
    const fenced = await invoke(handler, req2, { gateway }).done;
    assert.equal(fenced.status, 409, `${mode}: ${fenced.text}`);
    assert.equal(fenced.res.headers["x-should-retry"], "false", mode);
    assert.match(fenced.text, /previous reply was interrupted|unfinished turn/, mode);
    assert.equal(calls, 6, mode);

    // 3) Reasoning written to the downstream client BEFORE reset fences retry #1 immediately with 409.
    const tThink = framed(`thinking reset ${mode}`, "13:07");
    const reqThink = build(`thinking-reset-${mode}`, [tThink]);
    behavior = "thinking-reset";
    const thinkTracker = metrics.begin("antigravity", { requestId: `thinking-reset-${mode}`, method: "POST" });
    const thinkAttempt = await runWithRequestContext(
      { requestId: `thinking-reset-${mode}`, streamPerformance: thinkTracker },
      () => invoke(handler, reqThink, { gateway }).done,
    );
    thinkTracker.finish({ statusCode: thinkAttempt.status });
    assert.equal(thinkAttempt.res.destroyed, true, mode);
    if (mode === "genai") {
      assert.match(thinkAttempt.text, /"text":"planning step"/, mode);
      assert.match(thinkAttempt.text, /"thought":true/, mode);
    } else {
      assert.match(thinkAttempt.text, /"reasoning_content":"planning step"/, mode);
    }
    const thinkRecent = metrics.snapshot().recent_requests.find(row => row.request_id === `thinking-reset-${mode}`);
    assert.equal(thinkRecent?.context?.zero_delivery_retry_allowed, undefined, mode);
    assert.equal(calls, 7, mode);
    behavior = "ok";
    const thinkRetry = await invoke(handler, reqThink, { gateway }).done;
    assert.equal(thinkRetry.status, 409, `${mode}: ${thinkRetry.text}`);
    assert.equal(thinkRetry.res.headers["x-should-retry"], "false", mode);
    assert.equal(calls, 7, mode);

    // 4) Tool-result turn hitting zero-output reset unwinds tool receipts so retry succeeds cleanly.
    const tTool = framed(`tool turn ${mode}`, "13:10");
    behavior = "emit-tool";
    const issuedReply = await invoke(handler, build(`tool-${mode}`, [tTool]), { gateway }).done;
    assert.equal(issuedReply.status, 200, `${mode}: ${issuedReply.text}`);
    assert.equal(calls, 8, mode);
    const toolId = `call_retry_${mode}_1`;
    const toolResultReq = mode === "chat"
      ? {
        model: modelAlias,
        stream: true,
        tools,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: tTool },
          { role: "assistant", content: null, tool_calls: [{ id: toolId, type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
          { role: "tool", tool_call_id: toolId, content: '{"ok":true}' },
        ],
      }
      : {
        sessionId: `tool-${mode}`,
        tools,
        contents: [
          { role: "user", parts: [{ text: tTool }] },
          { role: "model", parts: [{ functionCall: { id: toolId, name: "read_file", args: { path: "a.txt" } } }] },
          { role: "user", parts: [{ functionResponse: { id: toolId, name: "read_file", response: { ok: true } } }] },
        ],
      };
    behavior = "buffered-tool-reset";
    const toolFail = await invoke(handler, toolResultReq, { gateway }).done;
    assert.equal(toolFail.res.destroyed, true, mode);
    assert.equal(calls, 9, mode);
    behavior = "ok";
    const toolRetry = await invoke(handler, toolResultReq, { gateway }).done;
    assert.equal(toolRetry.status, 200, `${mode}: ${toolRetry.text}`);
    assert.match(toolRetry.text, new RegExp(`recovered-${mode}-10`), mode);
    assert.equal(calls, 10, mode);

    // 5) Partial visible output before reset STILL fences retry #1 immediately with 409.
    const tPartial = framed(`partial reset ${mode}`, "13:15");
    const reqPartial = build(`partial-reset-${mode}`, [tPartial]);
    behavior = "partial-reset";
    const partial = await invoke(handler, reqPartial, { gateway }).done;
    assert.equal(partial.res.destroyed, true, mode);
    assert.match(partial.text, /visible partial output/, mode);
    assert.equal(calls, 11, mode);
    behavior = "ok";
    const partialRetry = await invoke(handler, reqPartial, { gateway }).done;
    assert.equal(partialRetry.status, 409, `${mode}: ${partialRetry.text}`);
    assert.equal(partialRetry.res.headers["x-should-retry"], "false", mode);
    assert.equal(calls, 11, mode);

    // 6) Upstream JSON error frame mentioning "terminated" is NOT treated as a transport reset.
    const tErrFrame = framed(`error frame ${mode}`, "13:20");
    const reqErrFrame = build(`errframe-${mode}`, [tErrFrame]);
    behavior = "upstream-error-frame";
    const errFrame = await invoke(handler, reqErrFrame, { gateway }).done;
    assert.equal(errFrame.res.destroyed, true, mode);
    assert.equal(calls, 12, mode);
    behavior = "ok";
    const errFrameRetry = await invoke(handler, reqErrFrame, { gateway }).done;
    assert.equal(errFrameRetry.status, 409, `${mode}: ${errFrameRetry.text}`);
    assert.equal(calls, 12, mode);
  }

  // 6) zeroDeliveryRetries: 0 disables retries immediately.
  let strictCalls = 0;
  const { handler: strictHandler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store,
    continuationOwner: () => owner,
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => modelAlias,
    zeroDeliveryRetries: 0,
    client: {
      async chatCompletions(_value, options) {
        await options.onUpstreamStart();
        strictCalls++;
        if (strictCalls === 1) {
          return makeResetStream([], () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        }
        return sse("should not run");
      },
    },
  });
  const strictGateway = { launch: {}, method: "streamGenerateContent", model: modelAlias };
  const strictReq = { sessionId: "strict-zero-retry", contents: [{ role: "user", parts: [{ text: framed("strict", "13:25") }] }] };
  const strictFirst = await invoke(strictHandler, strictReq, { gateway: strictGateway }).done;
  assert.equal(strictFirst.res.destroyed, true);
  assert.equal(strictCalls, 1);
  const strictSecond = await invoke(strictHandler, strictReq, { gateway: strictGateway }).done;
  assert.equal(strictSecond.status, 409, strictSecond.text);
  assert.equal(strictSecond.res.headers["x-should-retry"], "false");
  assert.equal(strictCalls, 1);
});

test("Google sign-in mode pre-header failures, upstream 5xx, and zero-output timeouts signal noRetry and preserve transport conflicts", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-google-preheader-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;
  const tools = [{ functionDeclarations: [{ name: "lookup", parameters: { type: "OBJECT", properties: {} } }] }];
  let calls = 0, behavior = "econnreset", lastWire = null;
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store,
    continuationOwner: () => "owner",
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => alias,
    upstreamTimeoutMs: 30,
    streamIdleTimeoutMs: 30,
    client: {
      async chatCompletions(wire, options) {
        await options.onUpstreamStart();
        calls++;
        lastWire = wire;
        if (behavior === "econnreset") {
          throw Object.assign(new Error("API transport failed"), { code: "ECONNRESET" });
        }
        if (behavior === "preheader-timeout") {
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
        }
        if (behavior === "upstream-503") {
          return new Response("service unavailable", { status: 503, headers: { "retry-after": "5" } });
        }
        if (behavior === "upstream-429") {
          return new Response("rate limited", { status: 429, headers: { "retry-after": "7" } });
        }
        if (behavior === "zero-output-timeout") {
          return new Response(new ReadableStream({
            start(controller) {
              options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
            },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        return sse("google mode recovered");
      },
    },
  });
  const googleReq = (rootId, texts) => ({
    model: alias,
    requestType: "agent",
    request: {
      labels: { root_cascade_id: rootId },
      tools,
      contents: texts.map(text => ({ role: "user", parts: [{ text }] })),
    },
  });

  // 1) Google-mode streamGenerateContent pre-header ECONNRESET -> 502 with x-should-retry: false;
  //    exact, synthetic, and repackaged retries all report 409 header_timeout without redispatching;
  //    a new framed message recovers automatically with tools intact.
  const t1 = framed("continue thread", "09:07");
  const first = await invoke(handler, googleReq("google-econnreset", [t1])).done;
  assert.equal(first.status, 502, first.text);
  assert.equal(first.res.headers["x-should-retry"], "false");
  assert.equal(calls, 1);

  behavior = "ok";
  for (const retryTexts of [
    [t1],
    [t1, "The generation failed. Try again."],
    [`${t1}\n\n<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>`],
  ]) {
    const retry = await invoke(handler, googleReq("google-econnreset", retryTexts)).done;
    assert.equal(retry.status, 409, retry.text);
    assert.equal(retry.res.headers["x-should-retry"], "false");
    assert.match(retry.text, /connection to the source dropped before response headers arrived/);
    assert.equal(calls, 1);
  }

  const recovered = await invoke(handler, googleReq("google-econnreset", [t1, "The generation failed. Try again.", framed("carry on", "09:08")])).done;
  assert.equal(recovered.status, 200, recovered.text);
  assert.match(recovered.text, /google mode recovered/);
  assert.ok(Array.isArray(lastWire?.tools) && lastWire.tools.length === 1);
  assert.equal(calls, 2);

  // 2) Google-mode non-streaming generateContent pre-header upstream_timeout -> 504 with x-should-retry: false,
  //    then 409 header_timeout ("timed out before the source responded").
  behavior = "preheader-timeout";
  const t2 = framed("json turn", "09:10");
  const timedOut = await bounded(invoke(handler, googleReq("google-json-timeout", [t2]), { url: "/antigravity/v1internal:generateContent" }).done);
  assert.equal(timedOut.status, 504, timedOut.text);
  assert.equal(timedOut.res.headers["x-should-retry"], "false");
  assert.equal(calls, 3);

  behavior = "ok";
  const timeoutRetry = await invoke(handler, googleReq("google-json-timeout", [t2]), { url: "/antigravity/v1internal:generateContent" }).done;
  assert.equal(timeoutRetry.status, 409, timeoutRetry.text);
  assert.equal(timeoutRetry.res.headers["x-should-retry"], "false");
  assert.match(timeoutRetry.text, /timed out before the source responded/);
  assert.equal(calls, 3);

  // 3) Fenced upstream HTTP 503 sends x-should-retry: false and strips Retry-After;
  //    headersReceived() clears awaitingHeaders so a retry reports outcome_unknown (not header_timeout).
  behavior = "upstream-503";
  const t3 = framed("upstream 503", "09:15");
  const err503 = await invoke(handler, googleReq("google-503", [t3])).done;
  assert.equal(err503.status, 503, err503.text);
  assert.equal(err503.res.headers["x-should-retry"], "false");
  assert.equal(Object.hasOwn(err503.res.headers, "Retry-After"), false);
  assert.equal(calls, 4);

  behavior = "ok";
  const retry503 = await invoke(handler, googleReq("google-503", [t3])).done;
  assert.equal(retry503.status, 409, retry503.text);
  assert.equal(retry503.res.headers["x-should-retry"], "false");
  assert.match(retry503.text, /previous reply was interrupted/);
  assert.equal(calls, 4);

  // 4) Unwound source rejection (HTTP 429) keeps Retry-After and omits x-should-retry: false.
  behavior = "upstream-429";
  const t4 = framed("upstream 429", "09:20");
  const err429 = await invoke(handler, googleReq("google-429", [t4])).done;
  assert.equal(err429.status, 429, err429.text);
  assert.equal(err429.res.headers["Retry-After"], "7");
  assert.equal(Object.hasOwn(err429.res.headers, "x-should-retry"), false);
  assert.equal(calls, 5);

  // 5) Google-mode zero-output post-headers stream_idle_timeout records reply_not_delivered.
  behavior = "zero-output-timeout";
  const t5 = framed("zero output", "09:25");
  const zeroOut = await bounded(invoke(handler, googleReq("google-zero-output", [t5])).done);
  assert.match(zeroOut.text, /"code":504/);
  assert.equal(calls, 6);

  behavior = "ok";
  for (const retryTexts of [[t5], [t5, "The generation failed. Try again."]]) {
    const retry = await invoke(handler, googleReq("google-zero-output", retryTexts)).done;
    assert.equal(retry.status, 409, retry.text);
    assert.equal(retry.res.headers["x-should-retry"], "false");
    assert.match(retry.text, /could not confirm delivery/);
    assert.equal(calls, 6);
  }

  // 6) Native Gemini gateway upstream HTTP 503 with live continuation fence also sets x-should-retry: false and strips Retry-After.
  const { handler: nativeHandler, gateway: nativeGateway } = nativeGatewayFixture(t, async (_input, options) => {
    options.onUpstreamStart();
    return new Response("unavailable", { status: 503, headers: { "retry-after": "5" } });
  });
  const native503 = await invoke(nativeHandler, nativeInput("native-503"), { gateway: nativeGateway }).done;
  assert.equal(native503.status, 503, native503.text);
  assert.equal(native503.res.headers["x-should-retry"], "false");
  assert.equal(Object.hasOwn(native503.res.headers, "Retry-After"), false);
});

test("thinking-only empty Chat replies unwind for bounded retries and recover if SYSTEM_MESSAGE appends after retry exhaustion", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-agy-empty-sysmsg-"));
  const store = createAntigravityContinuationStore({ home, env: {} });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const owner = "owner", modelAlias = "ccdx-copilot-gemini-4-carbon-high";
  const framed = (text, time) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n\n<ADDITIONAL_METADATA>\nCurrent local time: ${time}\n</ADDITIONAL_METADATA>`;
  const tools = [{ functionDeclarations: [{ name: "run_command", parameters: { type: "OBJECT", properties: {} } }] }];
  const thinkingOnlySse = () => new Response(
    'data: {"id":"chatcmpl-empty","choices":[{"index":0,"delta":{"reasoning_content":"Waiting for task-501 to finish."}}]}\n\n'
    + 'data: {"id":"chatcmpl-empty","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":78,"completion_tokens_details":{"reasoning_tokens":51}}}\n\n'
    + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

  let calls = 0, behavior = "ok", lastWire = null;
  const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const { handler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store,
    continuationOwner: () => owner,
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => modelAlias,
    client: {
      async chatCompletions(wire, options) {
        await options.onUpstreamStart();
        calls++;
        lastWire = wire;
        if (behavior === "emit-tool") {
          return new Response(
            `data: {"id":"chatcmpl-tool","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_bg_handler_${calls}","type":"function","function":{"name":"run_command","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        if (behavior === "thinking-only") return thinkingOnlySse();
        if (behavior === "thinking-only-json") {
          return Response.json({
            id: "chatcmpl-empty-json",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null, reasoning_content: "Only thinking." } }],
            usage: { prompt_tokens: 50, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 18 } },
          });
        }
        if (behavior === "ok-json") {
          return Response.json({
            id: "chatcmpl-ok-json",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `json-ok-${calls}` } }],
            usage: { prompt_tokens: 50, completion_tokens: 10 },
          });
        }
        return sse(`recovered-${calls}`);
      },
    },
  });

  const gateway = { launch: {}, method: "streamGenerateContent", model: modelAlias };

  // 1) Tool-result turn hitting thinking-only empty reply unwinds receipts so Antigravity's auto-retry succeeds.
  behavior = "emit-tool";
  const u1 = framed("run bg task", "09:58");
  const issued = await invoke(handler, { sessionId: "empty-retry-ok", tools, contents: [{ role: "user", parts: [{ text: u1 }] }] }, { gateway }).done;
  assert.equal(issued.status, 200, issued.text);
  const callId1 = `call_bg_handler_${calls}`;
  const bgOutput = "Tool is running as a background task with task id: task-1\n";
  const toolReq1 = {
    sessionId: "empty-retry-ok",
    tools,
    contents: [
      { role: "user", parts: [{ text: u1 }] },
      { role: "model", parts: [{ functionCall: { id: callId1, name: "run_command", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: callId1, name: "run_command", response: { output: bgOutput } } }] },
    ],
  };
  behavior = "thinking-only";
  const tracker1 = metrics.begin("antigravity", { requestId: "empty-try-1", method: "POST" });
  const fail1 = await runWithRequestContext(
    { requestId: "empty-try-1", streamPerformance: tracker1 },
    () => invoke(handler, toolReq1, { gateway }).done,
  );
  tracker1.finish({ statusCode: fail1.status });
  assert.equal(fail1.res.destroyed, true);
  assert.equal(metrics.snapshot().recent_requests.at(-1)?.context?.zero_delivery_retry_allowed, 1);

  behavior = "ok";
  const retry1 = await invoke(handler, toolReq1, { gateway }).done;
  assert.equal(retry1.status, 200, retry1.text);
  assert.match(retry1.text, /recovered-3/);

  // 2) Exhausting retry cap (default 2 -> 3 failed attempts) fences retry #4 with 409,
  //    then appending <SYSTEM_MESSAGE> onto the trailing functionResponse still recovers on a new user turn.
  behavior = "emit-tool";
  const u2 = framed("run bg task 2", "09:59");
  const issued2 = await invoke(handler, { sessionId: "empty-exhaust-sysmsg", tools, contents: [{ role: "user", parts: [{ text: u2 }] }] }, { gateway }).done;
  assert.equal(issued2.status, 200, issued2.text);
  const callId2 = `call_bg_handler_${calls}`;
  const bgOutput2 = "Tool is running as a background task with task id: task-501\nLog output:\nok\r\n";
  const baseContents = [
    { role: "user", parts: [{ text: u2 }] },
    { role: "model", parts: [{ functionCall: { id: callId2, name: "run_command", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: callId2, name: "run_command", response: { output: bgOutput2 } } }] },
  ];
  behavior = "thinking-only";
  for (let i = 0; i < 3; i++) {
    const failed = await invoke(handler, { sessionId: "empty-exhaust-sysmsg", tools, contents: baseContents }, { gateway }).done;
    assert.equal(failed.res.destroyed, true, `attempt ${i + 1}`);
  }
  const callsAfterExhaust = calls;
  behavior = "ok";
  const fenced = await invoke(handler, { sessionId: "empty-exhaust-sysmsg", tools, contents: baseContents }, { gateway }).done;
  assert.equal(fenced.status, 409, fenced.text);
  assert.equal(fenced.res.headers["x-should-retry"], "false");
  assert.equal(calls, callsAfterExhaust);

  const sysMsg = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nTask id \"task-501\" finished with result: exit code 1\n</SYSTEM_MESSAGE>";
  const mutatedTurn = {
    role: "user",
    parts: [{ functionResponse: { id: callId2, name: "run_command", response: { output: `${bgOutput2}\n\n${sysMsg}` } } }],
  };
  const userFollowUp = { role: "user", parts: [{ text: framed("这是怎么了", "10:05") }] };
  const recovered = await invoke(handler, {
    sessionId: "empty-exhaust-sysmsg",
    tools,
    contents: [baseContents[0], baseContents[1], mutatedTurn, userFollowUp],
  }, { gateway }).done;
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(calls, callsAfterExhaust + 1);
  assert.equal(JSON.parse(lastWire.messages.find(m => m.role === "tool").content).output, bgOutput2);
  assert.ok(lastWire.messages.some(m => m.role === "user" && m.content === sysMsg));

  // Subsequent turn after recovery succeeds cleanly too.
  const nextTurn = await invoke(handler, {
    sessionId: "empty-exhaust-sysmsg",
    tools,
    contents: [
      baseContents[0],
      baseContents[1],
      mutatedTurn,
      userFollowUp,
      { role: "model", parts: [{ text: `recovered-${calls}` }] },
      { role: "user", parts: [{ text: framed("继续", "10:06") }] },
    ],
  }, { gateway }).done;
  assert.equal(nextTurn.status, 200, nextTurn.text);

  // 3) Non-streaming JSON thinking-only reply also unwinds for bounded retry.
  const jsonGateway = { launch: {}, method: "generateContent", model: modelAlias };
  const jsonReq = { sessionId: "empty-json-retry", contents: [{ role: "user", parts: [{ text: framed("json turn", "10:10") }] }] };
  behavior = "thinking-only-json";
  const jsonFail = await invoke(handler, jsonReq, { gateway: jsonGateway }).done;
  assert.equal(jsonFail.status, 502, jsonFail.text);
  assert.equal(jsonFail.res.headers["x-should-retry"], undefined);
  behavior = "ok-json";
  const jsonRetry = await invoke(handler, jsonReq, { gateway: jsonGateway }).done;
  assert.equal(jsonRetry.status, 200, jsonRetry.text);
  assert.match(jsonRetry.text, /json-ok-/);

  // 4) zeroDeliveryRetries: 0 disables thinking-only empty reply retry immediately.
  let strictCalls = 0;
  const { handler: strictHandler } = fixture({
    models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
    continuationStore: store,
    continuationOwner: () => owner,
    sourceProfile: () => "profile",
    guardSource: () => "profile",
    resolveCopilotConversationModel: () => modelAlias,
    zeroDeliveryRetries: 0,
    client: {
      async chatCompletions(_wire, options) {
        await options.onUpstreamStart();
        strictCalls++;
        return strictCalls === 1 ? thinkingOnlySse() : sse("should not run");
      },
    },
  });
  const strictReq = { sessionId: "strict-empty-reply", contents: [{ role: "user", parts: [{ text: framed("strict empty", "10:12") }] }] };
  const strictFail = await invoke(strictHandler, strictReq, { gateway }).done;
  assert.equal(strictFail.res.destroyed, true);
  assert.equal(strictCalls, 1);
  const strictRetry = await invoke(strictHandler, strictReq, { gateway }).done;
  assert.equal(strictRetry.status, 409, strictRetry.text);
  assert.equal(strictRetry.res.headers["x-should-retry"], "false");
  assert.equal(strictCalls, 1);

  // 5) Premature stream EOF after reasoning + usage (missing finish_reason / [DONE]) keeps the 409 fence.
  const usageChunk = 'data: {"id":"chatcmpl-trunc","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":78,"completion_tokens_details":{"reasoning_tokens":51}}}\n\n';
  const thoughtChunk = 'data: {"id":"chatcmpl-trunc","choices":[{"index":0,"delta":{"reasoning_content":"Thinking before abrupt EOF."}}]}\n\n';
  const stopWithoutDone = 'data: {"id":"chatcmpl-trunc","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":78,"completion_tokens_details":{"reasoning_tokens":51}}}\n\n';
  const truncatedCases = [
    ["missing-both", thoughtChunk + usageChunk],
    ["missing-finish", thoughtChunk + usageChunk + "data: [DONE]\n\n"],
    ["missing-done", thoughtChunk + stopWithoutDone],
  ];
  for (const [label, wire] of truncatedCases) {
    let truncCalls = 0;
    const { handler: truncHandler } = fixture({
      models: () => ({ data: [{ ...catalog.data[0], id: "gemini-4-carbon" }] }),
      continuationStore: store,
      continuationOwner: () => owner,
      sourceProfile: () => "profile",
      guardSource: () => "profile",
      resolveCopilotConversationModel: () => modelAlias,
      client: {
        async chatCompletions(_wire, options) {
          await options.onUpstreamStart();
          truncCalls++;
          return truncCalls === 1
            ? new Response(wire, { status: 200, headers: { "content-type": "text/event-stream" } })
            : sse("should never replay");
        },
      },
    });
    const req = { sessionId: `truncated-reasoning-${label}`, contents: [{ role: "user", parts: [{ text: framed(`truncated ${label}`, "10:15") }] }] };
    const first = await invoke(truncHandler, req, { gateway }).done;
    assert.equal(first.res.destroyed, true, label);
    assert.match(first.text, /Thinking before abrupt EOF/, label);
    assert.equal(truncCalls, 1, label);
    const sameTurnRetry = await invoke(truncHandler, req, { gateway }).done;
    assert.equal(sameTurnRetry.status, 409, `${label}: ${sameTurnRetry.text}`);
    assert.equal(sameTurnRetry.res.headers["x-should-retry"], "false", label);
    assert.equal(truncCalls, 1, label);
  }
});

test("grouped Antigravity requests normalize EXTRA_HIGH to xhigh and treat THINKING_LEVEL_UNSPECIFIED as default", async () => {
  const hydrogen = {
    ...catalog.data[0],
    id: "gemini-4-hydrogen",
    capabilities: { ...catalog.data[0].capabilities, supports: { vision: true, reasoning_effort: ["low", "medium", "high", "xhigh"] } },
  };
  const parent = "ccdx-copilot-gemini-4-hydrogen";
  const native = {
    models: { native: { model: "NATIVE" }, "native-low": { model: "NATIVE_LOW" }, "native-high": { model: "NATIVE_HIGH" } },
    groupedModels: {
      native: {
        displayName: "Native",
        defaultThinkingSuffix: "low",
        supportedThinkingLevels: [
          { thinkingSuffix: "low", thinkingDisplayName: "Low" },
          { thinkingSuffix: "high", thinkingDisplayName: "High" },
        ],
      },
    },
    defaultAgentModelId: "native",
    agentModelSorts: [{ groups: [{ modelIds: ["native"] }] }],
  };
  const f = fixture({
    models: () => ({ data: [...catalog.data, hydrogen] }),
    defaultModel: () => `${parent}-medium`,
    fetchGoogle: async () => Response.json(native),
  });
  assert.equal((await invoke(f.handler, {}, { url: "/antigravity/v1internal:fetchAvailableModels" }).done).status, 200);

  const extraHigh = body(parent);
  extraHigh.request.generationConfig.thinkingConfig.thinkingLevel = "EXTRA_HIGH";
  assert.equal((await invoke(f.handler, extraHigh).done).status, 200);
  assert.equal(f.copilot[0].value.model, "gemini-4-hydrogen");
  assert.equal(f.copilot[0].value.reasoning_effort, "xhigh");

  const unspecified = body(parent);
  unspecified.request.generationConfig.thinkingConfig.thinkingLevel = "THINKING_LEVEL_UNSPECIFIED";
  assert.equal((await invoke(f.handler, unspecified).done).status, 200);
  assert.equal(f.copilot[1].value.model, "gemini-4-hydrogen");
  assert.equal(f.copilot[1].value.reasoning_effort, "medium");

  const emptyLevel = body(parent);
  emptyLevel.request.generationConfig.thinkingConfig.thinkingLevel = "";
  assert.equal((await invoke(f.handler, emptyLevel).done).status, 400);
});

test("googleStreamErrorEvent extracts bounded safe diagnostics and observer detects wrapped rawTail errors", () => {
  assert.equal(googleStreamErrorEvent(null), null);
  assert.equal(googleStreamErrorEvent([]), null);
  assert.equal(googleStreamErrorEvent({ candidates: [{ finishReason: "STOP" }] }), null);
  assert.equal(googleStreamErrorEvent({ error: null }), null);
  assert.equal(googleStreamErrorEvent({ error: [] }), null);
  assert.equal(googleStreamErrorEvent({ error: "   " }), null);

  assert.deepEqual(
    googleStreamErrorEvent({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for model" } }),
    { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for model" },
  );
  assert.deepEqual(
    googleStreamErrorEvent({ response: { error: { code: 503, status: "UNAVAILABLE", message: "Backend busy" } } }),
    { code: 503, status: "UNAVAILABLE", message: "Backend busy" },
  );
  assert.deepEqual(
    googleStreamErrorEvent({ error: { code: 8, status: "RESOURCE_EXHAUSTED", message: "Rate limit" } }),
    { code: 8, status: "RESOURCE_EXHAUSTED", message: "Rate limit" },
  );

  for (const invalidCode of [0, 200, -1, 9999, 429.5, "429"]) {
    assert.equal(googleStreamErrorEvent({ error: { code: invalidCode, status: "UNAVAILABLE" } }).code, undefined, String(invalidCode));
  }
  for (const invalidStatus of ["Bearer sk-secret", "ghp_1234567890", "A".repeat(100), "has spaces", "非ASCII"]) {
    assert.equal(googleStreamErrorEvent({ error: { code: 429, status: invalidStatus } }).status, undefined, invalidStatus);
  }

  const redacted = googleStreamErrorEvent({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "\x1b[31mDenied\x1b[0m Bearer sk-live-secret-token12345 api_key=abc123 用户隐私 prompt: private user input",
    },
  });
  assert.equal(redacted.code, 429);
  assert.equal(redacted.status, "RESOURCE_EXHAUSTED");
  assert.doesNotMatch(redacted.message, /sk-live-secret|abc123|用户隐私|private user input|\x1b/);
  assert.match(redacted.message, /^[\x20-\x7e]+$/);

  const longMessage = googleStreamErrorEvent({ error: { code: 503, message: "quota retry ".repeat(40) } }).message;
  assert.ok(longMessage.length <= 200);
  assert.equal(googleStreamErrorEvent({ error: { code: 503, message: "x ".repeat(10_000) } }).message, undefined);

  const wrappedTail = [];
  const wrappedObserver = createGoogleResponseObserver({ streaming: true, onEvent: event => wrappedTail.push(event) });
  for (const chunk of ['{\r\n  "response": {\r\n    "er', 'ror": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Quota exceeded"}\r\n  }\r\n}']) {
    wrappedObserver.push(Buffer.from(chunk));
  }
  assert.deepEqual(wrappedObserver.finish(), { unavailable: false, overflow: false });
  assert.equal(wrappedTail.length, 1);
  assert.deepEqual(googleStreamErrorEvent(wrappedTail[0]), {
    code: 429,
    status: "RESOURCE_EXHAUSTED",
    message: "Quota exceeded",
  });

  const nonErrorTail = [];
  const nonErrorObserver = createGoogleResponseObserver({ streaming: true, onEvent: event => nonErrorTail.push(event) });
  nonErrorObserver.push(Buffer.from('{"candidates":[{"finishReason":"STOP"}]}'));
  assert.deepEqual(nonErrorObserver.finish(), { unavailable: false, overflow: false });
  assert.equal(nonErrorTail.length, 0);

  const overflowObserver = createGoogleResponseObserver({ streaming: true, maxBytes: 40, onEvent: () => {} });
  overflowObserver.push(Buffer.from('data: {"text":"' + "a".repeat(80) + '"}\n\n'));
  assert.equal(overflowObserver.unavailable, true);
  assert.deepEqual(overflowObserver.finish(), { unavailable: true, overflow: true });
});

test("native Google passthrough HTTP 200 SSE errors preserve wire bytes and record safe diagnostics on first-frame and mid-stream failures", async () => {
  const spyTracker = (metrics, id) => {
    const tracker = metrics.begin("antigravity", { requestId: id, application: "gemini_app" });
    const observations = [], terminals = [];
    const observeContext = tracker.observeContext.bind(tracker);
    tracker.observeContext = values => { observations.push(values); return observeContext(values); };
    const terminal = tracker.terminal.bind(tracker);
    tracker.terminal = (outcome, details) => { terminals.push({ outcome, details }); return terminal(outcome, details); };
    return { tracker, observations, terminals };
  };

  const firstFrameCases = [
    {
      name: "top_level_sse_429",
      wire: 'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for Bearer sk-secret-token12345"}}\n\n',
      expectedUpstreamCode: "quota_exhausted",
    },
    {
      name: "wrapped_sse_429",
      wire: 'data: {"response":{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Too many requests"}}}\n\n',
      expectedUpstreamCode: "rate_limit_exceeded",
    },
    {
      name: "wrapped_raw_tail_429",
      wire: '{\r\n  "response": {\r\n    "error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Quota exceeded"}\r\n  }\r\n}',
      expectedUpstreamCode: "quota_exhausted",
    },
  ];

  for (const scenario of firstFrameCases) {
    let confirmed = 0;
    const observed = [];
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, observations, terminals } = spyTracker(metrics, `passthrough-${scenario.name}`);
    const f = fixture({
      prepareConversationBinding: () => () => { confirmed++; },
      fetchGoogle: async () => new Response(scenario.wire, {
        status: 200,
        headers: { "content-type": "text/event-stream", "retry-after": "7", "x-request-id": `req-${scenario.name}` },
      }),
    });
    const result = await runWithRequestContext(
      { requestId: `passthrough-${scenario.name}`, streamPerformance: tracker, onHttpError: value => observed.push(value) },
      () => invoke(f.handler, body("gemini-native")).done,
    );
    assert.equal(observations.at(-1)?.usage_state, "missing", `${scenario.name} must transition usage_state before tracker.finish()`);
    tracker.finish({ statusCode: result.status });

    assert.equal(result.status, 200, scenario.name);
    assert.equal(result.text, scenario.wire, scenario.name);
    assert.equal(result.res.writableEnded, true, scenario.name);
    assert.equal(result.res.destroyed, false, scenario.name);
    assert.equal(confirmed, 0, scenario.name);
    assert.equal(f.handler.snapshot().failed, 1, scenario.name);
    assert.deepEqual(terminals, [{
      outcome: "failed",
      details: { origin: "upstream_event", upstreamCode: 429, upstreamStatus: "RESOURCE_EXHAUSTED" },
    }], scenario.name);
    assert.equal(observed.length, 1, scenario.name);
    assert.equal(observed[0].origin, "upstream_event", scenario.name);
    assert.equal(observed[0].model_error, true, scenario.name);
    assert.equal(observed[0].error_body, "structured", scenario.name);
    assert.equal(observed[0].upstream_http_status, 429, scenario.name);
    assert.equal(observed[0].error_type, "RESOURCE_EXHAUSTED", scenario.name);
    assert.equal(observed[0].upstream_code, scenario.expectedUpstreamCode, scenario.name);
    assert.equal(observed[0].headers.get("retry-after"), "7", scenario.name);
    assert.equal(observed[0].diagnostic_message, undefined, scenario.name);

    const row = metrics.snapshot().recent_requests[0];
    assert.equal(row.outcome, "failed", scenario.name);
    assert.equal(row.origin, "upstream_event", scenario.name);
    assert.equal(row.context.usage_state, "missing", scenario.name);
  }

  // Opt-in diagnostic_message retains only redacted ASCII text, never secrets.
  const optInObserved = [];
  const optInFixture = fixture({
    fetchGoogle: async () => new Response(
      'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for Bearer sk-secret-token12345"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  });
  await runWithRequestContext(
    { includeHttpErrorDetails: true, onHttpError: value => optInObserved.push(value) },
    () => invoke(optInFixture.handler, body("gemini-native")).done,
  );
  assert.match(optInObserved[0].diagnostic_message, /Quota exceeded/);
  assert.doesNotMatch(optInObserved[0].diagnostic_message, /sk-secret-token12345/);

  // Mid-stream SSE 429 after partial output forwards raw bytes, destroys the stream, and keeps safe SSE diagnostics.
  const partialFrame = 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial output"}]}}]}}\n\n';
  const errorFrame = 'data: {"response":{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Too many requests for Bearer sk-mid-secret"}}}\n\n';
  const midMetrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const midSpy = spyTracker(midMetrics, "passthrough-mid-429");
  let midEvidence = {};
  const midFixture = fixture({
    fetchGoogle: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(partialFrame));
        controller.enqueue(Buffer.from(errorFrame));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "11" } }),
  });
  const midResult = await runWithRequestContext(
    {
      requestId: "passthrough-mid-429",
      streamPerformance: midSpy.tracker,
      onHttpError: value => { midEvidence = { ...midEvidence, ...value }; },
    },
    () => invoke(midFixture.handler, body("gemini-native")).done,
  );
  assert.equal(midSpy.observations.at(-1)?.usage_state, "missing");
  midSpy.tracker.finish({ statusCode: midResult.status });
  assert.equal(midResult.status, 200);
  assert.equal(midResult.text, partialFrame + errorFrame);
  assert.equal(midResult.res.destroyed, true);
  assert.equal(midResult.res.writableEnded, false);
  assert.equal(midFixture.handler.snapshot().failed, 1);
  assert.deepEqual(midSpy.terminals[0], {
    outcome: "failed",
    details: { origin: "upstream_event", upstreamCode: 429, upstreamStatus: "RESOURCE_EXHAUSTED" },
  });
  assert.equal(midEvidence.origin, "upstream_event");
  assert.equal(midEvidence.model_error, true);
  assert.equal(midEvidence.upstream_http_status, 429);
  assert.equal(midEvidence.error_type, "RESOURCE_EXHAUSTED");
  assert.equal(midEvidence.upstream_code, "rate_limit_exceeded");
  assert.equal(midEvidence.headers.get("retry-after"), "11");
  assert.equal(midEvidence.diagnostic_message, undefined);
  assert.equal(midMetrics.snapshot().recent_requests[0].context.usage_state, "missing");
});

test("custom native Gemini HTTP 200 SSE and JSON errors preserve safe diagnostics and 502 error semantics", async t => {
  const spyTracker = (metrics, id) => {
    const tracker = metrics.begin("antigravity", { requestId: id, application: "gemini_app" });
    const observations = [], terminals = [];
    const observeContext = tracker.observeContext.bind(tracker);
    tracker.observeContext = values => { observations.push(values); return observeContext(values); };
    const terminal = tracker.terminal.bind(tracker);
    tracker.terminal = (outcome, details) => { terminals.push({ outcome, details }); return terminal(outcome, details); };
    return { tracker, observations, terminals };
  };

  // 1) Direct streaming first-frame SSE 429 preserves HTTP 502 error semantics without leaking secrets.
  let directEvidence = {};
  const directMetrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const directSpy = spyTracker(directMetrics, "custom-direct-429");
  const directFixture = fixture({
    resolveNativeModel: () => ({
      source: "api_fixture",
      model: "gemini-custom",
      maxTokens: 1_000_000,
      transport: {
        profileId: () => "native-owner",
        client: {
          async gemini(_body, options) {
            options.onUpstreamStart();
            return new Response(
              'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for Bearer sk-custom-secret"}}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "15", "x-request-id": "custom-req-1" } },
            );
          },
        },
      },
    }),
  });
  const directResult = await runWithRequestContext(
    {
      requestId: "custom-direct-429",
      streamPerformance: directSpy.tracker,
      onHttpError: value => { directEvidence = { ...directEvidence, ...value }; },
    },
    () => invoke(directFixture.handler, body("ccdx-gemini-api_fixture-native")).done,
  );
  assert.equal(directSpy.observations.at(-1)?.usage_state, "missing");
  directSpy.tracker.finish({ statusCode: directResult.status });
  assert.equal(directResult.status, 200);
  assert.match(directResult.text, /"code":502/);
  assert.match(directResult.text, /Gemini stream ended with an upstream error \(429 RESOURCE_EXHAUSTED\)/);
  assert.doesNotMatch(directResult.text, /sk-custom-secret/);
  assert.equal(directFixture.handler.snapshot().failed, 1);
  assert.deepEqual(directSpy.terminals[0], {
    outcome: "failed",
    details: { origin: "upstream_event", upstreamCode: 429, upstreamStatus: "RESOURCE_EXHAUSTED" },
  });
  assert.equal(directEvidence.origin, "upstream_event");
  assert.equal(directEvidence.model_error, true);
  assert.equal(directEvidence.upstream_http_status, 429);
  assert.equal(directEvidence.error_type, "RESOURCE_EXHAUSTED");
  assert.equal(directEvidence.upstream_code, "quota_exhausted");
  assert.equal(directEvidence.headers.get("retry-after"), "15");
  assert.equal(directEvidence.diagnostic_message, undefined);

  // 2) Gateway streaming wrapped { response: { error } } destroys stream and records safe diagnostics.
  let gwEvidence = {};
  const gwMetrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const gwSpy = spyTracker(gwMetrics, "custom-gw-wrapped-429");
  const { handler: gwHandler, gateway } = nativeGatewayFixture(t, async (_body, options) => {
    options.onUpstreamStart();
    return new Response(
      geminiFrame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "partial" }] } }] })
      + 'data: {"response":{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Too many requests"}}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "custom-gw-req" } },
    );
  });
  const gwResult = await runWithRequestContext(
    {
      requestId: "custom-gw-wrapped-429",
      streamPerformance: gwSpy.tracker,
      onHttpError: value => { gwEvidence = { ...gwEvidence, ...value }; },
    },
    () => invoke(gwHandler, nativeInput("custom-gw-wrapped-429"), { gateway }).done,
  );
  assert.equal(gwSpy.observations.at(-1)?.usage_state, "missing");
  gwSpy.tracker.finish({ statusCode: gwResult.status });
  assert.equal(gwResult.status, 200);
  assert.equal(gwResult.res.destroyed, true);
  assert.equal(gwResult.res.writableEnded, false);
  assert.equal(gwHandler.snapshot().failed, 1);
  assert.deepEqual(gwSpy.terminals[0], {
    outcome: "failed",
    details: { origin: "upstream_event", upstreamCode: 429, upstreamStatus: "RESOURCE_EXHAUSTED" },
  });
  assert.equal(gwEvidence.origin, "upstream_event");
  assert.equal(gwEvidence.model_error, true);
  assert.equal(gwEvidence.upstream_http_status, 429);
  assert.equal(gwEvidence.error_type, "RESOURCE_EXHAUSTED");
  assert.equal(gwEvidence.upstream_code, "rate_limit_exceeded");

  // 3) Non-streaming generateContent HTTP 200 wrapped error keeps HTTP 502 and records safe diagnostics.
  let jsonEvidence = {};
  const jsonMetrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
  const jsonSpy = spyTracker(jsonMetrics, "custom-json-429");
  const jsonFixture = fixture({
    resolveNativeModel: () => ({
      source: "api_fixture",
      model: "gemini-custom",
      maxTokens: 1_000_000,
      transport: {
        profileId: () => "native-owner",
        client: {
          async gemini(_body, options) {
            options.onUpstreamStart();
            return Response.json(
              { response: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded sk-json-secret" } } },
              { status: 200, headers: { "retry-after": "3" } },
            );
          },
        },
      },
    }),
  });
  const jsonResult = await runWithRequestContext(
    {
      requestId: "custom-json-429",
      streamPerformance: jsonSpy.tracker,
      onHttpError: value => { jsonEvidence = { ...jsonEvidence, ...value }; },
    },
    () => invoke(jsonFixture.handler, body("ccdx-gemini-api_fixture-native"), { url: "/antigravity/v1internal:generateContent" }).done,
  );
  assert.equal(jsonSpy.observations.at(-1)?.usage_state, "missing");
  jsonSpy.tracker.finish({ statusCode: jsonResult.status });
  assert.equal(jsonResult.status, 502);
  assert.match(jsonResult.text, /Invalid Gemini response \(429 RESOURCE_EXHAUSTED\)/);
  assert.doesNotMatch(jsonResult.text, /sk-json-secret/);
  assert.equal(jsonEvidence.origin, "upstream_event");
  assert.equal(jsonEvidence.model_error, true);
  assert.equal(jsonEvidence.upstream_http_status, 429);
  assert.equal(jsonEvidence.error_type, "RESOURCE_EXHAUSTED");
  assert.equal(jsonEvidence.upstream_code, "quota_exhausted");
});

test("Google passthrough and custom native Gemini transition usage_state to missing on clean EOF and unavailable on parse error or overflow", async t => {
  const spyObservations = (metrics, id) => {
    const tracker = metrics.begin("antigravity", { requestId: id, application: "gemini_app" });
    const states = [];
    const observeContext = tracker.observeContext.bind(tracker);
    tracker.observeContext = values => {
      if (values?.usage_state) states.push(values.usage_state);
      return observeContext(values);
    };
    return { tracker, states };
  };

  // 1) Google passthrough SSE & JSON without usageMetadata -> pending -> missing (before tracker.finish()).
  for (const [mode, url, response] of [
    ["passthrough-sse", "/antigravity/v1internal:streamGenerateContent?alt=sse",
      () => new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "content-type": "text/event-stream" } })],
    ["passthrough-json", "/antigravity/v1internal:generateContent",
      () => Response.json({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } })],
  ]) {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, states } = spyObservations(metrics, mode);
    const f = fixture({ fetchGoogle: async () => response() });
    const result = await runWithRequestContext(
      { requestId: mode, streamPerformance: tracker },
      () => invoke(f.handler, body("gemini-native"), { url }).done,
    );
    assert.deepEqual(states, ["pending", "missing"], mode);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200, mode);
    assert.equal(metrics.snapshot().recent_requests[0].context.usage_state, "missing", mode);
  }

  // 2) Google passthrough SSE parse-overflow (> maxSseBufferBytes) without usageMetadata -> unavailable.
  {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, states } = spyObservations(metrics, "passthrough-overflow");
    const oversize = Buffer.concat([
      Buffer.from('data: {"response":{"text":"'),
      Buffer.alloc(RUNTIME_DEFAULTS.maxSseBufferBytes + 16, 0x61),
      Buffer.from('"}}\n\ndata: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n'),
    ]);
    const f = fixture({ fetchGoogle: async () => new Response(oversize, { headers: { "content-type": "text/event-stream" } }) });
    const result = await runWithRequestContext(
      { requestId: "passthrough-overflow", streamPerformance: tracker },
      () => invoke(f.handler, body("gemini-native")).done,
    );
    assert.deepEqual(states, ["pending", "unavailable"]);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200);
    assert.equal(metrics.snapshot().recent_requests[0].context.usage_state, "unavailable");
  }

  // 3) Custom native Gemini SSE & JSON without usageMetadata -> pending -> missing (before tracker.finish()).
  for (const [mode, url, response] of [
    ["custom-sse", "/antigravity/v1internal:streamGenerateContent?alt=sse",
      () => nativeEventStream(geminiFrame(geminiEvent({ text: "custom ok" })))],
    ["custom-json", "/antigravity/v1internal:generateContent",
      () => Response.json(geminiEvent({ text: "custom json ok" }))],
  ]) {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, states } = spyObservations(metrics, mode);
    const f = fixture({
      resolveNativeModel: () => ({
        source: "api_fixture",
        model: "gemini-custom",
        maxTokens: 1_000_000,
        transport: {
          profileId: () => "native-owner",
          client: {
            async gemini(_body, options) {
              options.onUpstreamStart();
              return response();
            },
          },
        },
      }),
    });
    const result = await runWithRequestContext(
      { requestId: mode, streamPerformance: tracker },
      () => invoke(f.handler, body("ccdx-gemini-api_fixture-native"), { url }).done,
    );
    assert.deepEqual(states, ["pending", "missing"], mode);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200, mode);
    assert.equal(metrics.snapshot().recent_requests[0].context.usage_state, "missing", mode);
  }

  // 4) Custom native Gemini malformed trailer (after delivered STOP) AND parse-overflow both keep usage_state unavailable.
  for (const [mode, wire] of [
    ["custom-malformed-trailer", geminiFrame(geminiEvent({ text: "finished reply" })) + "data: malformed trailer\n\n"],
    ["custom-overflow-trailer", Buffer.concat([
      Buffer.from(geminiFrame(geminiEvent({ text: "finished reply" }))),
      Buffer.from('data: {"padding":"'),
      Buffer.alloc(RUNTIME_DEFAULTS.maxSseBufferBytes + 16, 0x61),
      Buffer.from('"}\n\n'),
    ])],
  ]) {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, states } = spyObservations(metrics, mode);
    const { handler: gwHandler, gateway } = nativeGatewayFixture(t, async (_body, options) => {
      options.onUpstreamStart();
      return nativeEventStream(wire);
    });
    const result = await runWithRequestContext(
      { requestId: mode, streamPerformance: tracker },
      () => invoke(gwHandler, nativeInput(mode), { gateway }).done,
    );
    assert.deepEqual(states, ["pending", "unavailable"], mode);
    tracker.finish({ statusCode: result.status });
    assert.equal(result.status, 200, mode);
    assert.equal(result.res.writableEnded, true, mode);
    assert.equal(metrics.snapshot().recent_requests[0].context.usage_state, "unavailable", mode);
  }

  // 5) Custom native Gemini malformed SSE frame before STOP transitions usage_state to unavailable.
  {
    const metrics = createStreamPerformanceMetrics({ routeNames: ["antigravity"] });
    const { tracker, states } = spyObservations(metrics, "custom-malformed-pre-stop");
    const f = fixture({
      resolveNativeModel: () => ({
        source: "api_fixture",
        model: "gemini-custom",
        maxTokens: 1_000_000,
        transport: {
          profileId: () => "native-owner",
          client: {
            async gemini(_body, options) {
              options.onUpstreamStart();
              return nativeEventStream("data: {broken json\n\n");
            },
          },
        },
      }),
    });
    const result = await runWithRequestContext(
      { requestId: "custom-malformed-pre-stop", streamPerformance: tracker },
      () => invoke(f.handler, body("ccdx-gemini-api_fixture-native")).done,
    );
    assert.deepEqual(states, ["pending", "unavailable"]);
    tracker.finish({ statusCode: result.status });
    assert.equal(metrics.snapshot().recent_requests[0].context.usage_state, "unavailable");
  }
});

test("Antigravity Copilot and custom Gemini compaction keep separate promptLimit and contextWindow budgets", async () => {
  const shortHistory = [
    { role: "user", parts: [{ text: "keep requirements" }] },
    { role: "model", parts: [{ text: "verified old facts" }] },
    { role: "user", parts: [{ text: "compact" }] },
  ];

  // 1) Antigravity Copilot: context_window=32000, max_prompt_tokens=16000, maxOutputTokens=12000 -> summarizes & returns 200.
  const limitedCatalog = {
    data: [{
      id: "gemini-4-carbon",
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        supports: { vision: true, reasoning_effort: ["low", "medium", "high"] },
        limits: { max_context_window_tokens: 32_000, max_prompt_tokens: 16_000, max_output_tokens: 16_000 },
      },
    }],
  };
  for (const upstreamError of [
    { error: { type: "invalid_request_error", message: "Range of input length should be [1, 1048576]" } },
    { error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } },
    { error: { code: "model_max_prompt_tokens_exceeded", message: "prompt token limit exceeded", maximum: 16_000 } },
  ]) {
    const calls = [];
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const f = fixture({
      models: () => limitedCatalog,
      compaction,
      resolveCompactionSource: () => ({ source: "github", model: alias }),
      client: {
        chatCompletions: async value => {
          calls.push(value);
          if (calls.length === 1) return Response.json(upstreamError, { status: 400 });
          return Response.json({
            model: value.model,
            usage: { prompt_tokens: 7, completion_tokens: 2 },
            choices: [{ index: 0, message: { content: "verified continuation" }, finish_reason: "stop" }],
          });
        },
      },
    });
    const request = {
      model: "native-default",
      requestType: "summarization",
      request: {
        contents: shortHistory,
        generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 }, maxOutputTokens: 12_000 },
      },
    };
    const result = await invoke(f.handler, request, { url: "/antigravity/v1internal:generateContent" }).done;
    assert.equal(result.status, 200, result.text);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].max_completion_tokens, 12_000);
    assert.ok(calls.every(call => call.model === "gemini-4-carbon" && call.reasoning_effort === "high"));
  }

  // Output allowance exceeding total context window still fails closed with 422 before summarizing.
  {
    const calls = [];
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const f = fixture({
      models: () => limitedCatalog,
      compaction,
      resolveCompactionSource: () => ({ source: "github", model: alias }),
      client: {
        chatCompletions: async value => {
          calls.push(value);
          return Response.json({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } }, { status: 400 });
        },
      },
    });
    const request = {
      model: "native-default",
      requestType: "summarization",
      request: {
        contents: shortHistory,
        generationConfig: { maxOutputTokens: 30_000 },
      },
    };
    const result = await invoke(f.handler, request, { url: "/antigravity/v1internal:generateContent" }).done;
    assert.equal(result.status, 422, result.text);
    assert.equal(compaction.snapshot().last?.error, "ccdx_compaction_budget_unavailable");
    assert.equal(calls.length, 1);
  }

  // 2) Compatible custom Gemini through actual Antigravity handler: contextWindow=32000, promptLimit=16000, maxOutputTokens=12000 -> 200.
  {
    const customId = "ccdx-gemini-api_fixture-gemini-custom";
    const calls = [];
    const compaction = createContextCompactionService({ recordUsageFn() {} });
    const f = fixture({
      compaction,
      resolveCompactionSource: () => ({ source: "api_fixture", model: customId }),
      resolveNativeModel: id => id === customId ? {
        id: customId,
        model: "gemini-custom",
        source: "api_fixture",
        maxTokens: 16_000,
        promptLimit: 16_000,
        contextWindow: 32_000,
        transport: {
          profileId: () => "native:api_fixture",
          client: {
            async gemini(value, options) {
              options.onUpstreamStart?.();
              calls.push(value);
              if (calls.length === 1) {
                return Response.json({
                  error: { message: "The input token count (20000) exceeds the maximum number of tokens allowed (16000)." },
                }, { status: 400 });
              }
              if (options.internal) {
                return new Response(
                  "data: " + JSON.stringify({
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "condensed custom summary" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
                  }) + "\n\n",
                  { headers: { "content-type": "text/event-stream" } },
                );
              }
              return Response.json({
                candidates: [{ index: 0, content: { role: "model", parts: [{ text: "verified custom continuation" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
              });
            },
          },
        },
      } : null,
    });
    const okReq = {
      model: "native-default",
      requestType: "summarization",
      request: {
        contents: shortHistory,
        generationConfig: { maxOutputTokens: 12_000 },
      },
    };
    const okRes = await invoke(f.handler, okReq, { url: "/antigravity/v1internal:generateContent" }).done;
    assert.equal(okRes.status, 200, okRes.text);
    assert.equal(calls.length, 3);
    assert.match(okRes.text, /verified custom continuation/);

    calls.length = 0;
    const tooTightReq = {
      model: "native-default",
      requestType: "summarization",
      request: {
        contents: shortHistory,
        generationConfig: { maxOutputTokens: 30_000 },
      },
    };
    const tooTightRes = await invoke(f.handler, tooTightReq, { url: "/antigravity/v1internal:generateContent" }).done;
    assert.equal(tooTightRes.status, 422, tooTightRes.text);
    assert.equal(compaction.snapshot().last?.error, "ccdx_compaction_budget_unavailable");
    assert.equal(calls.length, 1);
  }
});
