import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {request as httpsRequest} from "node:https";
import {Readable} from "node:stream";
import {DatabaseSync} from "node:sqlite";
import {createAdapterHandler} from "../src/adapter.mjs";
import {createAntigravityRuntime} from "../src/antigravity-runtime.mjs";
import {createContextCompactionService} from "../src/context-compaction.mjs";
import {createApiProvider} from "../src/providers/api.mjs";
import {mergeAntigravityModels} from "../src/antigravity-models.mjs";
import {writeGithubTokenMetadata} from "../src/auth-credentials.mjs";
import {githubTokenFingerprint} from "../src/github-identity.mjs";
import {createConversationSourceGuard} from "../src/conversation-source-guard.mjs";
import {createAntigravityBindings} from "../src/antigravity-bindings.mjs";
import {createAntigravityContinuationStore} from "../src/antigravity-continuation-store.mjs";
import {createAntigravityContinuation} from "../src/antigravity-continuation.mjs";
import {readClientGatewayKeys} from "../src/client-gateway-keys.mjs";
import {userSettingsPath} from "../src/user-settings.mjs";
import {invokeAdapter,invokeAdapterRequest} from "../test-support/adapter.mjs";
import {parseManagedCommand} from "../src/cli-command-spec.mjs";
import {runManagementCommand} from "../src/cli-management.mjs";

const catalog={data:[{id:"gemini-4-carbon",supported_endpoints:["/chat/completions"],capabilities:{supports:{reasoning_effort:["low","medium","high"]},limits:{max_context_window_tokens:1000000,max_output_tokens:64000}}}]};
function fixture(t,state="running"){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"ccdx-gemini-")),env={},file=userSettingsPath({home,env});fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({future:"keep",terminal_color_theme:"pink"}));
  const calls=[],options={home,env,client:{},models:()=>catalog,platform:"darwin",inspect:async()=>({status:state,app:"/Applications/Gemini.app",version:"1.135.1.1291",pids:state==="running"?[38378]:[]}),exec:async(...args)=>{calls.push(args)},guardSource:()=>{}};
  const runtimes=[],handlers=[];
  const createRuntime=(runtimeOptions=options)=>{
    const runtime=createAntigravityRuntime(runtimeOptions);
    runtimes.push(runtime);
    return runtime;
  };
  const runtime=createRuntime();
  t.after(()=>{
    for(const handler of handlers)handler.cleanup();
    for(const instance of runtimes)instance.close();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const createHandler=handlerOptions=>{
    const handler=createAdapterHandler(handlerOptions);
    handlers.push(handler);
    return handler;
  };
  return {runtime,options,calls,file,home,createRuntime,createHandler};
}

test("first Copilot enablement prefers Carbon High and re-enable honors explicit clearing", async t => {
  const f = fixture(t);
  const enable = { action: "enable", accept_background_copilot: true };
  const high = "ccdx-copilot-gemini-4-carbon-high";
  assert.equal((await f.runtime.action(enable)).default_model, high);
  await f.runtime.action({ action: "models", models: [high], default_model: null });
  await f.runtime.action({ action: "disable" });
  assert.equal((await f.runtime.action(enable)).default_model, null);
  const other = fixture(t);
  const noHigh = other.createRuntime({ ...other.options, models: () => ({ data: [] }) });
  assert.equal((await noHigh.action(enable)).default_model, null);
});

test("Copilot error finishes keep the upstream request ID in Antigravity diagnostics",async t=>{
  const f=fixture(t),model="ccdx-copilot-gemini-4-carbon-high";
  await f.runtime.action({action:"enable",accept_background_copilot:true});
  let dispatches=0;
  const handler=f.createHandler({env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},
    antigravityOptions:{readToken:()=>"synthetic-copilot-error-account"},codexClient:{async chatCompletions(body,dispatch){
      await dispatch.onUpstreamStart();dispatches++;
      const requestId=body.stream?"fixture-copilot-stream-id":"fixture-copilot-json-id";
      const error={choices:[{finish_reason:"error"}]};
      const headers={"x-github-request-id":requestId};
      return body.stream?new Response('data: '+JSON.stringify(error)+'\n\ndata: [DONE]\n\n',{headers}):Response.json(error,{headers});
    }}});
  for(const [method,status,id] of [["streamGenerateContent",200,"fixture-copilot-stream-id"],["generateContent",502,"fixture-copilot-json-id"]]){
    const body={model,requestType:"agent",request:{labels:{root_cascade_id:method},contents:[{role:"user",parts:[{text:"fixture"}]}]}};
    const send=()=>{
      const req=Readable.from([JSON.stringify(body)]);
      Object.assign(req,{method:"POST",url:`/antigravity/v1internal:${method}`,socket:{remoteAddress:"127.0.0.1"},
        headers:{host:"127.0.0.1","content-type":"application/json",authorization:"Bearer synthetic-native-app"}});
      return invokeAdapterRequest({},req,handler);
    };
    const response=await send();
    assert.equal(response.status,status,response.text);
    assert.match(response.text,/Copilot reported an upstream failure/);
    const failure=handler.snapshot().http_errors.recent.find(row=>row.request_id===response.headers["X-Request-Id"]);
    assert.equal(failure?.code,"ccdx_antigravity_upstream_finish_error");
    assert.equal(failure?.origin,"upstream_event");
    assert.equal(failure?.upstream_request_id,id);
    assert.equal(failure?.upstream_code,undefined);
    const before=dispatches;
    assert.equal((await send()).status,409);
    assert.equal(dispatches,before);
  }
});

test("a fresh native-only TLS gateway isolates token counts and recovers a signed compacted suffix",async t=>{
  const f=fixture(t,"stopped"),sources=["api_fixture","api_other"],model="gemini-fixture";
  let gateway;
  const sent=[],counts=[];
  const runtime=f.createRuntime({...f.options,readToken:()=>null,
    guardSource:undefined,
    applicationControl:{snapshot:()=>({}),check:async()=>{},
      openStandaloneAntigravity:async prepare=>{gateway=await prepare({version:"2.37.0"});return{status:"opened"};}},
    nativeSources:()=>sources.map(id=>({id,name:id,models:[{id:model}]})),
    getSource:source=>({profileId:()=>"native:"+source,client:{async gemini(input,options){
      if(options.countTokens){counts.push(source);return Response.json({totalTokens:42});}
      await options.onUpstreamStart();sent.push(input);
      const event={candidates:[{index:0,content:{role:"model",parts:[{text:sent.length===1?"partial reply":"recovered reply"}]},
        ...(sent.length===1?{}:{finishReason:"STOP"})}]};
      const wire="data: "+JSON.stringify(event)+"\n\n";
      if(sent.length!==1)return new Response(wire,{headers:{"content-type":"text/event-stream"}});
      let timer;
      const stream=new ReadableStream({
        start(controller){
          controller.enqueue(new TextEncoder().encode(wire));
          timer=setTimeout(()=>controller.close(),15);
        },
        cancel(){clearTimeout(timer);},
      });
      return new Response(stream,{headers:{"content-type":"text/event-stream"}});
    }}}),
  });
  function request(route,input){
    const env=gateway.environment;
    return new Promise((resolve,reject)=>{
      const req=httpsRequest(new URL(route,env.AGY_LLM_GATEWAY_URL),{ca:fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),agent:false,
        method:input?"POST":"GET",signal:AbortSignal.timeout(6000),
        headers:{authorization:"Bearer "+env.AGY_LLM_GATEWAY_API_KEY,...(input?{"content-type":"application/json"}:{})}},response=>{
        let text="";response.setEncoding("utf8");response.on("data",value=>{text+=value;});
        response.once("aborted",()=>resolve({status:response.statusCode,text,interrupted:true}));
        response.on("error",error=>{if(!response.aborted)reject(error);});
        response.on("end",()=>resolve({status:response.statusCode,text,interrupted:false}));
      });
      req.on("error",reject);req.end(input?JSON.stringify(input):undefined);
    });
  }
  await runtime.action({action:"models",native_source:sources[0]});
  assert.throws(()=>readClientGatewayKeys({home:f.home,env:{},create:false}),{code:"ENOENT"});
  await runtime.action({action:"gateway-open"});
  const route="/v1beta/"+JSON.parse((await request("/v1beta/models")).text).models[0].name+":streamGenerateContent";
  const contents=Array.from({length:103},(_,index)=>({role:index%2?"model":"user",
    parts:[{text:"history "+index,...(index%2?{thoughtSignature:"Y29uZmlybWVk"}:{})}]}));
  const initial={sessionId:"native-recovery",contents};
  const interrupted=await request(route,initial);
  assert.equal(interrupted.interrupted,true);assert.match(interrupted.text,/partial reply/);
  const [recovery]=runtime.snapshot().recoveries;
  assert.ok(recovery?.id);
  const replay=await request(route,initial);
  assert.equal(replay.status,409,replay.text);assert.match(replay.text,new RegExp(recovery.id.slice(0,8)));
  assert.equal(sent.length,1);
  const recover={action:"recover",confirmed:true,recovery_id:recovery.id};
  await runtime.action({action:"models",native_source:sources[1]});
  assert.deepEqual(runtime.snapshot().recoveries,[]);
  await assert.rejects(runtime.action(recover),{code:"ccdx_antigravity_continuation_recovery_expired"});
  const otherCount="/v1beta/"+JSON.parse((await request("/v1beta/models")).text).models[0].name+":countTokens";
  assert.equal((await request(otherCount,{generateContentRequest:initial})).status,409);
  assert.equal((await request(otherCount,{sessionId:initial.sessionId,generateContentRequest:{contents}})).status,409);
  assert.deepEqual(counts,[]);
  assert.equal((await request(otherCount,{sessionId:"new-owner",generateContentRequest:{contents}})).status,200);
  await runtime.action({action:"models",native_source:sources[0]});
  const compact={...initial,contents:[{role:"user",parts:[{text:"compacted history"}]},
    ...contents.slice(-3),{role:"user",parts:[{text:"continue"}]}]};
  assert.equal((await request(route,compact)).status,409);
  assert.equal((await runtime.action(recover)).recoveries[0].state,"ready");
  const changed=structuredClone(compact);
  changed.contents[2].parts[0].thoughtSignature="ZGlmZmVyZW50";
  assert.equal((await request(route,changed)).status,409);
  const continued=await request(route,compact);
  assert.equal(continued.status,200,continued.text);assert.match(continued.text,/recovered reply/);
  assert.equal(continued.interrupted,false);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[1].request.contents,compact.contents);
  assert.equal(sent[1].request.toolConfig.functionCallingConfig.mode,"NONE");
  assert.deepEqual(runtime.snapshot().recoveries,[]);
  assert.equal((await request(route,compact)).status,409);
  assert.equal(sent.length,2);
  assert.equal((await request(route,{sessionId:"new-owner",contents})).status,200);
  assert.equal(sent.length,3);
  assert.deepEqual(counts,[sources[1]]);
});

test("the Chat gateway keeps original tool IDs and fences repeated receipts across TLS listeners", async t => {
  const f = fixture(t, "stopped"), alias = "ccdx-copilot-gemini-4-carbon-high", dispatched = [];
  let gateway;
  const runtime = f.createRuntime({ ...f.options, guardSource: undefined, readToken: () => "synthetic-chat-account",
    applicationControl: { snapshot: () => ({}), check: async () => {}, openStandaloneAntigravity: async prepare => {
      gateway = await prepare({ version: "2.38.0" });return { status: "opened" };
    } }, client: { async chatCompletions(body, options) {
      await options.onUpstreamStart();dispatched.push(body);
      const choice = dispatched.length === 1 ? { delta: { tool_calls: [{ index: 0, id: "call_fixture", type: "function",
        function: { name: "lookup", arguments: '{"count":9007199254740993}' } }] }, finish_reason: "tool_calls" }
        : { delta: { content: "complete" }, finish_reason: "stop" };
      return new Response('data: '+JSON.stringify({id:"fixture",choices:[choice]})+'\n\ndata: [DONE]\n\n');
    } } });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  const open = (wire_protocol = "openai") => runtime.action({ action: "gateway-open", wire_protocol });
  await open();
  assert.equal(gateway.environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL, "openai");
  const send = (route, body, key = gateway.environment.AGY_LLM_GATEWAY_API_KEY) => new Promise((resolve, reject) => {
    const env = gateway.environment;
    const req = httpsRequest(new URL(route, env.AGY_LLM_GATEWAY_URL), { ca: fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),
      method: body ? "POST" : "GET", agent: false, signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" } }, reply => {
      let text = "";reply.setEncoding("utf8");reply.on("data", value => { text += value; });
      reply.once("aborted", () => resolve({ status: reply.statusCode, text, interrupted: true }));
      reply.once("end", () => resolve({ status: reply.statusCode, text }));
    });
    req.once("error", reject);req.end(body ? JSON.stringify(body) : undefined);
  });
  assert.equal((await send("/v1/models", undefined, "incorrect")).status, 403);
  assert.ok(JSON.parse((await send("/v1/models")).text).data.some(model => model.id === alias));
  const lead = [{ role: "system", content: "fixture" }, { role: "user", content: "<USER_REQUEST>question</USER_REQUEST><ADDITIONAL_METADATA>fixture</ADDITIONAL_METADATA>" }];
  const request = messages => send("/v1/chat/completions", { model: alias, stream: true, messages,
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] });
  const first = await request(lead);
  assert.match(first.text, /9007199254740993/);
  assert.match(first.text, /"finish_reason":"tool_calls"/);
  const follow = [...lead, { role: "assistant", content: null, tool_calls: [{ id: "call_fixture", type: "function",
    function: { name: "lookup", arguments: '{"count":9007199254740993}' } }] },
    { role: "tool", tool_call_id: "call_fixture", content: '{"output":"checked"}' }];
  assert.match((await request(follow)).text, /complete/);
  assert.equal(dispatched[1].messages.at(-1).content, follow.at(-1).content);
  await open();
  assert.equal((await request(follow)).status, 409);
  assert.equal(dispatched.length, 2);
  const receipts = () => {
    const journal = new DatabaseSync(path.join(path.dirname(f.file), "antigravity-continuation.sqlite"), { readOnly: true });
    try { return journal.prepare("SELECT * FROM records WHERE kind IN ('issued', 'submitted') ORDER BY scope, kind, id").all(); }
    finally { journal.close(); }
  };
  const originalReceipts = receipts();
  assert.equal(originalReceipts.length, 2);
  const summaryPrompt = "You have been working on the task described above but have not yet completed\nit. Write a continuation summary that will allow you (or another instance of\nyourself) to resume work efficiently in a future context window where the\nfull conversation history will NOT be available—only this summary.\n\nWrap your response in <summary></summary> tags.";
  const compactHistory = [
    { role: "system", content: [{ type: "text", text: "fixture" }] }, ...follow.slice(1),
    { role: "assistant", content: "complete" },
    { role: "user", content: "<USER_REQUEST>\n/compact \n</USER_REQUEST>\n<ADDITIONAL_METADATA>fixture time</ADDITIONAL_METADATA>" },
    { role: "user", content: summaryPrompt + "\n\n\nON-DEMAND COMPACTION:\nThe user triggered this compaction." },
  ];
  const conflicting = structuredClone(compactHistory);
  conflicting.find(message => message.role === "tool").content = '{"output":"changed"}';
  assert.equal((await request(conflicting)).status, 409);
  assert.equal(dispatched.length, 2);
  const compact = await request(compactHistory);
  assert.equal(compact.status, 200);
  assert.equal(dispatched[2].tools, undefined);
  const events = compact.text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const summary = events.map(event => event.choices?.[0]?.delta?.content ?? "").join("");
  assert.match(summary, /<!--ccdx-chat:[0-9a-f]{64}-->/);
  const recovered = [
    compactHistory[0], { role: "user", content: "<CONTEXT_SUMMARY>\n" + summary + "\n</CONTEXT_SUMMARY>" },
    { role: "user", content: "<USER_REQUEST>next question</USER_REQUEST><ADDITIONAL_METADATA>fixture time</ADDITIONAL_METADATA>" },
  ];
  const after = await request(recovered);
  assert.match(after.text, /complete/);
  assert.ok(dispatched[3].tools?.length);
  assert.equal((await request(recovered)).status, 409);
  assert.deepEqual(receipts(), originalReceipts);
  assert.ok(dispatched.every(body => !body.messages.some(message => typeof message.content === "string" && message.content.includes("<!--ccdx-chat:"))));
  const translate = await import("../src/antigravity-chat-request.mjs");
  const { request: projected } = translate.antigravityChatRequest({ model: alias, messages: follow });
  await open("genai");
  const replay = await send(`/v1beta/models/${alias}:streamGenerateContent`, { sessionId: "same-fixture", contents: projected.contents });
  assert.equal(replay.status, 409);
  assert.equal(dispatched.length, 4);
});

test("the standalone Antigravity gateway serves the Gemini protocol over authenticated loopback TLS",async t=>{
  const f=fixture(t,"stopped");
  await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const calls=[], native=[], source="api_configured", model="publisher/gemini-fixture";
  const alias="ccdx-copilot-gemini-4-carbon-high";
  let gateway, appVersion="2.35.2";
  const runtimeOptions={...f.options,
    readToken:()=>"fixture-github-token",
    client:{chatCompletions:async(body,options)=>{
      calls.push(body);options.onUpstreamStart();
      if(body.messages.at(-1)?.content==="parallel fixture"){
        const slices=[
          {choices:[{delta:{tool_calls:[{index:0,id:"tool-one",function:{name:"lookup",arguments:'{"key":'}},{index:1,id:"tool-two",function:{name:"lookup",arguments:'{"key":'}}]}}]},
          {choices:[{delta:{reasoning_opaque:"fixture-batch-opaque",tool_calls:[{index:1,function:{arguments:"2}"}},{index:0,function:{arguments:"1}"}}]},finish_reason:"tool_calls"}]},
        ];
        return new Response(slices.map(row=>"data: "+JSON.stringify(row)+"\n\n").join("")+"data: [DONE]\n\n");
      }
      if(body.messages.at(-1)?.content==="partial fixture"){
        return new Response('data: {"choices":[{"delta":{"content":"partial text"}}]}\n\ndata: {"error":{"code":"unavailable"}}\n\n');
      }
      if(body.messages.at(-1)?.role==="tool"&&JSON.parse(body.messages.at(-1).content).value==="fixture cut"){
        assert.deepEqual(options.retryOptions,{retries:2,requireUnsent:true,windowsRequestTimeoutMs:300000});
        return new Response('data: {"choices":[{"delta":{"content":"accepted partial continuation"}}]}\n\n');
      }
      return options.signal&&!body.stream
        ?Response.json({choices:[{message:{content:"copilot reply"},finish_reason:"stop"}]})
        :new Response('data: {"choices":[{"delta":{"content":"copilot stream"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }},
    applicationControl:{snapshot:()=>({}),check:async()=>{},openStandaloneAntigravity:async prepare=>{gateway=await prepare({version:appVersion});return{status:"opened"}}},
    nativeSources:()=>[{id:source,name:"Configured",models:[{id:model}]}],
    getSource:id=>id===source?{client:{gemini:async(body,{countTokens,onUpstreamStart})=>{
      native.push(body);onUpstreamStart();
      if(body.request.contents?.at(-1)?.parts?.[0]?.text==="malformed fixture")return Response.json({
        candidates:[{finishReason:"MALFORMED_FUNCTION_CALL"}],usageMetadata:{promptTokenCount:3,candidatesTokenCount:2,totalTokenCount:5},
      });
      return Response.json(countTokens?{totalTokens:42}:{candidates:[{content:{role:"model",parts:[{text:"custom reply"}]},finishReason:"STOP"}]});
    }}}:null,
    googleFetch:()=>assert.fail("standalone gateway must never call Google"),
  };
  let runtime=f.createRuntime(runtimeOptions);
  await runtime.action({action:"models",native_source:source});
  const opened=await runtime.action({action:"gateway-open"});
  assert.equal(opened.last_operation.status,"opened");
  assert.equal(opened.enterprise_gateway_running,true);
  const launch=gateway.environment,{AGY_LLM_GATEWAY_URL:url,AGY_LLM_GATEWAY_API_KEY:key,AGY_LLM_GATEWAY_CA_CERT:certificate}=launch;
  assert.equal(launch.AGY_LLM_GATEWAY_WIRE_PROTOCOL,"genai");
  assert.equal(launch.AGY_LLM_GATEWAY_MODELS,undefined);
  assert.equal(opened.catalog_reload.gateway,null);
  assert.equal(JSON.stringify(opened).includes(key),false);
  assert.equal(JSON.stringify(opened).includes(certificate),false);
  assert.match(fs.readFileSync(certificate,"utf8"),/^-----BEGIN CERTIFICATE-----/);
  const request=(route,{value,authorization,headers={}}={})=>new Promise((resolve,reject)=>{
    const active=gateway.environment;
    const req=httpsRequest(new URL(route,active.AGY_LLM_GATEWAY_URL),{ca:fs.readFileSync(active.AGY_LLM_GATEWAY_CA_CERT),agent:false,method:value===undefined?"GET":"POST",
      signal:AbortSignal.timeout(6000),
      headers:{authorization:authorization??"Bearer "+active.AGY_LLM_GATEWAY_API_KEY,...(value===undefined?{}:{"content-type":"application/json"}),...headers}},reply=>{
      let text="";reply.setEncoding("utf8");reply.on("data",data=>{text+=data});
      reply.once("aborted",()=>resolve({status:reply.statusCode,text,interrupted:true}));
      reply.on("error",error=>{if(!reply.aborted)reject(error)});
      reply.once("end",()=>resolve({status:reply.statusCode,text,interrupted:false}));
    });req.on("error",reject);req.end(value===undefined?undefined:JSON.stringify(value));
  });
  const input={contents:[{role:"user",parts:[{text:"fixture"}]}]};
  assert.equal((await request("/v1beta/models",{authorization:"Bearer wrong"})).status,403);
  assert.equal((await request("/v1beta/models",{headers:{origin:"https://example.test"}})).status,403);
  const list=JSON.parse((await request("/v1beta/models")).text);
  const custom=list.models.find(row=>row.name.startsWith("models/ccdx-gemini-")).name.slice(7);
  assert.match(custom,/^ccdx-gemini-[0-9a-f]{32}$/);
  assert.match(list.models.find(row=>row.name==="models/"+alias).displayName,/\(High\)$/);
  assert.equal(runtime.snapshot().catalog_reload.gateway,false);
  assert.equal(gateway.observation().scope,"catalog");
  assert.equal((await request("/v1beta/models/google-native:generateContent",{value:input})).status,404);
  const copilot=await request("/v1beta/models/"+alias+":generateContent",{value:input});
  assert.equal(copilot.status,200);
  assert.equal(JSON.parse(copilot.text).candidates[0].content.parts[0].text,"copilot reply");
  const streamed=await request("/v1beta1/projects/fixture/locations/global/publishers/google/models/"+alias+":streamGenerateContent?alt=sse",{value:input});
  assert.equal(streamed.status,200);
  assert.equal(JSON.parse(streamed.text.split("\n")[0].slice(6)).candidates[0].content.parts[0].text,"copilot stream");
  assert.doesNotMatch(streamed.text,/\[DONE\]/);
  assert.equal(gateway.observation().scope,"inference");
  assert.ok(calls.every(body=>body.model==="gemini-4-carbon"&&body.reasoning_effort==="high"));
  assert.ok(calls.every(body=>!JSON.stringify(body).includes(key)));
  const toolRoute="/v1beta/models/"+alias+":streamGenerateContent?alt=sse";
  const batchRequest={
    sessionId:"fixture-gateway-batch",
    contents:[{role:"user",parts:[{text:"parallel fixture"}]}],
    tools:[{functionDeclarations:[{name:"lookup",parameters:{type:"object",properties:{key:{type:"integer"}}}}]}],
  };
  const readCalls=reply=>reply.text.split("\n").filter(line=>line.startsWith("data: ")).flatMap(line=>
    JSON.parse(line.slice(6)).candidates?.flatMap(candidate=>candidate.content?.parts||[])||[]).flatMap(part=>part.functionCall?[part.functionCall]:[]);
  const beforeBatch=calls.length;
  const parallel=await request(toolRoute,{value:batchRequest});
  assert.equal(parallel.status,200);
  const [first,extra]=readCalls(parallel);
  assert.equal(extra,undefined);assert.equal(first.id,"tool-one");assert.equal(first.args.key,1);
  const withoutIds=({name,args},value)=>[
    {role:"model",parts:[{functionCall:{name,args},thoughtSignature:"fixture-signature"}]},
    {role:"user",parts:[{functionResponse:{name,response:{value}}}]},
  ];
  const firstResult={...batchRequest,contents:[...batchRequest.contents,...withoutIds(first,"first result")]};
  const intermediate=await request(toolRoute,{value:firstResult});
  assert.equal(intermediate.status,200);
  const [second,extraSecond]=readCalls(intermediate);
  assert.equal(extraSecond,undefined);assert.equal(second.id,"tool-two");assert.equal(second.args.key,2);
  const duplicateStep=await request(toolRoute,{value:firstResult});
  assert.equal(duplicateStep.status,409);
  assert.deepEqual(readCalls(duplicateStep),[]);
  const unrelated=await request(toolRoute,{value:{...firstResult,sessionId:"different-session"}});
  assert.equal(unrelated.status,400);
  assert.equal(calls.length,beforeBatch+1);

  const completedBatch={...firstResult,contents:[...firstResult.contents,...withoutIds(second,"second result")]};
  const competing=await Promise.all([request(toolRoute,{value:completedBatch}),request(toolRoute,{value:completedBatch})]);
  assert.deepEqual(competing.map(result=>result.status).sort((a,b)=>a-b),[200,409]);
  const finished=competing.find(result=>result.status===200);
  assert.equal(finished.status,200);assert.match(finished.text,/copilot stream/);
  const forwarded=calls.at(-1).messages;
  const emitted=forwarded.find(message=>message.tool_calls);
  assert.deepEqual(emitted.tool_calls.map(call=>call.id),["tool-one","tool-two"]);
  assert.equal(emitted.reasoning_opaque,"fixture-batch-opaque");
  assert.deepEqual(forwarded.filter(message=>message.role==="tool").map(message=>
    [message.tool_call_id,JSON.parse(message.content).value]),[["tool-one","first result"],["tool-two","second result"]]);
  assert.equal((await request(toolRoute,{value:completedBatch})).status,409);
  assert.equal((await request(toolRoute,{value:firstResult})).status,409);
  assert.equal(calls.length,beforeBatch+2);
  assert.equal(runtime.snapshot().activity.gateway_tool_batches,1);
  assert.equal(runtime.snapshot().activity.gateway_tool_steps,1);
  assert.equal(runtime.snapshot().activity.gateway_tool_idless_batches,1);
  const cutBatch={...batchRequest,sessionId:"cut-batch"};
  const [cutFirst]=readCalls(await request(toolRoute,{value:cutBatch}));
  const cutStep={...cutBatch,contents:[...cutBatch.contents,...withoutIds(cutFirst,"first")]};
  const [cutSecond]=readCalls(await request(toolRoute,{value:cutStep}));
  const cutFinal={...cutStep,contents:[...cutStep.contents,...withoutIds(cutSecond,"fixture cut")]};
  const beforeCut=calls.length;
  const cutResult=await request(toolRoute,{value:cutFinal});
  assert.equal(cutResult.status,200);
  assert.equal(cutResult.interrupted,true);
  assert.doesNotMatch(cutResult.text,/"finishReason":"STOP"/);
  assert.equal((await request(toolRoute,{value:cutFinal})).status,409);
  const repackagedCut={...cutFinal,contents:cutFinal.contents.flatMap(item=>item.parts.some(part=>part.functionCall)
    ? [{role:"model",parts:[{thought_signature:"moved"}]},{...item,parts:item.parts.map(part=>({functionCall:part.functionCall}))}]
    :[item])};
  const repackagedRetries=await Promise.all([request(toolRoute,{value:repackagedCut}),request(toolRoute,{value:cutFinal})]);
  assert.deepEqual(repackagedRetries.map(reply=>reply.status),[409,409]);
  assert.equal(calls.length,beforeCut+1);
  assert.equal(runtime.snapshot().activity.gateway_tool_idless_batches,2);
  const unscoped=await request(toolRoute,{value:{contents:batchRequest.contents,tools:batchRequest.tools}});
  assert.equal(unscoped.interrupted,false);
  assert.match(unscoped.text,/stable conversation identifier/);
  assert.deepEqual(readCalls(unscoped),[]);
  const partial=await request("/v1beta/models/"+alias+":streamGenerateContent?alt=sse",{value:{
    contents:[{role:"user",parts:[{text:"partial fixture"}]}],
  }});
  assert.equal(partial.status,200);assert.equal(partial.interrupted,true);
  assert.doesNotMatch(partial.text,/"finishReason":"STOP"|\[DONE\]/);
  const configured=await request("/v1beta/models/"+custom+":generateContent",{value:input});
  assert.equal(configured.status,200);
  assert.equal(JSON.parse(configured.text).candidates[0].content.parts[0].text,"custom reply");
  assert.deepEqual(native,[{model,request:input}]);
  const followup={contents:[...input.contents,
    {role:"model",parts:[{functionCall:{id:"native-call",name:"lookup",args:{key:1}},thoughtSignature:"c3ludGhldGlj"}]},
    {role:"user",parts:[{functionResponse:{id:"native-call",name:"lookup",response:{result:"ok"}}}]},
  ]};
  assert.equal((await request("/v1beta/models/"+custom+":generateContent",{value:followup})).status,200);
  assert.deepEqual(native.at(-1).request,followup);
  const untouchedNative={contents:[...input.contents,
    {role:"model",parts:[{text:"native fragment",thoughtSignature:"Y29waWxvdA=="}]},
    {role:"model",parts:[{text:"",thought_signature:"Z2VtaW5p"}]},
    {role:"user",parts:[{text:"continue"}]},
  ]};
  assert.equal((await request("/v1beta/models/"+custom+":generateContent",{value:untouchedNative})).status,200);
  assert.deepEqual(native.at(-1).request,untouchedNative);
  const malformed=await request("/v1beta/models/"+custom+":generateContent",{value:{contents:[{role:"user",parts:[{text:"malformed fixture"}]}]}});
  const malformedReply=JSON.parse(malformed.text);
  assert.equal(malformedReply.candidates?.[0]?.finishReason,"MALFORMED_FUNCTION_CALL");
  assert.equal(malformedReply.usageMetadata.totalTokenCount,5);
  assert.deepEqual(JSON.parse((await request("/v1beta/models/"+custom+":countTokens",{value:{generateContentRequest:input}})).text),{totalTokens:42});
  assert.deepEqual(JSON.parse((await request("/v1beta:reportMetrics",{value:{}})).text),{});
  await runtime.action({action:"models",models:["ccdx-copilot-gemini-4-carbon-low"]});
  assert.equal(runtime.snapshot().catalog_reload.gateway,true);
  assert.equal(runtime.snapshot().catalog_reload.google,null);
  assert.equal((await request("/v1beta/models/"+alias+":generateContent",{value:input})).status,503);
  assert.equal(calls.length,beforeBatch+6);
  await runtime.action({action:"models",models:[alias]});
  const pendingRequest={...batchRequest,sessionId:"pending-on-reopen"};
  const [pendingCall]=readCalls(await request(toolRoute,{value:pendingRequest}));
  const beforeReopen=calls.length;
  appVersion="2.36.0";
  assert.equal((await runtime.action({action:"gateway-open"})).last_operation.status,"opened");
  const replacement=gateway.environment;
  assert.notEqual(replacement.AGY_LLM_GATEWAY_URL,url);
  assert.equal(fs.existsSync(certificate),false);
  assert.equal((await request(toolRoute,{value:completedBatch,authorization:"Bearer "+key})).status,403);
  const oldChat={...completedBatch,contents:[...completedBatch.contents,
    {role:"model",parts:[{text:"copilot stream"}]},{role:"user",parts:[{text:"continue after reopening"}]},
  ]};
  const reopened=await request(toolRoute,{value:oldChat});
  assert.equal(reopened.status,200,reopened.text);
  assert.equal(calls.length,beforeReopen+1);
  assert.deepEqual(calls.at(-1).messages.find(message=>message.tool_calls).tool_calls.map(call=>call.id),["tool-one","tool-two"]);
  assert.equal(calls.at(-1).messages.find(message=>message.tool_calls).reasoning_opaque,"fixture-batch-opaque");
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/thoughtSignature|fixture-signature/);
  assert.equal((await request(toolRoute,{value:completedBatch})).status,409);
  const altered=structuredClone(oldChat);
  altered.contents[2].parts[0].functionResponse.response.value="changed result";
  assert.equal((await request(toolRoute,{value:altered})).status,409);
  assert.equal((await request(toolRoute,{value:{...oldChat,sessionId:"different-on-reopen"}})).status,400);
  const compacted={...oldChat,contents:[{role:"user",parts:[{text:"compacted history"}]},
    ...completedBatch.contents.slice(1),{role:"user",parts:[{text:"use the earlier results"}]}]};
  const compactedReply=await request(toolRoute,{value:compacted});
  assert.equal(compactedReply.status,200,compactedReply.text);
  assert.deepEqual(calls.at(-1).messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["tool-one","tool-two"]);
  const pendingResult={...pendingRequest,contents:[...pendingRequest.contents,...withoutIds(pendingCall,"first result")]};
  const pendingStep=await request(toolRoute,{value:pendingResult});
  assert.equal(pendingStep.status,200,pendingStep.text);
  const [unresolvedCall]=readCalls(pendingStep);
  assert.ok(unresolvedCall);
  assert.equal(calls.length,beforeReopen+2);

  const unknown=runtime.snapshot().recoveries.find(row=>row.state==="upstream");
  assert.ok(unknown);
  const recoveringInput={...cutFinal,contents:[...cutFinal.contents,
    {role:"model",parts:[{text:"accepted partial continuation",thoughtSignature:"unsigned-data"}]},
    {role:"user",parts:[{text:"continue safely"}]},
  ]};
  assert.equal((await request(toolRoute,{value:cutFinal})).status,409);
  runtime.close();
  assert.equal(fs.existsSync(replacement.AGY_LLM_GATEWAY_CA_CERT),false);
  runtime=f.createRuntime(runtimeOptions);
  assert.equal((await runtime.action({action:"gateway-open"})).last_operation.status,"opened");
  assert.equal(runtime.snapshot().recoveries.some(row=>row.id===unknown.id),true);
  assert.equal((await request(toolRoute,{value:cutFinal})).status,409);
  const recovered=await request(toolRoute,{value:recoveringInput});
  assert.equal(recovered.status,200,recovered.text);
  assert.match(recovered.text,/copilot stream/);
  const recoveredChat=calls.at(-1);
  assert.equal(recoveredChat.tools?.[0]?.function?.name,"lookup");
  assert.deepEqual(recoveredChat.messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["tool-one","tool-two"]);
  assert.doesNotMatch(JSON.stringify(recoveredChat),/accepted partial continuation|unsigned-data/);
  const afterRecovery={...recoveringInput,contents:[...recoveringInput.contents,
    {role:"model",parts:[{text:"copilot ",thoughtSignature:"app-meta"},{text:"stream"}]},
    {role:"user",parts:[{text:"follow up"}]},
  ]};
  const further=await request(toolRoute,{value:afterRecovery});
  assert.equal(further.status,200,further.text);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/app-meta|accepted partial continuation|unsigned-data/);
  const pendingRecovery=runtime.snapshot().recoveries.find(row=>row.state==="tool");
  assert.ok(pendingRecovery);
  await runtime.action({action:"recover",confirmed:true,recovery_id:pendingRecovery.id});
  const checkpoint={...pendingResult,contents:[...pendingResult.contents,withoutIds(unresolvedCall,"unknown")[0],
    {role:"user",parts:[{text:"check the tool situation"}]},
  ]};
  const checkpointReply=await request(toolRoute,{value:checkpoint});
  assert.equal(checkpointReply.status,200,checkpointReply.text);
  assert.equal(calls.at(-1).tools,undefined);
  assert.deepEqual(calls.at(-1).messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["tool-one"]);
  assert.equal((await request(toolRoute,{value:pendingResult})).status,409);

  const detachedSignature={sessionId:"detached-signature",contents:[{role:"user",parts:[{text:"fresh gateway chat"}]}]};
  assert.equal((await request(toolRoute,{value:detachedSignature})).status,200);
  const detachedFollowup={...detachedSignature,contents:[...detachedSignature.contents,
    {role:"model",parts:[{text:"copilot stream"}]},
    {role:"model",parts:[{text:"",thoughtSignature:"app-detached-metadata"}]},
    {role:"user",parts:[{text:"continue"}]},
  ]};
  const detached=await request(toolRoute,{value:detachedFollowup});
  assert.equal(detached.status,200,detached.text);
  assert.equal(calls.at(-1).messages.find(message=>message.role==="assistant").content,"copilot stream");
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/app-detached-metadata/);
  const originalChat=calls.at(-1), beforeDetachedRejections=calls.length;
  const noSignature={...detachedFollowup,contents:detachedFollowup.contents.filter((_,index)=>index!==2)};
  assert.equal((await request(toolRoute,{value:noSignature})).status,409);
  assert.equal(calls.length,beforeDetachedRejections);
  const plainWithoutReceipt=await request(toolRoute,{value:{...noSignature,sessionId:undefined,contents:noSignature.contents.map((item,index)=>index===1
    ?{role:"model",parts:[{text:"copilot ",thought_signature:"unrecorded"},{text:"stream"}]}:item)}});
  assert.equal(plainWithoutReceipt.status,200,plainWithoutReceipt.text);
  assert.deepEqual(calls.at(-1),originalChat);
  runtime.close();
  assert.equal(runtime.snapshot().enterprise_gateway_running,false);
});

test("WebUI launch preferences are explicit, persisted after launch, and separate from the observed mode",async t=>{
  const f=fixture(t,"stopped");
  const calls=[];
  const runtime=f.createRuntime({...f.options,applicationControl:{snapshot:()=>({}),check:async()=>{},
    openAntigravityFromWeb:async(input,launch)=>{
      calls.push([input.operation,launch.mode,launch.preference]);
      return launch.mode||launch.preference?{status:"opened",mode:launch.mode||launch.preference}:{status:"launch_choice_required"};
    }}});
  assert.equal((await runtime.action({action:"web-open"})).last_operation.status,"launch_choice_required");
  assert.equal((await runtime.action({action:"web-open",launch_mode:"gateway"})).launch_preference,"gateway");
  assert.equal((await runtime.action({action:"web-open"})).last_operation.mode,"gateway");
  assert.deepEqual(calls,[["open",undefined,null],["open","gateway",null],["open",undefined,"gateway"]]);
  assert.equal(JSON.parse(fs.readFileSync(f.file,"utf8")).future,"keep");
  await assert.rejects(runtime.action({action:"web-open",launch_mode:"invalid"}),{statusCode:400});
});
test("enable is explicit, edits only CCDX settings, and never restarts a running App",async t=>{
  const f=fixture(t);assert.equal(f.runtime.snapshot().configured,false);
  await assert.rejects(f.runtime.action({action:"enable"},"http://127.0.0.1:2026"),/accept/);
  const state=await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");assert.equal(state.enabled,true);assert.equal(state.models.length,3);assert.equal(state.models_reload_required,null,"Client directory state is unknown until native discovery");
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),{future:"keep",terminal_color_theme:"pink",gemini_antigravity_enabled:true,
    gemini_antigravity_default_model:"ccdx-copilot-gemini-4-carbon-high"});
  const open=await f.runtime.action({action:"open"},"http://127.0.0.1:2026");assert.equal(open.last_operation.status,"needs_app_relaunch");assert.equal(f.calls.length,0);
  assert.equal(fs.existsSync(path.join(f.home,".gemini")),false);
});
test("a rejected first Copilot request cannot claim a Gemini conversation",async t=>{
  const f=fixture(t,"stopped");
  let copilot=0,google=0;
  const runtime=f.createRuntime({...f.options,guardSource:undefined,readToken:()=>"fixture-provider",
    client:{chatCompletions:async()=>{copilot++;throw Error("Rejected request must not be sent");}},
    googleFetch:async()=>{google++;return Response.json({native:true});}});
  await runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const user={role:"user",parts:[{text:"fixture"}]};
  const invoke=(model,contents)=>{
    const req=Readable.from([Buffer.from(JSON.stringify({model,requestType:"agent",request:{labels:{root_cascade_id:"rejected-first-fixture"},contents}}))]);
    req.method="POST";req.url="/antigravity/v1internal:generateContent";
    req.headers={host:"127.0.0.1:2026","content-type":"application/json"};req.socket={remoteAddress:"127.0.0.1"};
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const rejected=await invoke("ccdx-copilot-gemini-4-carbon-high",[user,{role:"model",parts:[{unsupported_part:true}]}]);
  assert.equal(rejected.status,400);assert.equal(copilot+google,0);
  assert.equal((await invoke("gemini-native",[user])).status,200);
  assert.equal(copilot,0);assert.equal(google,1);
  assert.equal((await invoke("ccdx-copilot-gemini-4-carbon-high",[user])).status,409);
  assert.equal(copilot,0);
});
test("a closed App can be opened through the native binary's process-local route",async t=>{
  const f=fixture(t,"stopped");await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const opened=await f.runtime.action({action:"open"},"http://127.0.0.1:2026");assert.equal(opened.last_operation.status,"opened");assert.equal(opened.app.status,"starting");
  assert.equal(f.calls[0][0],"/usr/bin/open");assert.deepEqual(f.calls[0][1],["-a","/Applications/Gemini.app","--env","CLOUD_CODE_URL=http://127.0.0.1:2026/antigravity"]);
});
test("the 2.35.2 Windows client gets one Copilot group from a flat Google catalog",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const response=await invokeAdapter({env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},
    antigravityOptions:{platform:"win32",googleFetch:async()=>Response.json({models:{native:{model:"NATIVE"}}})}},
    {url:"/antigravity/v1internal:fetchAvailableModels",headers:{host:"127.0.0.1:2026","user-agent":"antigravity/hub/2.35.2.0"},body:{}});
  assert.equal(response.status,200);
  const merged=JSON.parse(response.text),parent="ccdx-copilot-gemini-4-carbon";
  assert.deepEqual(merged.agentModelSorts[0].groups[0].modelIds,["low","medium","high"].map(effort=>parent+"-"+effort));
  assert.ok(merged.models[parent]);
  assert.deepEqual(merged.groupedModels[parent].supportedThinkingLevels.map(level=>level.thinkingSuffix),["low","medium","high"]);
});
test("pause retains a safe configured bridge and removes Copilot model access",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  await f.runtime.action({action:"open"},"http://127.0.0.1:2026");
  const state=await f.runtime.action({action:"disable"},"http://127.0.0.1:2026");assert.equal(state.configured,true);assert.equal(state.enabled,false);assert.equal(state.models.length,3);assert.ok(state.models.every(model=>model.selected));assert.equal(f.calls.length,0);
  assert.equal(state.model_groups.length,1);assert.equal(state.model_groups[0].id,"gemini-4-carbon");assert.equal(state.model_groups[0].efforts.length,3);
  assert.equal(state.last_operation,null);
  const blocked=await invokeAdapter({env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog}},{url:"/antigravity/v1internal:streamGenerateContent",headers:{host:"127.0.0.1:2026"},body:{requestType:"agent",model:state.models[0].id,request:{contents:[{role:"user",parts:[{text:"fixture"}]}]}}});
  assert.equal(blocked.status,503);
});
test("Antigravity saves a selected default atomically, supports clearing, and never starts the app",async t=>{
  const f=fixture(t),ids=f.runtime.snapshot().models.map(row=>row.id),preferred=ids[1];
  const before=fs.readFileSync(f.file,"utf8");
  for(const candidate of [ids[2],"native",false])await assert.rejects(f.runtime.action({action:"models",models:[preferred],default_model:candidate}),{statusCode:400});
  assert.equal(fs.readFileSync(f.file,"utf8"),before);
  let state=await f.runtime.action({action:"models",models:ids,default_model:preferred});
  assert.equal(state.default_model,preferred);assert.equal(state.models.find(row=>row.id===preferred).default,true);
  assert.equal(state.model_groups[0].default,true);assert.equal(JSON.parse(fs.readFileSync(f.file)).future,"keep");
  state=await f.runtime.action({action:"models",models:ids});assert.equal(state.default_model,preferred);
  state=await f.runtime.action({action:"models",models:[ids[0]]});assert.equal(state.default_model,null);
  state=await f.runtime.action({action:"models",models:ids,default_model:preferred});assert.equal(state.default_model,preferred);
  state=await f.runtime.action({action:"models",models:ids,default_model:null});assert.equal(state.default_model,null);
  assert.ok(!Object.hasOwn(JSON.parse(fs.readFileSync(f.file)),"gemini_antigravity_default_model"));assert.equal(f.calls.length,0);
});

test("Gemini management accepts only local same-origin changes",async t=>{
  const f=fixture(t),options={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},antigravityOptions:{inspect:f.options.inspect,exec:f.options.exec}};
  const headers={host:"127.0.0.1:2026","x-ccdx-dashboard":"1",origin:"http://127.0.0.1:2026"};
  const enabled=await invokeAdapter(options,{url:"/_ccdx/ui/gemini",headers,body:{action:"enable",accept_background_copilot:true}});assert.equal(enabled.status,200);assert.equal(JSON.parse(enabled.text).enabled,true);
  assert.equal((await invokeAdapter(options,{url:"/_ccdx/ui/gemini",headers:{...headers,origin:"https://example.test"},body:{action:"disable"}})).status,403);
});
test("Gemini CLI uses the same management API without selecting the Codex client",async()=>{
  const command=parseManagedCommand(["app","gemini","status","--format","json"]),calls=[];
  const result=await runManagementCommand(command,{request:async input=>{calls.push(input);return {source:"gemini_antigravity",enabled:false}},output:{isTTY:false,write(){}}});
  assert.equal(JSON.parse(result).source,"gemini_antigravity");assert.deepEqual(calls,[{path:"gemini"}]);
});
test("synced Code Assist history ignores signatures while retaining the Copilot account, model and replay fence",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const calls=[];
  let token="synthetic-antigravity-sync";
  const options={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},codexClient:{async chatCompletions(value,dispatch){
    await dispatch.onUpstreamStart();
    calls.push(value);
    return new Response('data: {"choices":[{"delta":{"content":"fixture answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }},antigravityOptions:{readToken:()=>token}};
  const model="ccdx-copilot-gemini-4-carbon-high";
  const send=(contents,root="fixture-synced",requested=model)=>invokeAdapter(options,{url:"/antigravity/v1internal:streamGenerateContent",
    headers:{host:"127.0.0.1:2026",authorization:"Bearer synthetic-google"},body:{model:requested,requestType:"agent",request:{labels:{root_cascade_id:root},contents}}});
  const user=text=>({role:"user",parts:[{text}]});
  const initial=user("start fixture");
  assert.equal((await send([initial,{role:"model",parts:[{text:"existing unsigned answer"}]},user("continue legacy")])).status,200);
  const synced=[initial,{role:"model",parts:[{text:"fixture answer",thoughtSignature:"fixture-sync-signature"},
    {thought_signature:"fixture-meta"}]},user("continue fixture")];
  const accepted=await send(synced);
  assert.equal(accepted.status,200,accepted.text);
  assert.equal(calls.length,2);
  assert.equal(calls[1].reasoning_effort,"high");
  assert.deepEqual(calls[1].messages,[{role:"user",content:"start fixture"},{role:"assistant",content:"fixture answer"},{role:"user",content:"continue fixture"}]);
  assert.doesNotMatch(JSON.stringify(calls),/fixture-sync-signature|fixture-meta/);
  assert.equal((await send(synced,"fixture-synced","ccdx-copilot-gemini-4-carbon-medium")).status,409);
  const conflictingSignatures=structuredClone(synced);
  conflictingSignatures[1].parts[0].thought_signature="conflicting";
  assert.equal((await send(conflictingSignatures)).status,409);
  const signedTool=[initial,{role:"model",parts:[{thoughtSignature:"unverified-tool",functionCall:{name:"read_file",id:"unissued",args:{}}}]},
    {role:"user",parts:[{functionResponse:{name:"read_file",id:"unissued",response:{}}}]}];
  assert.equal((await send(signedTool)).status,400);
  token="different-synthetic-account";
  assert.equal((await send(synced)).status,409);
  assert.equal(calls.length,2);
});
test("Code Assist children can run while their parent waits for a verified tool result", async t => {
  const f = fixture(t);
  await f.runtime.action({ action: "enable", accept_background_copilot: true }, "http://127.0.0.1:2026");
  const sent = [];
  const options = { env: {}, dashboardOptions: { home: f.home }, codexModelRegistry: { models: catalog },
    antigravityOptions: { readToken: () => "synthetic-child-isolation" }, codexClient: {
      async chatCompletions(body, dispatch) {
        await dispatch.onUpstreamStart();
        sent.push(body);
        const choice = sent.length === 1 ? { delta: { tool_calls: [{ index: 0, id: "parent-call", type: "function",
          function: { name: "lookup", arguments: "{}" } }] }, finish_reason: "tool_calls" }
          : { delta: { content: "completed" }, finish_reason: "stop" };
        return new Response('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
      },
    } };
  const send = (cascade_id, contents) => invokeAdapter(options, { url: "/antigravity/v1internal:streamGenerateContent",
    headers: { host: "127.0.0.1:2026", authorization: "Bearer synthetic-google" }, body: {
      model: "ccdx-copilot-gemini-4-carbon-high", requestType: "agent", request: {
        sessionId: "shared-launch", labels: { root_cascade_id: "parent", cascade_id }, contents,
        tools: [{ functionDeclarations: [{ name: "lookup" }] }],
      },
    } });
  const user = text => ({ role: "user", parts: [{ text }] });
  const first = user("parent input");
  assert.match((await send("parent", [first])).text, /parent-call/);
  const children = await Promise.all(['left', 'right'].map(id => send(id, [user(id + " input")])));
  for (const child of children) assert.match(child.text, /"finishReason":"STOP"/);
  const follow = [first, { role: "model", parts: [{ functionCall: { id: "parent-call", name: "lookup", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { id: "parent-call", name: "lookup", response: { value: 1 } } }] }];
  assert.match((await send("parent", follow)).text, /"finishReason":"STOP"/);
  assert.equal((await send("parent", follow)).status, 409);
  assert.equal(sent.length, 4);
  assert.equal(sent.at(-1).messages.at(-1).tool_call_id, "parent-call");
});

test("new Copilot Code Assist tool history survives runtime replacement and blocks a submitted result replay",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const sent=[];
  const options={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},codexClient:{async chatCompletions(value,dispatch){
    await dispatch.onUpstreamStart();sent.push(value);
    const choice=sent.length===1?{delta:{tool_calls:[{index:0,id:"issued-fixture",type:"function",
      function:{name:"read_file",arguments:'{"path":"fixture-note"}'}}]},finish_reason:"tool_calls"}:
      {delta:{content:"confirmed after restart"},finish_reason:"stop"};
    return new Response('data: '+JSON.stringify({choices:[choice]})+'\n\ndata: [DONE]\n\n');
  }},antigravityOptions:{readToken:()=>"synthetic-durable-code-assist"}};
  const send=(contents,requestType="agent")=>invokeAdapter(options,{url:"/antigravity/v1internal:streamGenerateContent",
    headers:{host:"127.0.0.1:2026",authorization:"Bearer synthetic-google"},body:{model:requestType==="agent"?"ccdx-copilot-gemini-4-carbon-high":"discovery-model",requestType,request:{
      labels:{root_cascade_id:"fixture-new-durable-code-assist"},tools:[{functionDeclarations:[{name:"read_file"}]}],contents}}});
  const user={role:"user",parts:[{text:"fixture start"}]};
  const receipt=[user,{role:"model",parts:[{functionCall:{name:"read_file",args:{path:"fixture-note"}},thoughtSignature:"client-added"}]},
    {role:"user",parts:[{functionResponse:{name:"read_file",response:{value:"confirmed"}}}]}];
  const first=await send([user]);
  assert.equal(first.status,200,first.text);assert.match(first.text,/issued-fixture/);
  const next=await send(receipt);
  assert.equal(next.status,200,next.text);assert.match(next.text,/confirmed after restart/);
  assert.deepEqual(sent.at(-1).messages.filter(item=>item.role==="tool").map(item=>item.tool_call_id),["issued-fixture"]);
  const journalRecords=()=>{
    const journal=new DatabaseSync(path.join(path.dirname(f.file),"antigravity-continuation.sqlite"),{readOnly:true});
    try{return journal.prepare("SELECT * FROM records ORDER BY rowid").all();}
    finally{journal.close();}
  };
  const beforeCompaction=journalRecords();
  assert.ok(beforeCompaction.length);
  const compacted=await send([...receipt,{role:"model",parts:[{text:"confirmed after restart"}]},user],"summarization");
  assert.equal(compacted.status,200,compacted.text);
  assert.deepEqual(sent.at(-1).messages.filter(item=>item.role==="tool").map(item=>item.tool_call_id),["issued-fixture"]);
  assert.equal(sent.at(-1).reasoning_effort,"high");
  assert.equal(sent.at(-1).tools,undefined);
  assert.equal((await send(receipt)).status,409);
  const changed=structuredClone(receipt);
  changed.at(-1).parts[0].functionResponse.response.value="forged";
  changed.push({role:"model",parts:[{text:"confirmed after restart"}]}, {role:"user",parts:[{text:"next turn"}]});
  assert.equal((await send(changed,"checkpoint")).status,409);
  assert.equal((await send(changed)).status,409);
  assert.deepEqual(journalRecords(),beforeCompaction);
  assert.equal(sent.length,3);
});
test("a Code Assist checkpoint leaves the verified pending batch for ordinary submission",async t=>{
  const f=fixture(t),sent=[];
  const runtime=f.createRuntime({...f.options,guardSource:undefined,readToken:()=>"fixture-token",client:{async chatCompletions(value,dispatch){
    await dispatch.onUpstreamStart();sent.push(value);
    const choice=sent.length===1?{message:{tool_calls:[{id:"legacy-issue",type:"function",function:{name:"read_file",arguments:"{}"}}]},finish_reason:"tool_calls"}:
      {message:{content:"compacted"},finish_reason:"stop"};
    return Response.json({choices:[choice]});
  }}});
  await runtime.action({action:"enable",accept_background_copilot:true});
  const model="ccdx-copilot-gemini-4-carbon-high", user={role:"user",parts:[{text:"fixture"}]};
  const send=(contents,requestType="agent",root="fixture-legacy")=>{
    const req=Readable.from([JSON.stringify({model:requestType==="agent"?model:"discovery-model",requestType,request:{
      labels:{root_cascade_id:root},tools:[{functionDeclarations:[{name:"read_file"}]}],contents}})]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:generateContent",socket:{remoteAddress:"127.0.0.1"},
      headers:{host:"127.0.0.1:2026","content-type":"application/json",authorization:"Bearer fixture-google"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  assert.equal((await send([user])).status,200);
  const history=[user,{role:"model",parts:[{thoughtSignature:"client-added",functionCall:{name:"read_file",args:{}}}]},
    {role:"user",parts:[{functionResponse:{name:"read_file",response:{value:"confirmed"}}}]}];
  const journalRecords=()=>{
    const journal=new DatabaseSync(path.join(path.dirname(f.file),"antigravity-continuation.sqlite"),{readOnly:true});
    try{return journal.prepare("SELECT * FROM records WHERE kind IN ('attempt','submitted') ORDER BY rowid").all();}finally{journal.close();}
  };
  const before=journalRecords();
  const command={role:"user",parts:[{text:"summarize the settled prefix"}]};
  const incomplete=await send([...history.slice(0,2),command],"checkpoint");
  assert.equal(incomplete.status,409,incomplete.text);
  const checkpoint=await send([...history,command],"checkpoint");
  assert.equal(checkpoint.status,200,checkpoint.text);
  assert.deepEqual(sent.at(-1).messages,[{role:"user",content:"fixture"},{role:"user",content:"summarize the settled prefix"}]);
  assert.equal(sent.at(-1).tools,undefined);
  assert.deepEqual(journalRecords(),before);
  const wrapped=JSON.parse(checkpoint.text).response.candidates[0].content.parts.map(part=>part.text).join("");
  assert.match(wrapped,/<!--ccdx-pending:[a-f0-9]{32}-->/);
  const continuation=[{role:"user",parts:[{text:wrapped}]}];
  const resumed=await send(continuation);
  assert.equal(resumed.status,200,resumed.text);
  assert.equal(sent.at(-1).messages.find(item=>item.role==="tool").tool_call_id,"legacy-issue");
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/ccdx-pending/);
  assert.equal((await send(continuation)).status,409);
  history.push({role:"model",parts:[{text:"compacted"}]},user);
  const valid=await send(history,"checkpoint");
  assert.equal(valid.status,200,valid.text);
  assert.equal(sent.at(-1).messages.find(item=>item.role==="tool").tool_call_id,"legacy-issue");
  assert.equal(sent.at(-1).tools,undefined);
  assert.equal((await send(history,"checkpoint","another-scope")).status,400);
  history[1].parts[0].functionCall.args={changed:true};
  assert.equal((await send(history,"checkpoint")).status,400);
  assert.equal(sent.length,4);
});
test("an already bound legacy Code Assist conversation keeps its text while skipping unrecorded tools",async t=>{
  const f=fixture(t),sent=[];
  await f.runtime.action({action:"enable",accept_background_copilot:true});
  const home={home:f.home,env:{}},model="ccdx-copilot-gemini-4-carbon-high",root="bound-before-tool-journal";
  const token="fixture-legacy-conversation-owner",profile="codex:"+githubTokenFingerprint(token);
  const label={root_cascade_id:root},guard=createConversationSourceGuard(home),signal=new AbortController().signal;
  const salt=readClientGatewayKeys({...home,create:false}).codex;
  await guard("gemini",profile,{messages:[]},{session_id:root},salt);
  await createAntigravityBindings(home,guard).prepare({model,request:{labels:label}},profile,1)(signal);
  let refuseFirstRecovery=true;
  const options={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:catalog},codexClient:{async chatCompletions(body,dispatch){
    await dispatch.onUpstreamStart();sent.push(body);
    if(refuseFirstRecovery&&body.messages.at(-1)?.content==="Continue in this conversation."){
      refuseFirstRecovery=false;return Response.json({error:{message:"fixture rejection"}},{status:422});
    }
    const tool=body.messages.at(-1)?.content==="Read a new file now.";
    const message=tool?{tool_calls:[{id:"new-verified-call",type:"function",function:{name:"read_file",arguments:"{}"}}]}:
      {content:"the confirmed text was retained"};
    return Response.json({choices:[{message,finish_reason:tool?"tool_calls":"stop"}]});
  }},antigravityOptions:{readToken:()=>token}};
  const send=(contents,requestType="agent",id=root)=>invokeAdapter(options,{url:"/antigravity/v1internal:generateContent",
    headers:{host:"127.0.0.1:2026",authorization:"Bearer fixture-google"},body:{model,requestType,request:{labels:{root_cascade_id:id},
      tools:[{functionDeclarations:[{name:"read_file"}]}],contents}}});
  const user=text=>({role:"user",parts:[{text}]});
  const modelText=text=>({role:"model",parts:[{text}]});
  const old=[user("old user instruction"),{role:"model",parts:[{text:"old confirmed response"},
    {functionCall:{id:"unrecorded-call",name:"read_file",args:{path:"old-unverified-argument"}},thoughtSignature:"client metadata"}]},
    {role:"user",parts:[{functionResponse:{id:"unrecorded-call",name:"read_file",response:{result:"old-unverified-result"}}}]},modelText("old confirmed conclusion")];
  const recovery=user("Continue in this conversation."),start=[...old,recovery];
  assert.equal((await send(start,"agent","unknown-root")).status,400);
  assert.equal((await send(old.slice(0,-1))).status,400);
  assert.equal(sent.length,0);
  const compact=await send([...old,user("Summarize the confirmed history.")],"checkpoint");
  assert.equal(compact.status,200,compact.text);
  assert.equal((await send(start)).status,422);
  const recovered=await send(start);
  assert.equal(recovered.status,200,recovered.text);
  assert.match(recovered.text,/confirmed text was retained/);
  for(const body of sent){
    assert.equal(body.tools,undefined);
    assert.match(JSON.stringify(body.messages),/old user instruction.*old confirmed response.*old confirmed conclusion/);
    assert.doesNotMatch(JSON.stringify(body),/unrecorded-call|old-unverified/);
  }
  assert.equal((await send(start)).status,409);
  assert.equal((await send([recovery])).status,409);
  assert.equal(sent.length,3);

  // The App replaced the leftmost prefix, while retaining the old tool group
  // and the new confirmed turn. Only that saved legacy suffix is omitted.
  const next=[user("summary of the older prefix"),...old.slice(1),recovery,modelText("the confirmed text was retained"),user("Read a new file now.")];
  const tool=await send(next);
  assert.equal(tool.status,200,tool.text);assert.match(tool.text,/new-verified-call/);
  assert.equal(sent.at(-1).tools[0].function.name,"read_file");
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/unrecorded-call|old-unverified/);
  const newReceipt=[...next,{role:"model",parts:[{functionCall:{id:"new-verified-call",name:"read_file",args:{}}}]},
    {role:"user",parts:[{functionResponse:{id:"new-verified-call",name:"read_file",response:{ok:true}}}]}];
  assert.equal((await send(newReceipt)).status,200);
  assert.equal(sent.at(-1).messages.find(message=>message.role==="tool").tool_call_id,"new-verified-call");
  assert.equal((await send(newReceipt)).status,409);
  const forged=structuredClone(newReceipt);
  forged.at(-1).parts[0].functionResponse.response.ok=false;
  forged.push(modelText("the confirmed text was retained"),user("continue"));
  assert.equal((await send(forged)).status,409);
  assert.equal(sent.length,5);

  const intact=[...old,...newReceipt.slice(old.length),modelText("the confirmed text was retained"),user("Continue with the recorded result.")];
  const idless=structuredClone(intact);
  for(const part of idless.flatMap(item=>item.parts)){
    if(part.functionCall)delete part.functionCall.id;
    if(part.functionResponse)delete part.functionResponse.id;
  }
  const changedText=structuredClone(idless);
  changedText[0].parts[0].text="changed old user instruction";
  assert.equal((await send(changedText)).status,400);
  assert.equal(sent.length,5);
  const afterSwitch=await send(idless);
  assert.equal(afterSwitch.status,200,afterSwitch.text);
  assert.deepEqual(sent.at(-1).messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),["new-verified-call"]);
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/old-unverified/);
  assert.equal((await send(intact)).status,409);
  const changedResult=structuredClone(idless);
  changedResult.at(-3).parts[0].functionResponse.response.ok=false;
  changedResult[changedResult.length-1]=user("Continue with this altered result.");
  assert.equal((await send(changedResult)).status,409);
  assert.equal(sent.length,6);
});
test("the three Antigravity entry points share Copilot receipts and dispatch decisions in all six directions",async t=>{
  const f=fixture(t,"stopped"), sent=[];
  const model="ccdx-copilot-gemini-4-carbon-high";
  let gateway;
  const runtime=f.createRuntime({...f.options,guardSource:undefined,readToken:()=>"fixture-cross-entry-account",
    applicationControl:{snapshot:()=>({}),check:async()=>{},openStandaloneAntigravity:async prepare=>{
      gateway=await prepare({version:"2.37.0"});return{status:"opened"};
    }},googleFetch:()=>assert.fail("A bound Copilot conversation cannot dispatch to Google"),
    client:{async chatCompletions(value,dispatch){
      await dispatch.onUpstreamStart();sent.push(value);
      const tool=value.messages.length===1;
      const message=tool?{tool_calls:[{id:`cross-entry-${sent.length}`,type:"function",function:{name:"read_file",arguments:"{}"}}]}:
        {content:"verified fixture reply"};
      return Response.json({choices:[{message,finish_reason:tool?"tool_calls":"stop"}]});
    }}
  });
  await runtime.action({action:"enable",accept_background_copilot:true});
  await runtime.action({action:"gateway-open"});
  const codeAssist=(agent,request)=>{
    const req=Readable.from([JSON.stringify({model,requestType:"agent",request})]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:generateContent",socket:{remoteAddress:"127.0.0.1"},
      headers:{host:"127.0.0.1:2026","content-type":"application/json",authorization:"Bearer fixture-google","user-agent":agent}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const tls=request=>new Promise((resolve,reject)=>{
    const env=gateway.environment;
    const req=httpsRequest(new URL(`/v1beta/models/${model}:generateContent`,env.AGY_LLM_GATEWAY_URL),
      {ca:fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),agent:false,method:"POST",signal:AbortSignal.timeout(6000),
       headers:{authorization:"Bearer "+env.AGY_LLM_GATEWAY_API_KEY,"content-type":"application/json"}},res=>{
        let text="";res.setEncoding("utf8");res.on("data",chunk=>text+=chunk);
        res.on("error",reject);res.on("end",()=>resolve({status:res.statusCode,text}));
      });
    req.on("error",reject);req.end(JSON.stringify(request));
  });
  const entries=[request=>codeAssist("antigravity/hub/2.37.0",request),tls,request=>codeAssist("gemini/1.150.3.1601",request)];
  const user=text=>({role:"user",parts:[{text}]});
  for(const [from,open] of entries.entries())for(const [to,continueIn] of entries.entries()){
    if(from===to)continue;
    const pair=`${from}-${to}`, before=sent.length;
    const request={sessionId:`fixture-session-${pair}`,labels:{root_cascade_id:`fixture-root-${pair}`},
      tools:[{functionDeclarations:[{name:"read_file"}]}],contents:[user("fixture start")]};
    const first=await open(request);
    assert.equal(first.status,200,first.text);
    const response=JSON.parse(first.text);
    const issued=(response.response??response).candidates[0].content.parts[0].functionCall;
    const receipt=[...request.contents,{role:"model",parts:[{functionCall:issued,thoughtSignature:"client metadata"}]},
      {role:"user",parts:[{functionResponse:{id:issued.id,name:issued.name,response:{verified:pair}}}]}];
    assert.equal((await open({...request,contents:receipt})).status,200);
    const journal=new DatabaseSync(path.join(path.dirname(f.file),"antigravity-continuation.sqlite"),{readOnly:true});
    try{
      const receipts=()=>journal.prepare("SELECT id,state,body FROM records WHERE kind='submitted' ORDER BY id").all();
      const original=receipts();
      const next=[...receipt,{role:"model",parts:[{text:"verified fixture reply"}]},user("continue on a new entry")];
      const idless=structuredClone(next);
      delete idless[1].parts[0].functionCall.id;delete idless[2].parts[0].functionResponse.id;
      const continued=await continueIn({...request,contents:idless});
      assert.equal(continued.status,200,continued.text);
      assert.deepEqual(sent.at(-1).messages.filter(item=>item.role==="tool").map(item=>item.tool_call_id),[issued.id]);
      const replay=await open({...request,contents:next});
      assert.equal(replay.status,409,replay.text);
      assert.match(replay.text,/already received/);
      assert.deepEqual(receipts(),original);
      assert.equal(sent.length,before+3);
    }finally{journal.close();}
  }
});
test("switching a Copilot conversation to Google explains how to continue on its original model",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  let googleCalls=0,copilotCalls=0;
  const models={data:["hydrogen","neon"].map(name=>({...catalog.data[0],id:"gemini-4-"+name,name:"Gemini 4 "+name[0].toUpperCase()+name.slice(1)}))};
  const options={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models},codexClient:{chatCompletions:async(_value,dispatch)=>{await dispatch.onUpstreamStart();copilotCalls++;return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')}},
    antigravityOptions:{googleFetch:async()=>{googleCalls++;return Response.json({})}}};
  const original="ccdx-copilot-gemini-4-hydrogen-medium";
  const request={requestType:"agent",model:original,request:{labels:{root_cascade_id:"fixture-root"},contents:[{role:"user",parts:[{text:"private fixture"}]}]}};
  const send=body=>invokeAdapter(options,{url:"/antigravity/v1internal:streamGenerateContent",headers:{host:"127.0.0.1:2026"},body});
  const first=await send(request);
  assert.equal(first.status,200);
  assert.match(first.text,/"finishReason":"STOP"/);
  const switched={...request,model:"gemini-4-neon-high"};
  const rejected=await send(switched);
  assert.equal(rejected.status,409);
  const {error}=JSON.parse(rejected.text);
  assert.equal(error.code,"ccdx_conversation_source_changed");
  assert.match(error.message,/Gemini 4 Hydrogen.*Copilot.*Medium/);
  assert.match(error.message,/Select that Copilot model in the original Antigravity conversation/);
  assert.doesNotMatch(error.message,/fixture-root|private fixture/);
  assert.equal(copilotCalls,1);assert.equal(googleCalls,0);
  const saved=fs.readFileSync(f.file,"utf8");
  fs.writeFileSync(f.file,JSON.stringify({...JSON.parse(saved),gemini_antigravity_models:["ccdx-copilot-gemini-4-neon-high"]}));
  const hidden=await send(switched);
  assert.equal(hidden.status,409);
  assert.match(JSON.parse(hidden.text).error.message,/CCDX WebUI → Antigravity.*click Sync settings/);
  fs.writeFileSync(f.file,saved);
  const resumed=await send({...request,request:{...request.request,contents:[...request.request.contents,
    {role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"continue here"}]}]}});
  assert.equal(resumed.status,200,resumed.text);
  assert.match(resumed.text,/"finishReason":"STOP"/);
  assert.equal(copilotCalls,2);assert.equal(googleCalls,0);
  assert.equal((await send({...switched,request:{...switched.request,labels:{root_cascade_id:"new-native-conversation"}}})).status,200);
  assert.equal(googleCalls,1);
  const stored=fs.readFileSync(path.join(path.dirname(f.file),"conversation-sources.json"),"utf8");assert.doesNotMatch(stored,/private fixture|fixture-root/);
});

test("saving model choices leaves the App catalog unchanged until sync and keeps its model enums across restart",async t=>{
  const f=fixture(t);
  const models=["gemini-3.8-flash","gemini-4-hydrogen","gemini-4-neon"].map(id=>({...catalog.data[0],id}));
  let upstreamModels=models;
  const native={models:{"gemini-4-neon-high":{model:"NATIVE_NEON",displayName:"Google Neon"}},defaultAgentModelId:"gemini-4-neon-high"};
  const options={...f.options,models:()=>({data:upstreamModels}),googleFetch:async()=>Response.json(native)};
  let runtime=f.createRuntime(options);
  await runtime.action({action:"enable",accept_background_copilot:true});
  const flash="ccdx-copilot-gemini-3.8-flash-low",hydrogen="ccdx-copilot-gemini-4-hydrogen-medium",neon="ccdx-copilot-gemini-4-neon-high";
  const hydrogenGroup="ccdx-copilot-gemini-4-hydrogen";
  const selected=[flash,"ccdx-copilot-gemini-3.8-flash-medium",hydrogen,hydrogenGroup+"-high",neon];
  const trimmed=selected.slice(2);
  const readCatalog=async()=>{
    const req=Readable.from(["{}"]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:fetchAvailableModels",headers:{host:"127.0.0.1:2026",
      "content-type":"application/json","user-agent":"antigravity/hub/2.37.0"},socket:{remoteAddress:"127.0.0.1"}});
    const response=await invokeAdapterRequest({},req,runtime.handle);
    assert.equal(response.status,200,response.text);
    return JSON.parse(response.text);
  };
  await runtime.action({action:"models",models:selected,default_model:neon});
  const initial=await readCatalog();
  assert.equal(initial.defaultAgentModelId,neon);
  const saved=await runtime.action({action:"save-models",models:trimmed,default_model:hydrogen});
  assert.deepEqual(saved.selected_models,selected);
  assert.equal(saved.default_model,neon);
  assert.equal(saved.pending_catalog.default_model,hydrogen);
  assert.deepEqual(await readCatalog(),initial);
  runtime.close();
  runtime=f.createRuntime(options);
  assert.deepEqual(runtime.snapshot().pending_catalog.selected_models,trimmed);
  upstreamModels=models.filter(row=>row.id!=="gemini-4-hydrogen");
  await assert.rejects(runtime.action({action:"sync-models"}),/no longer available/);
  assert.deepEqual(runtime.snapshot().selected_models,selected);
  upstreamModels=[...models].reverse();
  const active=await runtime.action({action:"sync-models"});
  assert.equal(active.pending_catalog,null);
  assert.deepEqual(active.selected_models,trimmed);
  const synced=await readCatalog();
  assert.equal(synced.defaultAgentModelId,hydrogen);
  assert.equal(Object.hasOwn(synced.models,flash),false);
  assert.equal(synced.models[hydrogen].model,initial.models[hydrogen].model);
  assert.equal(synced.models[hydrogenGroup].model,initial.models[hydrogenGroup].model);
  assert.equal(synced.models[neon].model,initial.models[neon].model);
  assert.deepEqual(synced.models["gemini-4-neon-high"],native.models["gemini-4-neon-high"]);
  await runtime.action({action:"save-models",models:selected});
  await runtime.action({action:"sync-models"});
  assert.equal((await readCatalog()).models[flash].model,initial.models[flash].model);

  const identifierPath=path.join(path.dirname(f.file),"antigravity-catalog-identifiers.json");
  const identifiers=JSON.parse(fs.readFileSync(identifierPath,"utf8"));
  const occupied=new Set(Object.values(identifiers));
  for(let n=500;n<600;n++)if(!occupied.has(`MODEL_PLACEHOLDER_M${n}`))identifiers[`ccdx-copilot-gemini-retired-${n}`]=`MODEL_PLACEHOLDER_M${n}`;
  fs.writeFileSync(identifierPath,JSON.stringify(identifiers));
  upstreamModels=[...upstreamModels,{...catalog.data[0],id:"gemini-4-unassigned"}];
  const unassigned="ccdx-copilot-gemini-4-unassigned-high";
  await runtime.action({action:"save-models",models:[...selected,unassigned],default_model:unassigned});
  await runtime.action({action:"sync-models"});
  const bounded=await readCatalog();
  assert.equal(bounded.defaultAgentModelId,native.defaultAgentModelId);
  assert.ok(bounded.models[neon]);
  assert.deepEqual(bounded.models["gemini-4-neon-high"],native.models["gemini-4-neon-high"]);
  assert.equal(Object.hasOwn(bounded.models,unassigned),false);
  assert.equal(runtime.snapshot().google_models_omitted,1);
  assert.deepEqual(runtime.snapshot().catalog_slots,{used:100,capacity:100,valid:true,warning:true});
  assert.equal(runtime.snapshot().default_model_unavailable,true);
  assert.equal(runtime.snapshot().catalog_reload.google,false);
});

test("the first sync after upgrading reserves the previous picker's numbers before an App catalog read",async t=>{
  const f=fixture(t);
  const models={data:[{...catalog.data[0],id:"gemini-3.8-flash"},{...catalog.data[0],id:"gemini-4-neon"}]};
  const flash="ccdx-copilot-gemini-3.8-flash-low",neon="ccdx-copilot-gemini-4-neon-high";
  const native={models:{"gemini-4-neon-high":{model:"NATIVE_NEON"}}};
  const old=mergeAntigravityModels(native,models,[flash,neon],null,[],true);
  await f.runtime.action({action:"enable",accept_background_copilot:true});
  const saved=JSON.parse(fs.readFileSync(f.file,"utf8"));
  delete saved.gemini_antigravity_default_model;
  saved.gemini_antigravity_models=[flash,neon];
  fs.writeFileSync(f.file,JSON.stringify(saved));
  const options={...f.options,models:()=>models,googleFetch:async()=>Response.json(native)};
  const beforeRead=f.createRuntime(options);
  await beforeRead.action({action:"save-models",models:[neon]});
  await beforeRead.action({action:"sync-models"});
  beforeRead.close();
  const reopened=f.createRuntime(options);
  const req=Readable.from(["{}"]);
  Object.assign(req,{method:"POST",url:"/antigravity/v1internal:fetchAvailableModels",
    headers:{host:"127.0.0.1:2026","content-type":"application/json","user-agent":"antigravity/hub/2.37.0"},
    socket:{remoteAddress:"127.0.0.1"}});
  const result=await invokeAdapterRequest({},req,reopened.handle);
  assert.equal(result.status,200,result.text);
  const appeared=JSON.parse(result.text);
  assert.equal(appeared.models[neon].model,old.models[neon].model);
  assert.equal(Object.hasOwn(appeared.models,flash),false);
  assert.deepEqual(appeared.models["gemini-4-neon-high"],native.models["gemini-4-neon-high"]);
});

test("an existing Copilot conversation switches Copilot models seamlessly while sharing Gemini 4 reasoning_opaque, isolating other families, and keeping source/account guards",async t=>{
  const f=fixture(t), carbon="ccdx-copilot-gemini-4-carbon-high", carbonLow="ccdx-copilot-gemini-4-carbon-low", hydrogen="ccdx-copilot-gemini-4-hydrogen-high", gemini3="ccdx-copilot-gemini-3.1-pro-high";
  const all={data:[catalog.data[0],{...catalog.data[0],id:"gemini-4-hydrogen"},{...catalog.data[0],id:"gemini-3.1-pro"}]};
  const dispatched=[];
  let token="fixture-credential";
  const runtime=f.createRuntime({...f.options,env:{...f.options.env,CCDX_ANTIGRAVITY_GEMINI4_REASONING_REUSE:"1"},guardSource:undefined,readToken:()=>token,
    models:()=>all,client:{async chatCompletions(value,dispatch){
      await dispatch.onUpstreamStart();
      dispatched.push(value);
      if(dispatched.length===1)return Response.json({choices:[{finish_reason:"tool_calls",message:{
        reasoning_opaque:"carbon-sealed",
        tool_calls:[{id:"call_carbon",type:"function",function:{name:"lookup",arguments:'{"q":"carbon"}'}}],
      }}]});
      if(dispatched.length===2)return Response.json({choices:[{finish_reason:"tool_calls",message:{
        reasoning_opaque:"hydrogen-sealed",
        tool_calls:[{id:"call_hydrogen",type:"function",function:{name:"lookup",arguments:'{"q":"hydrogen"}'}}],
      }}]});
      if(dispatched.length===3)return Response.json({choices:[{finish_reason:"tool_calls",message:{
        reasoning_opaque:"gemini3-sealed",
        tool_calls:[{id:"call_gemini3",type:"function",function:{name:"lookup",arguments:'{"q":"gemini3"}'}}],
      }}]});
      return Response.json({choices:[{finish_reason:"stop",message:{content:"ok"}}]});
    }},
  });
  await runtime.action({action:"enable",accept_background_copilot:true});
  assert.equal(Object.hasOwn(runtime.snapshot(),"model_switches"),false);
  await assert.rejects(runtime.action({action:"confirm-model-switch"}),/Unknown Gemini operation/);
  await assert.rejects(runtime.action({action:"confirm-model-switch",model_switch_id:"a".repeat(32)}),/Invalid Gemini operation/);
  const send=(model,contents,id="existing")=>{
    const body={model,requestType:"agent",request:{labels:{root_cascade_id:id},
      tools:[{functionDeclarations:[{name:"lookup"}]}],contents}};
    const req=Readable.from([JSON.stringify(body)]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:generateContent",headers:{host:"127.0.0.1:2026",
      authorization:"Bearer native-client-token","content-type":"application/json"},socket:{remoteAddress:"127.0.0.1"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const turn1=[{role:"user",parts:[{text:"start"}]}];
  assert.equal((await send(carbon,turn1)).status,200);
  const turn2=[...turn1,
    {role:"model",parts:[{functionCall:{id:"call_carbon",name:"lookup",args:{q:"carbon"}}}]},
    {role:"user",parts:[{functionResponse:{id:"call_carbon",name:"lookup",response:{ok:1}}}]}];
  const switched=await send(hydrogen,turn2);
  assert.equal(switched.status,200,switched.text);
  assert.equal(dispatched[1].model,"gemini-4-hydrogen");
  assert.equal(dispatched[1].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"carbon-sealed");
  const turn3=[...turn2,
    {role:"model",parts:[{functionCall:{id:"call_hydrogen",name:"lookup",args:{q:"hydrogen"}}}]},
    {role:"user",parts:[{functionResponse:{id:"call_hydrogen",name:"lookup",response:{ok:2}}}]}];
  const switchedFamily=await send(gemini3,turn3);
  assert.equal(switchedFamily.status,200,switchedFamily.text);
  assert.equal(dispatched[2].model,"gemini-3.1-pro");
  assert.deepEqual(dispatched[2].messages.filter(message=>message.role==="assistant").map(message=>message.reasoning_opaque),[undefined,undefined]);
  const turn4=[...turn3,
    {role:"model",parts:[{functionCall:{id:"call_gemini3",name:"lookup",args:{q:"gemini3"}}}]},
    {role:"user",parts:[{functionResponse:{id:"call_gemini3",name:"lookup",response:{ok:3}}}]}];
  const switchedBack=await send(carbonLow,turn4);
  assert.equal(switchedBack.status,200,switchedBack.text);
  assert.equal(dispatched[3].model,"gemini-4-carbon");
  assert.equal(dispatched[3].reasoning_effort,"low");
  const assistants=dispatched[3].messages.filter(message=>message.role==="assistant");
  assert.equal(assistants[0]?.reasoning_opaque,"carbon-sealed");
  assert.equal(assistants[1]?.reasoning_opaque,"hydrogen-sealed");
  assert.equal(assistants[2]?.reasoning_opaque,undefined);
  const googleSwitch=await send("gemini-3.8-flash-tiered",[...turn4,{role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"google"}]}]);
  assert.equal(googleSwitch.status,409,googleSwitch.text);
  assert.match(googleSwitch.text,/ccdx_conversation_source_changed/);
  token="different-github-account-token";
  const otherAccount=await send(hydrogen,[...turn4,{role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"other account"}]}]);
  assert.equal(otherAccount.status,409,otherAccount.text);
  assert.match(otherAccount.text,/ccdx_conversation_source_changed/);
});

test("a pre-upgrade Copilot SQLite conversation shares Gemini 4 reasoning_opaque while isolating other families",async t=>{
  const f=fixture(t), home={home:f.home,env:f.options.env};
  const carbon="ccdx-copilot-gemini-4-carbon-high", hydrogen="ccdx-copilot-gemini-4-hydrogen-high", gemini3="ccdx-copilot-gemini-3.1-pro-high";
  const all={data:[catalog.data[0],{...catalog.data[0],id:"gemini-4-hydrogen"},{...catalog.data[0],id:"gemini-3.1-pro"}]};
  const token="pre-upgrade-copilot-token", session="pre-upgrade-session";
  const dispatched=[];
  const runtime=f.createRuntime({...f.options,env:{...f.options.env,CCDX_ANTIGRAVITY_GEMINI4_REASONING_REUSE:"1"},guardSource:undefined,readToken:()=>token,
    models:()=>all,client:{async chatCompletions(value,dispatch){
      await dispatch.onUpstreamStart();
      dispatched.push(value);
      return Response.json({choices:[{finish_reason:"stop",message:{content:"ok"}}]});
    }},
  });
  await runtime.action({action:"enable",accept_background_copilot:true});
  const salt=readClientGatewayKeys({...home,create:false}).codex;
  const legacyGuard=createConversationSourceGuard(home), legacyProfile="codex:"+githubTokenFingerprint(token);
  const owner="github-credential:"+githubTokenFingerprint(token);
  const lead=[{role:"user",parts:[{text:"before upgrade"}]}];
  const carbonBody={model:carbon,requestType:"agent",request:{labels:{root_cascade_id:session},contents:lead}};
  await legacyGuard("gemini",legacyProfile,{messages:[]},{session_id:session},salt);
  await createAntigravityBindings(home,legacyGuard).prepare(carbonBody,legacyProfile,1)(new AbortController().signal);
  // Seed a pre-upgrade SQLite conversation bound only under [owner, carbon, "cascade:..."] with no channel alias or proof.model.
  const store=createAntigravityContinuationStore(home);
  try{
    const continuation=createAntigravityContinuation(store);
    const legacyIdentity=store.conversation(owner,carbon,["cascade:"+session]);
    const turn=continuation.prepare(legacyIdentity.scope,owner,{contents:lead},legacyIdentity.aliases,true,undefined,{codeAssist:true,model:carbon});
    turn.begin({messages:[{role:"user",content:"before upgrade"}]},undefined,{atDispatch:true});
    turn.finish([{id:"legacy_call",name:"lookup",args:{q:"old"}}],{value:"legacy-carbon-sealed",ids:["legacy_call"]});
  }finally{store.close();}
  const send=(model,contents)=>{
    const body={model,requestType:"agent",request:{labels:{root_cascade_id:session},
      tools:[{functionDeclarations:[{name:"lookup"}]}],contents}};
    const req=Readable.from([JSON.stringify(body)]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:generateContent",headers:{host:"127.0.0.1:2026",
      authorization:"Bearer native-client-token","content-type":"application/json"},socket:{remoteAddress:"127.0.0.1"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const turn2=[...lead,
    {role:"model",parts:[{functionCall:{id:"legacy_call",name:"lookup",args:{q:"old"}}}]},
    {role:"user",parts:[{functionResponse:{id:"legacy_call",name:"lookup",response:{ok:1}}}]}];
  const switched=await send(hydrogen,turn2);
  assert.equal(switched.status,200,switched.text);
  assert.equal(dispatched[0].model,"gemini-4-hydrogen");
  assert.equal(dispatched[0].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"legacy-carbon-sealed");
  const turn3=[...turn2,{role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"switch to gemini 3"}]}];
  const crossFamily=await send(gemini3,turn3);
  assert.equal(crossFamily.status,200,crossFamily.text);
  assert.equal(dispatched[1].model,"gemini-3.1-pro");
  assert.equal(dispatched[1].messages.find(message=>message.role==="assistant")?.reasoning_opaque,undefined);
  const turn4=[...turn3,{role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"back to carbon"}]}];
  const back=await send(carbon,turn4);
  assert.equal(back.status,200,back.text);
  assert.equal(dispatched[2].model,"gemini-4-carbon");
  assert.equal(dispatched[2].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"legacy-carbon-sealed");
});

test("standalone GenAI and Chat gateways switch Copilot models seamlessly across tool calls, serial batches, and checkpoints",async t=>{
  const f=fixture(t,"stopped");
  const carbon="ccdx-copilot-gemini-4-carbon-high", hydrogen="ccdx-copilot-gemini-4-hydrogen-high";
  const all={data:[catalog.data[0],{...catalog.data[0],id:"gemini-4-hydrogen"}]};
  const dispatched=[];
  let gateway, stage=0;
  const runtime=f.createRuntime({...f.options,env:{...f.options.env,CCDX_ANTIGRAVITY_GEMINI4_REASONING_REUSE:"1"},guardSource:undefined,readToken:()=>"gateway-switch-account",models:()=>all,
    applicationControl:{snapshot:()=>({}),check:async()=>{},openStandaloneAntigravity:async prepare=>{
      gateway=await prepare({version:"2.38.0"});return {status:"opened"};
    }},
    client:{async chatCompletions(value,options){
      await options.onUpstreamStart();
      dispatched.push(value);
      stage++;
      if(stage===1)return Response.json({choices:[{finish_reason:"tool_calls",message:{
        reasoning_opaque:"batch-carbon-sealed",
        tool_calls:[
          {id:"batch_1",type:"function",function:{name:"lookup",arguments:'{"n":1}'}},
          {id:"batch_2",type:"function",function:{name:"lookup",arguments:'{"n":2}'}},
        ],
      }}]});
      if(stage===4)return new Response("data: "+JSON.stringify({id:"chat_1",choices:[{delta:{
        reasoning_opaque:"chat-carbon-sealed",
        tool_calls:[{index:0,id:"chat_c1",type:"function",function:{name:"lookup",arguments:'{"n":3}'}}],
      },finish_reason:"tool_calls"}]})+"\n\ndata: [DONE]\n\n");
      if(value.stream)return new Response("data: "+JSON.stringify({id:"chat_ok",choices:[{delta:{content:"ok"},finish_reason:"stop"}]})+"\n\ndata: [DONE]\n\n");
      return Response.json({choices:[{finish_reason:"stop",message:{content:"ok"}}]});
    }},
  });
  await runtime.action({action:"enable",accept_background_copilot:true});
  const send=(route,body)=>new Promise((resolve,reject)=>{
    const env=gateway.environment;
    const req=httpsRequest(new URL(route,env.AGY_LLM_GATEWAY_URL),{ca:fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),
      method:"POST",agent:false,signal:AbortSignal.timeout(5000),
      headers:{authorization:"Bearer "+env.AGY_LLM_GATEWAY_API_KEY,"content-type":"application/json"}},reply=>{
      let text="";reply.setEncoding("utf8");reply.on("data",chunk=>{text+=chunk;});
      reply.once("end",()=>resolve({status:reply.statusCode,text}));
    });
    req.once("error",reject);req.end(JSON.stringify(body));
  });
  // 1. Standalone GenAI gateway: serial tool batch issued on Carbon, completed on Hydrogen, then continued back on Carbon.
  await runtime.action({action:"gateway-open",wire_protocol:"genai"});
  const tools=[{functionDeclarations:[{name:"lookup"}]}];
  const gLead=[{role:"user",parts:[{text:"serial batch"}]}];
  const g1=await send(`/v1beta/models/${carbon}:generateContent`,{sessionId:"genai-switch",tools,contents:gLead});
  assert.equal(g1.status,200,g1.text);
  assert.equal(JSON.parse(g1.text).candidates[0].content.parts[0].functionCall.id,"batch_1");
  const gStep2=[...gLead,
    {role:"model",parts:[{functionCall:{id:"batch_1",name:"lookup",args:{n:1}}}]},
    {role:"user",parts:[{functionResponse:{id:"batch_1",name:"lookup",response:{v:1}}}]}];
  const g2=await send(`/v1beta/models/${carbon}:generateContent`,{sessionId:"genai-switch",tools,contents:gStep2});
  assert.equal(g2.status,200,g2.text);
  assert.equal(JSON.parse(g2.text).candidates[0].content.parts[0].functionCall.id,"batch_2");
  const gStep3=[...gStep2,
    {role:"model",parts:[{functionCall:{id:"batch_2",name:"lookup",args:{n:2}}}]},
    {role:"user",parts:[{functionResponse:{id:"batch_2",name:"lookup",response:{v:2}}}]}];
  const g3=await send(`/v1beta/models/${hydrogen}:generateContent`,{sessionId:"genai-switch",tools,contents:gStep3});
  assert.equal(g3.status,200,g3.text);
  assert.equal(dispatched[1].model,"gemini-4-hydrogen");
  assert.equal(dispatched[1].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"batch-carbon-sealed");
  const replay=await send(`/v1beta/models/${carbon}:generateContent`,{sessionId:"genai-switch",tools,contents:gStep3});
  assert.equal(replay.status,409,replay.text);
  assert.equal(dispatched.length,2);
  const g4=await send(`/v1beta/models/${carbon}:generateContent`,{sessionId:"genai-switch",tools,
    contents:[...gStep3,{role:"model",parts:[{text:"ok"}]},{role:"user",parts:[{text:"again on carbon"}]}]});
  assert.equal(g4.status,200,g4.text);
  assert.equal(dispatched[2].model,"gemini-4-carbon");
  assert.equal(dispatched[2].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"batch-carbon-sealed");
  // 2. Standalone Chat gateway: tool call issued on Carbon, continued + compacted on Hydrogen, checkpoint resumed on Carbon.
  await runtime.action({action:"gateway-open",wire_protocol:"openai"});
  const chatTools=[{type:"function",function:{name:"lookup",parameters:{type:"object",properties:{}}}}];
  const cLead=[{role:"system",content:"fixture"},{role:"user",content:"<USER_REQUEST>chat switch</USER_REQUEST><ADDITIONAL_METADATA>fixture</ADDITIONAL_METADATA>"}];
  const c1=await send("/v1/chat/completions",{model:carbon,stream:true,messages:cLead,tools:chatTools});
  assert.equal(c1.status,200,c1.text);
  assert.match(c1.text,/chat_c1/);
  const cFollow=[...cLead,
    {role:"assistant",content:null,tool_calls:[{id:"chat_c1",type:"function",function:{name:"lookup",arguments:'{"n":3}'}}]},
    {role:"tool",tool_call_id:"chat_c1",content:'{"v":3}'}];
  const c2=await send("/v1/chat/completions",{model:hydrogen,stream:true,messages:cFollow,tools:chatTools});
  assert.equal(c2.status,200,c2.text);
  assert.equal(dispatched[4].model,"gemini-4-hydrogen");
  assert.equal(dispatched[4].messages.find(message=>message.role==="assistant")?.reasoning_opaque,"chat-carbon-sealed");
  const summaryPrompt="You have been working on the task described above but have not yet completed\nit. Write a continuation summary that will allow you (or another instance of\nyourself) to resume work efficiently in a future context window where the\nfull conversation history will NOT be available—only this summary.\n\nWrap your response in <summary></summary> tags.";
  const cCompactHistory=[...cFollow,{role:"assistant",content:"ok"},
    {role:"user",content:"<USER_REQUEST>\n/compact \n</USER_REQUEST>\n<ADDITIONAL_METADATA>fixture time</ADDITIONAL_METADATA>"},
    {role:"user",content:summaryPrompt+"\n\n\nON-DEMAND COMPACTION:\nThe user triggered this compaction."}];
  const cCompact=await send("/v1/chat/completions",{model:hydrogen,stream:true,messages:cCompactHistory,tools:chatTools});
  assert.equal(cCompact.status,200,cCompact.text);
  const summary=cCompact.text.split("\n").filter(line=>line.startsWith("data: {")).map(line=>JSON.parse(line.slice(6)).choices?.[0]?.delta?.content??"").join("");
  assert.match(summary,/<!--ccdx-chat:[0-9a-f]{64}-->/);
  const cResumed=[cLead[0],{role:"user",content:"<CONTEXT_SUMMARY>\n"+summary+"\n</CONTEXT_SUMMARY>"},
    {role:"user",content:"<USER_REQUEST>after checkpoint</USER_REQUEST><ADDITIONAL_METADATA>fixture time</ADDITIONAL_METADATA>"}];
  const cAfter=await send("/v1/chat/completions",{model:carbon,stream:true,messages:cResumed,tools:chatTools});
  assert.equal(cAfter.status,200,cAfter.text);
  assert.equal(dispatched[6].model,"gemini-4-carbon");
  assert.equal((await send("/v1/chat/completions",{model:hydrogen,stream:true,messages:cResumed,tools:chatTools})).status,409);

  const store=createAntigravityContinuationStore({home:f.home,env:f.options.env});
  const owner="github-credential:"+githubTokenFingerprint("gateway-switch-account");
  const oldMarker=store.fingerprint("chat-checkpoint","pre-upgrade fixture");
  try{
    const oldCheckpoint=store.conversation(owner,hydrogen,["chat-checkpoint:"+oldMarker]);
    store.change(oldCheckpoint.scope,owner,db=>db.bindAliases(oldCheckpoint.aliases,{createScope:true}));
  }finally{store.close();}
  const cOld=[cLead[0],{role:"user",content:"<CONTEXT_SUMMARY>old summary<!--ccdx-chat:"+oldMarker+"--></CONTEXT_SUMMARY>"},
    {role:"user",content:"<USER_REQUEST>resume after upgrade</USER_REQUEST><ADDITIONAL_METADATA>fixture</ADDITIONAL_METADATA>"}];
  const upgraded=await send("/v1/chat/completions",{model:carbon,stream:true,messages:cOld,tools:chatTools});
  assert.equal(upgraded.status,200,upgraded.text);
  assert.equal(dispatched[7].model,"gemini-4-carbon");
  assert.equal((await send("/v1/chat/completions",{model:hydrogen,stream:true,messages:cOld,tools:chatTools})).status,409);
});

test("an existing native Gemini conversation keeps its verified effort when its catalog default changes",async t=>{
  const f=fixture(t), parent="ccdx-copilot-gemini-4-carbon", high=parent+"-high", low=parent+"-low";
  const requestEfforts=[];
  const runtime=f.createRuntime({...f.options,guardSource:undefined,readToken:()=>"fixture-token",
    googleFetch:async()=>Response.json({models:{native:{model:"NATIVE"}},defaultAgentModelId:"native"}),
    client:{chatCompletions:async (body,dispatch)=>{
      await dispatch.onUpstreamStart();
      requestEfforts.push(body.reasoning_effort);
      return Response.json({choices:[{message:{content:"ok"},finish_reason:"stop"}]});
    }},
  });
  await runtime.action({action:"enable",accept_background_copilot:true});
  const send=(method,value)=>{
    const req=Readable.from([JSON.stringify(value)]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:"+method,
      headers:{host:"127.0.0.1:2026","content-type":"application/json","user-agent":"antigravity/hub/2.37.0"},
      socket:{remoteAddress:"127.0.0.1"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const generate=(model,thread,effort)=>send("generateContent",{model,requestType:"agent",request:{
    labels:{root_cascade_id:thread},contents:[{role:"user",parts:[{text:"fixture"}]}],
    ...(effort?{generationConfig:{thinkingConfig:{thinkingLevel:effort}}}:{}),
  }});
  assert.equal((await generate(high,"existing")).status,200);
  await runtime.action({action:"save-models",models:[low,high],default_model:low});
  await runtime.action({action:"sync-models"});
  const refreshed=await send("fetchAvailableModels",{});
  assert.equal(JSON.parse(refreshed.text).groupedModels[parent].defaultThinkingSuffix,"low");
  assert.equal((await generate(parent,"existing")).status,200);
  assert.equal((await generate(parent,"fresh")).status,200);
  await runtime.action({action:"save-models",models:[low,parent+"-medium"],default_model:low});
  await runtime.action({action:"sync-models"});
  assert.equal((await send("fetchAvailableModels",{})).status,200);
  const removed=await generate(parent,"existing");
  assert.equal(removed.status,503,removed.text);
  assert.match(removed.text,/Select an available reasoning level in the original Antigravity conversation/);
  assert.equal((await generate(parent,"existing","LOW")).status,200);
  assert.deepEqual(requestEfforts,["high","high","low","low"]);
});

test("verified same-account Copilot credential rotation keeps the Antigravity conversation and rejects another account",async t=>{
  const f=fixture(t), home={home:f.home,env:f.options.env};
  const model="ccdx-copilot-gemini-4-carbon-high", session="account-rotation";
  const body={model,requestType:"agent",request:{labels:{root_cascade_id:session},contents:[{role:"user",parts:[{text:"fixture"}]}]}};
  let token="fixture-first-credential";
  const calls=[];
  const options={...f.options,guardSource:undefined,readToken:()=>token,
    client:{chatCompletions:async (value,dispatch)=>{await dispatch.onUpstreamStart();calls.push(value);return Response.json({choices:[{message:{content:"ok"},finish_reason:"stop"}]});}}};
  let runtime=f.createRuntime(options);
  await runtime.action({action:"enable",accept_background_copilot:true});
  const salt=readClientGatewayKeys({...home,create:false}).codex;
  const legacyGuard=createConversationSourceGuard(home), legacyProfile="codex:"+githubTokenFingerprint(token);
  await legacyGuard("gemini",legacyProfile,{messages:[]},{session_id:session},salt);
  await createAntigravityBindings(home,legacyGuard).prepare(body,legacyProfile,1)(new AbortController().signal);
  const identity={login:"fixture",id:42};
  writeGithubTokenMetadata(identity,f.home,token);
  const generate=value=>{
    const req=Readable.from([JSON.stringify(value)]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:generateContent",
      headers:{host:"127.0.0.1:2026","content-type":"application/json"},socket:{remoteAddress:"127.0.0.1"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const upgraded=await generate(body);
  assert.equal(upgraded.status,200,upgraded.text);
  runtime.close();
  runtime=f.createRuntime(options);
  token="fixture-renewed-credential";
  writeGithubTokenMetadata({...identity,login:"fixture-renamed"},f.home,token);
  const renewed=await generate(body);
  assert.equal(renewed.status,200,renewed.text);
  const compaction=await generate({...body,model:"placeholder",requestType:"summarization"});
  assert.equal(compaction.status,200,compaction.text);
  assert.deepEqual(calls.map(value=>value.reasoning_effort),["high","high","high"]);
  token="fixture-another-account";
  writeGithubTokenMetadata({login:"fixture-renamed",id:43},f.home,token);
  const wrongAccount=await generate(body);
  assert.equal(wrongAccount.status,409,wrongAccount.text);
  assert.equal(JSON.parse(wrongAccount.text).error.code,"ccdx_conversation_source_changed");
  assert.equal(calls.length,3);
});

test("the standalone gateway keeps legacy tool receipts when the same GitHub credential is verified",async t=>{
  const f=fixture(t,"stopped"),model="ccdx-copilot-gemini-4-carbon-high",sessionId="credential-to-account";
  let token="synthetic-fallback-credential",gateway;
  const sent=[];
  const options={...f.options,guardSource:undefined,readToken:()=>token,
    client:{async chatCompletions(body,request){
      await request.onUpstreamStart();sent.push(body);
      const message=sent.length===1?{tool_calls:[{id:"previously-issued",function:{name:"lookup",arguments:"{}"}}]}:{content:"continued"};
      return Response.json({choices:[{message,finish_reason:message.tool_calls?"tool_calls":"stop"}]});
    }},
    applicationControl:{snapshot:()=>({}),check:async()=>{},
      openStandaloneAntigravity:async prepare=>{gateway=await prepare({version:"2.37.0"});return{status:"opened"};}},
  };
  let runtime=f.createRuntime(options);
  await runtime.action({action:"enable",accept_background_copilot:true});
  await runtime.action({action:"gateway-open"});
  const request=value=>new Promise((resolve,reject)=>{
    const env=gateway.environment;
    const req=httpsRequest(new URL("/v1beta/models/"+model+":generateContent",env.AGY_LLM_GATEWAY_URL),
      {ca:fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),agent:false,method:"POST",signal:AbortSignal.timeout(6000),
       headers:{authorization:"Bearer "+env.AGY_LLM_GATEWAY_API_KEY,"content-type":"application/json"}},res=>{
        let text="";res.setEncoding("utf8");res.on("data",chunk=>text+=chunk);
        res.on("error",reject);res.on("end",()=>resolve({status:res.statusCode,text}));
      });
    req.on("error",reject);req.end(JSON.stringify(value));
  });
  const user=text=>({role:"user",parts:[{text}]});
  const initial={sessionId,contents:[user("fixture")],tools:[{functionDeclarations:[{name:"lookup"}]}]};
  const original=await request(initial);
  assert.equal(original.status,200,original.text);
  const issued=JSON.parse(original.text).candidates[0].content.parts[0].functionCall;
  writeGithubTokenMetadata({login:"fixture-owner",id:942},f.home,token);
  const followup={...initial,contents:[...initial.contents,{role:"model",parts:[{functionCall:issued}]},
    {role:"user",parts:[{functionResponse:{id:issued.id,name:issued.name,response:{ok:true}}}]}]};
  const continued=await request(followup);
  assert.equal(continued.status,200,continued.text);
  assert.deepEqual(sent[1].messages.filter(message=>message.role==="tool").map(message=>message.tool_call_id),[issued.id]);
  assert.equal((await request(followup)).status,409);
  runtime.close();runtime=f.createRuntime(options);
  token="synthetic-renewed-credential";
  writeGithubTokenMetadata({login:"fixture-owner",id:942},f.home,token);
  await runtime.action({action:"gateway-open"});
  const later=await request({...followup,contents:[...followup.contents,{role:"model",parts:[{text:"continued"}]},user("new turn")]});
  assert.equal(later.status,200,later.text);
  token="synthetic-unrelated-credential";
  writeGithubTokenMetadata({login:"other-owner",id:943},f.home,token);
  const wrongAccount=await request({...initial,contents:[user("another account")]});
  assert.equal(wrongAccount.status,409,wrongAccount.text);
  assert.equal(sent.length,3);
});

test("the Antigravity Copilot timeout override does not change native Google waits", async t => {
  const f = fixture(t);
  await f.runtime.action({ action: "enable", accept_background_copilot: true }, "http://127.0.0.1:2026");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const googleStarted = Promise.withResolvers(), copilotStarted = Promise.withResolvers();
  const hold = (signal, started) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started.resolve(signal);
  });
  const options = { env: { CCDX_ANTIGRAVITY_COPILOT_TIMEOUT_MS: "500" }, upstreamTimeoutMs: 100,
    dashboardOptions: { home: f.home }, codexModelRegistry: { models: catalog },
    codexClient: { chatCompletions: async (_, { signal, onUpstreamStart }) => {
      onUpstreamStart();
      return hold(signal, copilotStarted);
    } },
    antigravityOptions: { guardSource: () => {}, googleFetch: async (_, { signal }) => hold(signal, googleStarted) } };
  const invoke = model => invokeAdapter(options, { url: "/antigravity/v1internal:streamGenerateContent",
    headers: { host: "127.0.0.1:2026", authorization: "Bearer FIXTURE" },
    body: { model, requestType: "agent", request: { contents: [{ role: "user", parts: [{ text: "fixture" }] }] } } });
  const google = invoke("gemini-native"), copilot = invoke("ccdx-copilot-gemini-4-carbon-high");
  const started = (signal, response) => Promise.race([signal.promise, response.then(result => {
    throw new Error(`Fixture returned HTTP ${result.status} before calling its source`);
  })]);
  const [googleSignal, copilotSignal] = await Promise.all([started(googleStarted, google), started(copilotStarted, copilot)]);
  t.mock.timers.tick(100);
  assert.equal(googleSignal.aborted, true);
  assert.equal(copilotSignal.aborted, false);
  assert.equal((await google).status, 504);
  t.mock.timers.tick(400);
  assert.equal(copilotSignal.aborted, true);
  assert.equal((await copilot).status, 504);
});

test("saving only the Antigravity Copilot timeout preserves models and leaves in-flight waits alone", async t => {
  const f = fixture(t);
  await f.runtime.action({ action: "enable", accept_background_copilot: true }, "http://127.0.0.1:2026");
  const old = Promise.withResolvers(), next = Promise.withResolvers(), started = [old, next];
  const runtime = f.createRuntime({ ...f.options, upstreamTimeoutMs: 100, client: { chatCompletions: async (_, { signal, onUpstreamStart }) => {
    onUpstreamStart();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started.shift().resolve(signal);
    });
  } } });
  const invoke = () => {
    const body = { model: "ccdx-copilot-gemini-4-carbon-high", requestType: "agent",
      request: { contents: [{ role: "user", parts: [{ text: "fixture" }] }] } };
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: "POST", url: "/antigravity/v1internal:streamGenerateContent",
      headers: { host: "127.0.0.1:2026", "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } });
    return invokeAdapterRequest({}, req, runtime.handle);
  };
  const save = value => runtime.action({ action: "models", copilot_timeout_seconds: value }, "http://127.0.0.1:2026");
  const original = JSON.parse(fs.readFileSync(f.file));
  assert.deepEqual(runtime.snapshot().copilot_timeout, { default_ms: 180000, effective_ms: 180000, locked: false });
  for (const invalid of [0, 601, 2.5, "180"]) await assert.rejects(save(invalid), { statusCode: 400 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = invoke(), oldSignal = await old.promise;
  const settings = await save(240);
  assert.equal(settings.copilot_timeout.effective_ms, 240000);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), { ...original, gemini_antigravity_copilot_timeout_seconds: 240 });
  assert.equal(settings.selected_models, null);
  const second = invoke(), nextSignal = await next.promise;
  t.mock.timers.tick(120000);
  assert.equal(oldSignal.aborted, false);
  assert.equal(nextSignal.aborted, false);
  t.mock.timers.tick(60000);
  assert.equal(oldSignal.aborted, true);
  assert.equal(nextSignal.aborted, false);
  assert.equal((await first).status, 504);
  t.mock.timers.tick(60000);
  assert.equal((await second).status, 504);
  const sharedOptions = { ...f.options, env: { ...f.options.env, CCDX_UPSTREAM_TIMEOUT_MS: "210000" } };
  const shared = f.createRuntime(sharedOptions);
  assert.deepEqual(shared.snapshot().copilot_timeout, { default_ms: 210000, effective_ms: 240000, locked: false });
  const locked = f.createRuntime({ ...sharedOptions, copilotTimeoutMs: 260000 });
  assert.deepEqual(locked.snapshot().copilot_timeout, { default_ms: 210000, effective_ms: 260000, locked: true });
  await assert.rejects(locked.action({ action: "models", copilot_timeout_seconds: 300 }), { statusCode: 409 });
  assert.equal((await save(null)).copilot_timeout.effective_ms, 180000);
  assert.equal(shared.snapshot().copilot_timeout.effective_ms, 210000);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), original);
});

test("saving only the Antigravity Copilot stream idle timeout preserves models, defaults to 300s, and locks on CCDX_STREAM_IDLE_TIMEOUT_MS", async t => {
  const f = fixture(t);
  await f.runtime.action({ action: "enable", accept_background_copilot: true }, "http://127.0.0.1:2026");
  const googleStarted = Promise.withResolvers(), firstStarted = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  const copilotStarted = [firstStarted, secondStarted];
  const openStream = (signal, started, firstChunk) => new Response(new ReadableStream({ start(controller) {
    if (firstChunk) controller.enqueue(Buffer.from(firstChunk));
    signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    started.resolve(signal);
  } }), { headers: { "content-type": "text/event-stream" } });
  const runtime = f.createRuntime({
    ...f.options,
    streamIdleTimeoutMs: 120000,
    googleFetch: async (_, { signal }) => openStream(signal, googleStarted, 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}}\n\n'),
    client: {
      chatCompletions: async (_, { signal, onUpstreamStart }) => {
        onUpstreamStart();
        return openStream(signal, copilotStarted.shift());
      },
    },
  });
  const invoke = model => {
    const body = { model, requestType: "agent",
      request: { contents: [{ role: "user", parts: [{ text: "fixture" }] }] } };
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: "POST", url: "/antigravity/v1internal:streamGenerateContent",
      headers: { host: "127.0.0.1:2026", "content-type": "application/json", authorization: "Bearer FIXTURE" },
      socket: { remoteAddress: "127.0.0.1" } });
    return invokeAdapterRequest({}, req, runtime.handle);
  };
  const save = value => runtime.action({ action: "models", copilot_stream_idle_timeout_seconds: value }, "http://127.0.0.1:2026");
  const original = JSON.parse(fs.readFileSync(f.file));
  assert.deepEqual(runtime.snapshot().copilot_stream_idle_timeout, { default_ms: 300000, effective_ms: 300000, locked: false });
  assert.equal(runtime.snapshot().copilot_stream_idle_timeout_seconds, null);
  for (const invalid of [0, 601, 2.5, "240"]) await assert.rejects(save(invalid), { statusCode: 400 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const google = invoke("gemini-native"), googleSignal = await googleStarted.promise;
  const first = invoke("ccdx-copilot-gemini-4-carbon-high"), firstSignal = await firstStarted.promise;
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  const settings = await save(360);
  assert.equal(settings.copilot_stream_idle_timeout.effective_ms, 360000);
  assert.equal(settings.copilot_stream_idle_timeout_seconds, 360);
  assert.equal(settings.pending_catalog, null);
  assert.equal(settings.selected_models, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), { ...original, gemini_antigravity_copilot_stream_idle_timeout_seconds: 360 });
  const second = invoke("ccdx-copilot-gemini-4-carbon-high"), secondSignal = await secondStarted.promise;
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
  t.mock.timers.tick(120000);
  assert.equal(googleSignal.aborted, true);
  assert.equal(firstSignal.aborted, false);
  assert.equal(secondSignal.aborted, false);
  assert.doesNotMatch((await google).text, /"finishReason":"STOP"/);
  t.mock.timers.tick(179999);
  assert.equal(firstSignal.aborted, false);
  assert.equal(secondSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(firstSignal.aborted, true);
  assert.equal(secondSignal.aborted, false);
  assert.match((await first).text, /"code":504/);
  t.mock.timers.tick(60000);
  assert.equal(secondSignal.aborted, true);
  assert.match((await second).text, /"code":504/);
  const locked = f.createRuntime({ ...f.options, env: { ...f.options.env, CCDX_STREAM_IDLE_TIMEOUT_MS: "180000" } });
  assert.deepEqual(locked.snapshot().copilot_stream_idle_timeout, { default_ms: 300000, effective_ms: 180000, locked: true });
  await assert.rejects(locked.action({ action: "models", copilot_stream_idle_timeout_seconds: 300 }), { statusCode: 409 });
  const cleared = await save(null);
  assert.deepEqual(cleared.copilot_stream_idle_timeout, { default_ms: 300000, effective_ms: 300000, locked: false });
  assert.equal(cleared.copilot_stream_idle_timeout_seconds, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), original);
  const adapterLocked = await invokeAdapter({ env: { CCDX_STREAM_IDLE_TIMEOUT_MS: "180000" }, dashboardOptions: { home: f.home } },
    { method: "GET", url: "/_ccdx/ui/gemini?scope=summary", headers: { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1" } });
  assert.deepEqual(JSON.parse(adapterLocked.text).copilot_stream_idle_timeout, { default_ms: 300000, effective_ms: 180000, locked: true });
  const adapterBlankEnv = await invokeAdapter({ env: { CCDX_STREAM_IDLE_TIMEOUT_MS: "" }, dashboardOptions: { home: f.home } },
    { method: "GET", url: "/_ccdx/ui/gemini?scope=summary", headers: { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1" } });
  assert.deepEqual(JSON.parse(adapterBlankEnv.text).copilot_stream_idle_timeout, { default_ms: 300000, effective_ms: 300000, locked: false });
});

test("model selection persists without altering other settings and rejects unavailable or duplicate IDs",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const ids=f.runtime.snapshot().models.map(model=>model.id);
  const saved=await f.runtime.action({action:"models",models:[ids[2]]},"http://127.0.0.1:2026");
  assert.deepEqual(saved.models.filter(model=>model.selected).map(model=>model.id),[ids[2]]);
  assert.deepEqual(saved.model_groups[0].efforts.filter(item=>item.selected).map(item=>item.effort),["high"]);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).future,"keep");
  const before=fs.readFileSync(f.file,"utf8");
  for(const models of [["unknown"],[ids[0],ids[0]],null,"all"])
    await assert.rejects(f.runtime.action({action:"models",models},"http://127.0.0.1:2026"),/available/);
  await assert.rejects(f.runtime.action({action:"enable",models:[]},"http://127.0.0.1:2026"),/Models require/);
  assert.equal(fs.readFileSync(f.file,"utf8"),before);
  const empty=await f.runtime.action({action:"models",models:[]},"http://127.0.0.1:2026");assert.equal(empty.models.filter(model=>model.selected).length,0);
  assert.equal(empty.enabled,true);assert.equal(f.calls.length,0);
});
test("terminal status includes Antigravity before its first UI visit and summary never inspects the native App",async t=>{
  const f=fixture(t);await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  let inspections=0;const options={env:{},dashboardOptions:{home:f.home},antigravityOptions:{inspect:async()=>{inspections++;throw Error("should not inspect")}}};
  const result=await invokeAdapter(options,{method:"GET",url:"/_ccdx/status",headers:{host:"127.0.0.1:2026"}});
  assert.equal(JSON.parse(result.text).gemini.enabled,true);
  const summary=await invokeAdapter(options,{method:"GET",url:"/_ccdx/ui/gemini?scope=summary",headers:{host:"127.0.0.1:2026","x-ccdx-dashboard":"1"}});
  assert.equal(summary.status,200);assert.equal(JSON.parse(summary.text).enabled,true);assert.equal(inspections,0);
});

test("explicit refresh updates available models without changing saved choices or starting clients",async t=>{
  const f=fixture(t),registry={models:structuredClone(catalog)};let reads=0,fail=false;
  const hydrogen={...catalog.data[0],id:"gemini-4-hydrogen",capabilities:{...catalog.data[0].capabilities,supports:{reasoning_effort:["low","medium","high","xhigh"]}}};
  const runtime=f.createRuntime({...f.options,models:()=>registry.models,refreshModels:async()=>{reads++;if(fail)throw Error("catalog unavailable");registry.models={data:[...catalog.data,hydrogen]}}});
  const selected=["ccdx-copilot-gemini-4-carbon-high"];
  await runtime.action({action:"models",models:selected},"http://127.0.0.1:2026");const before=fs.readFileSync(f.file,"utf8");
  await runtime.action({action:"summary"});assert.equal(reads,0);
  const state=await runtime.action({action:"refresh"},"http://127.0.0.1:2026");assert.equal(reads,1);assert.equal(state.model_groups.length,2);
  assert.deepEqual(state.models.filter(row=>row.selected).map(row=>row.id),selected);assert.equal(state.models.find(row=>row.effort==="xhigh").selected,false);
  assert.equal(fs.readFileSync(f.file,"utf8"),before);assert.equal(f.calls.length,0);
  fail=true;await assert.rejects(runtime.action({action:"refresh"},"http://127.0.0.1:2026"),/unavailable/);assert.equal(runtime.snapshot().model_groups.length,2);assert.equal(fs.readFileSync(f.file,"utf8"),before);
  registry.models={data:[...registry.models.data,{...hydrogen,id:"gemini-3.8-flash"}]};
  const dotted="ccdx-copilot-gemini-3.8-flash-xhigh";
  await runtime.action({action:"models",models:[dotted]},"http://127.0.0.1:2026");assert.equal(runtime.snapshot().models.find(model=>model.id===dotted).selected,true);
});

test("Antigravity CLI refresh uses the same explicit catalog operation",async()=>{
  const command=parseManagedCommand(["app","antigravity","models","--refresh","--format","json"]),calls=[];
  await runManagementCommand(command,{request:async input=>{calls.push(input);return{models:[]}},output:{isTTY:false,write(){}}});
  assert.deepEqual(calls,[{path:"gemini",body:{action:"refresh"},timeoutMs:20000}]);
});

test("Antigravity CLI opts into the standalone mode without changing the ordinary open action",async()=>{
  for(const [args,action] of [[["gateway-open"],"gateway-open"],[["open","--standalone"],"standalone-open"]]){
    const calls=[],command=parseManagedCommand(["app","antigravity",...args,"--format","json"]);
    await runManagementCommand(command,{request:async input=>{
      calls.push(input);return {last_operation:{action,status:"opened"}};
    },output:{isTTY:false,write(){}}});
    assert.deepEqual(calls,[{path:"gemini",body:{action},timeoutMs:65000}]);
  }
});

test("dashboard refresh uses the existing GitHub catalog runtime and leaves settings unchanged",async t=>{
  const f=fixture(t),registry={models:structuredClone(catalog)},calls=[],before=fs.readFileSync(f.file,"utf8");
  const response=await invokeAdapter({env:{},dashboardOptions:{home:f.home},codexModelRegistry:registry,
    providerRuntime:{snapshot:()=>({}),dashboardCatalog:async input=>{calls.push(input);registry.models={data:[...catalog.data,{...catalog.data[0],id:"gemini-4-hydrogen"}]};return{source:"live"}}},
    antigravityOptions:{inspect:f.options.inspect,exec:f.options.exec}},
    {url:"/_ccdx/ui/gemini",headers:{host:"127.0.0.1:2026",origin:"http://127.0.0.1:2026","x-ccdx-dashboard":"1"},body:{action:"refresh"}});
  assert.equal(response.status,200);assert.deepEqual(calls,[{provider:"github"}]);assert.equal(JSON.parse(response.text).model_groups.length,2);
  assert.equal(fs.readFileSync(f.file,"utf8"),before);
});

test("a reconstructed gateway keeps a known Copilot conversation's compression model and effort",async t=>{
  const f=fixture(t),sent=[];
  await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const registry={data:[...catalog.data,{...catalog.data[0],id:"gemini-4-argon"}]};
  const environment={env:{},dashboardOptions:{home:f.home},codexModelRegistry:{models:registry},codexClient:{async chatCompletions(value,dispatch){
    await dispatch.onUpstreamStart();
    sent.push([value.model,value.reasoning_effort]);
    return Response.json({choices:[{finish_reason:"stop",message:{content:"ok"}}]});
  }}};
  const request={requestType:"agent",model:"ccdx-copilot-gemini-4-carbon-high",request:{labels:{root_cascade_id:"fixture-compression-session"},contents:[{role:"user",parts:[{text:"private fixture"}]}]}};
  const call=body=>invokeAdapter(environment,{url:"/antigravity/v1internal:generateContent",headers:{host:"127.0.0.1:2026"},body});
  assert.equal((await call(request)).status,200);
  const invalid={...request,request:{
    ...request.request,contents:[{role:"user",parts:[{unsupported_part:true}]}],
  }};
  assert.equal((await call(invalid)).status,400);
  assert.equal(sent.length,1,"locally rejected history never reaches upstream");
  assert.equal((await call({...request,requestType:"summarization",model:"discovery-model"})).status,200);
  assert.deepEqual(sent,[["gemini-4-carbon","high"],["gemini-4-carbon","high"]]);
  assert.doesNotMatch(fs.readFileSync(path.join(path.dirname(f.file),"antigravity-conversations.json"),"utf8"),/fixture-compression-session|private fixture/);
});

test("parallel model choices commit in request order and a failed SSE cannot replace the successful choice",async t=>{
  const f=fixture(t),sent=[],pending=Promise.withResolvers(),release=Promise.withResolvers();
  await f.runtime.action({action:"enable",accept_background_copilot:true},"http://127.0.0.1:2026");
  const argon="gemini-4-argon",registry={data:[...catalog.data,{...catalog.data[0],id:argon}]};
  const runtime=f.createRuntime({...f.options,guardSource:undefined,models:()=>registry,
    client:{async chatCompletions(value,dispatch){
      await dispatch.onUpstreamStart();
      sent.push(value.model);
      if(sent.length===1){pending.resolve();await release.promise;}
      if(value.stream)return new Response(
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"code":"upstream_error"}}\n\n',
        {headers:{"content-type":"text/event-stream"}},
      );
      return Response.json({choices:[{finish_reason:"stop",message:{content:"ok"}}]});
    }}});
  const call=(model,{stream=false,type="agent"}={})=>{
    const body={model,requestType:type,request:{labels:{root_cascade_id:"ordered-compaction"},contents:[{role:"user",parts:[{text:"fixture"}]}]}};
    const req=Readable.from([JSON.stringify(body)]);
    Object.assign(req,{method:"POST",url:"/antigravity/v1internal:"+(stream?"streamGenerateContent":"generateContent"),
      headers:{host:"127.0.0.1:2026","content-type":"application/json"},socket:{remoteAddress:"127.0.0.1"}});
    return invokeAdapterRequest({},req,runtime.handle);
  };
  const carbon="ccdx-copilot-gemini-4-carbon-high", alternative="ccdx-copilot-gemini-4-argon-high";
  const old=call(carbon);
  try{
    await pending.promise;
    assert.equal((await call(alternative)).status,200);
  }finally{release.resolve();}
  assert.equal((await old).status,200);
  const failed=await call(carbon,{stream:true});
  assert.equal(failed.status,200);assert.equal(failed.destroyed,true);assert.match(failed.text,/partial/);assert.doesNotMatch(failed.text,/"finishReason":"STOP"|"error"/);
  assert.equal((await call("placeholder",{type:"summarization"})).status,200);
  assert.deepEqual(sent,["gemini-4-carbon",argon,"gemini-4-carbon",argon]);
});

test("explicit reasoning families group the API and TUI choices without replacing wire aliases", async t => {
  const f = fixture(t);
  const model = id => ({ id, supported_endpoints: ["/chat/completions"] });
  const runtime = f.createRuntime({ ...f.options, models: () => ({ data: [
    { ...model("gemini-4-carbon-low"), base_model_id: "gemini-4-carbon", reasoning_effort: "low" },
    { ...model("gemini-4-carbon-high"), base_model_id: "gemini-4-carbon", reasoning_effort: "high" },
    model("gemini-4-carbon-preview"), model("gemini-4-independent-high"),
  ] }) });
  const high = "ccdx-copilot-gemini-4-carbon-high";
  const state = await runtime.action({ action: "models", models: [high], default_model: high }, "http://127.0.0.1:2026");
  assert.equal(state.default_model, high);
  assert.equal(state.models.find(row => row.id === high).model, "gemini-4-carbon-high");
  assert.deepEqual(state.model_groups.map(row => row.id), ["gemini-4-carbon", "gemini-4-carbon-preview", "gemini-4-independent-high"]);
  assert.deepEqual(state.model_groups[0].efforts.map(row => [row.effort, row.selected]), [["low", false], ["high", true]]);
});

test("detached gateway flights retain post-detach lifecycle and link 504 failures to the original request", async t => {
  const f = fixture(t);
  const model = "ccdx-copilot-gemini-4-carbon-high";
  await f.runtime.action({ action: "enable", accept_background_copilot: true });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const { EventEmitter } = await import("node:events");
  const owned = new WeakSet();
  let dispatch, started, source;
  const handler = f.createHandler({
    env: {}, dashboardOptions: { home: f.home }, codexModelRegistry: { models: catalog },
    antigravityOptions: {
      readToken: () => "synthetic-detached-observability",
      applicationControl: {
        snapshot: () => ({}),
        check: async () => {},
        openStandaloneAntigravity: async prepare => { await prepare({ version: "2.37.0" });return { status: "opened" }; },
      },
      startGateway: async ({ handle, protocol }) => {
        dispatch = handle;
        return {
          protocol,
          environment: { AGY_LLM_GATEWAY_URL: "https://127.0.0.1:4444" },
          owns: req => owned.has(req),
          active: () => true,
          observe() {},
          snapshot: () => ({ active: true, protocol }),
          close() {},
        };
      },
    },
    codexClient: {
      async chatCompletions(_body, options) {
        await options.onUpstreamStart();
        started.resolve();
        return source.promise;
      },
    },
  });
  const openReq = Readable.from([JSON.stringify({ action: "gateway-open" })]);
  Object.assign(openReq, { method: "POST", url: "/_ccdx/ui/gemini", socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:2026", origin: "http://127.0.0.1:2026", "content-type": "application/json", "x-ccdx-dashboard": "1" } });
  const openRes = await invokeAdapterRequest({}, openReq, handler);
  assert.equal(openRes.status, 200, openRes.text);

  const callGateway = payload => {
    const req = Readable.from([JSON.stringify(payload)]);
    Object.assign(req, { method: "POST", url: `/antigravity/gateway/v1beta/models/${model}:streamGenerateContent`,
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:2026", "content-type": "application/json" } });
    owned.add(req);
    const res = new EventEmitter();
    res.destroyed = false;res.writableEnded = false;res.writableFinished = false;res.headersSent = false;
    res.statusCode = 200;res.headers = {};
    const chunks = [];
    res.setHeader = (name, value) => { res.headers[name] = value; };
    res.writeHead = (code, hdrs = {}) => { res.statusCode = code;res.headers = { ...res.headers, ...hdrs };res.headersSent = true;return res; };
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = chunk => { chunks.push(Buffer.from(chunk));return true; };
    res.end = chunk => {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      res.writableEnded = true;
      setImmediate(() => { res.writableFinished = true;res.emit("finish"); });
      return res;
    };
    const done = Promise.resolve(dispatch(req, res)).then(() => ({
      status: res.statusCode,
      headers: res.headers,
      requestId: res.headers["X-Request-Id"],
      text: Buffer.concat(chunks).toString("utf8"),
    }));
    return { req, res, done };
  };

  // Case 1: detached flight reattaches -> original completes with full timings; retry keeps resolved model and link.
  started = Promise.withResolvers();source = Promise.withResolvers();
  const turn1 = { sessionId: "obs-reattach", contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
  const first = callGateway(turn1);
  await started.promise;
  first.res.destroyed = true;first.res.emit("close");
  await new Promise(setImmediate);
  assert.equal(handler.snapshot().stream_performance.recent_requests.some(row => row.request_id === first.res.headers["X-Request-Id"]), false,
    "detached flight must not freeze as cancelled while still waiting for upstream");
  const retry = callGateway(turn1);
  for (let i = 0; i < 4; i++) await new Promise(setImmediate);
  source.resolve(new Response('data: {"choices":[{"delta":{"content":"reattached ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } }));
  const [firstResult, retryResult] = await Promise.all([first.done, retry.done]);
  assert.equal(retryResult.status, 200, retryResult.text);
  assert.match(retryResult.text, /reattached ok/);
  const recent1 = handler.snapshot().stream_performance.recent_requests;
  const firstRecord = recent1.find(row => row.request_id === firstResult.requestId);
  const retryRecord = recent1.find(row => row.request_id === retryResult.requestId);
  assert.equal(firstRecord?.outcome, "completed");
  assert.notEqual(firstRecord?.timings_ms?.upstream_headers, null);
  assert.notEqual(firstRecord?.timings_ms?.first_output, null);
  assert.equal(retryRecord?.model, "gemini-4-carbon");
  assert.equal(retryRecord?.outcome, "completed");
  assert.equal(retryRecord?.context?.reconnect_request_id, firstResult.requestId);
  assert.equal(handler.snapshot().stream_performance.active_requests.length, 0);

  // Case 2: detached flight expires delivery window -> original retains upstream_headers + delivery_cancelled without 499 http_error;
  // subsequent 409 retry retains reconnect_request_id, transport origin, and resolved model in http_errors.
  started = Promise.withResolvers();source = Promise.withResolvers();
  const turn2 = { sessionId: "obs-expired", contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
  const expired = callGateway(turn2);
  await started.promise;
  expired.res.destroyed = true;expired.res.emit("close");
  source.resolve(new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } }));
  await new Promise(setImmediate);
  t.mock.timers.tick(61_000);
  const expiredResult = await expired.done;
  const afterExpiry = handler.snapshot();
  const expiredRecord = afterExpiry.stream_performance.recent_requests.find(row => row.request_id === expiredResult.requestId);
  assert.equal(expiredRecord?.outcome, "cancelled");
  assert.equal(expiredRecord?.context?.delivery_cancelled, 1);
  assert.notEqual(expiredRecord?.timings_ms?.upstream_headers, null);
  assert.equal(afterExpiry.http_errors.recent.some(row => row.request_id === expiredResult.requestId), false);

  const failedRetry = await callGateway(turn2).done;
  assert.equal(failedRetry.status, 409, failedRetry.text);
  await new Promise(setImmediate);
  const httpFailure = handler.snapshot().http_errors.recent.find(row => row.request_id === failedRetry.requestId);
  assert.equal(httpFailure?.code, "ccdx_antigravity_continuation_reply_not_delivered");
  assert.equal(httpFailure?.origin, "transport");
  assert.equal(httpFailure?.model, "gemini-4-carbon");
  assert.equal(httpFailure?.reconnect_request_id, expiredResult.requestId);

  // The HTTP response can finish after the gateway handler has returned.
  started = Promise.withResolvers();source = Promise.withResolvers();
  const normal = callGateway({ ...turn1, sessionId: "obs-normal-completion" });
  await started.promise;
  source.resolve(new Response('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } }));
  const normalResult = await normal.done;
  assert.match(normalResult.text, /complete/);
  await new Promise(setImmediate);
  const final = handler.snapshot().stream_performance;
  assert.equal(final.active_requests.some(row => row.request_id === normalResult.requestId), false);
  assert.equal(final.recent_requests.find(row => row.request_id === normalResult.requestId)?.outcome, "completed");
});

test("real loopback TLS gateway settles every completion, reattach, error, and 409 lifecycle cleanly", async t => {
  const f = fixture(t, "stopped"), model = "ccdx-copilot-gemini-4-carbon-high";
  const { client: _unusedClient, ...antigravityBase } = f.options;
  let gateway, nextResponse, dispatches = 0;
  const handler = f.createHandler({
    dashboardOptions: { home: f.home, env: f.options.env },
    codexModelRegistry: { models: catalog },
    antigravityOptions: {
      ...antigravityBase,
      copilotTimeoutMs: 300,
      guardSource: undefined,
      readToken: () => "fixture-provider",
      applicationControl: {
        snapshot: () => ({}),
        check: async () => {},
        openStandaloneAntigravity: async prepare => {
          gateway = await prepare({ version: "2.38.0" });
          return { status: "opened" };
        },
      },
    },
    codexClient: {
      async chatCompletions(body, options) {
        await options.onUpstreamStart();
        dispatches++;
        return nextResponse(body, options);
      },
    },
  });
  const postUi = async body => {
    const req = Readable.from([JSON.stringify(body)]);
    Object.assign(req, { method: "POST", url: "/_ccdx/ui/gemini", socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:2026", origin: "http://127.0.0.1:2026", "content-type": "application/json", "x-ccdx-dashboard": "1" } });
    return invokeAdapterRequest({}, req, handler);
  };
  assert.equal((await postUi({ action: "enable", accept_background_copilot: true })).status, 200);
  assert.equal((await postUi({ action: "gateway-open", wire_protocol: "genai" })).status, 200);

  const env = gateway.environment;
  const ca = fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT);
  const sendTls = (method, payload, { abortAfterHeaders = false } = {}) => new Promise((resolve, reject) => {
    const req = httpsRequest(new URL(`/v1beta/models/${model}:${method}`, env.AGY_LLM_GATEWAY_URL), {
      ca, method: "POST", agent: false, signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" },
    }, reply => {
      let text = "";
      reply.setEncoding("utf8");
      if (abortAfterHeaders) {
        reply.once("data", () => { req.destroy(); });
      }
      reply.on("data", chunk => { text += chunk; });
      reply.once("aborted", () => resolve({ status: reply.statusCode, headers: reply.headers, requestId: reply.headers["x-request-id"], text, interrupted: true }));
      reply.once("end", () => resolve({ status: reply.statusCode, headers: reply.headers, requestId: reply.headers["x-request-id"], text, interrupted: false }));
    });
    req.once("error", error => {
      if (abortAfterHeaders) resolve({ status: 0, headers: {}, requestId: null, text: "", interrupted: true });
      else reject(error);
    });
    req.end(JSON.stringify(payload));
  });
  const waitIdle = async () => {
    for (let i = 0; i < 80; i++) {
      const snap = handler.snapshot();
      if (snap.stream_performance.active_total === 0 && snap.requests.by_route.antigravity.active === 0) return snap;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return handler.snapshot();
  };

  // 1. Normal streaming completion over real TLS.
  nextResponse = () => new Response('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } });
  const streamRes = await sendTls("streamGenerateContent", { sessionId: "tls-stream", contents: [{ role: "user", parts: [{ text: "hi" }] }] });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.text, /hello/);
  let snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  assert.equal(handler.busy(), false);
  assert.equal(snap.stream_performance.recent_requests.find(row => row.request_id === streamRes.requestId)?.outcome, "completed");

  // 2. Normal non-streaming completion over real TLS.
  nextResponse = () => Response.json({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "json ok" }, finish_reason: "stop" }] });
  const jsonRes = await sendTls("generateContent", { sessionId: "tls-json", contents: [{ role: "user", parts: [{ text: "hi json" }] }] });
  assert.equal(jsonRes.status, 200);
  assert.match(jsonRes.text, /json ok/);
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  assert.equal(snap.stream_performance.recent_requests.find(row => row.request_id === jsonRes.requestId)?.outcome, "completed");

  // 3. Disconnect before headers -> reattach #2 -> disconnect #2 -> reattach #3 -> complete with 1 upstream dispatch.
  const beforeReattach = dispatches;
  const gate3 = Promise.withResolvers(), started3 = Promise.withResolvers();
  nextResponse = () => { started3.resolve();return gate3.promise; };
  const turn3 = { sessionId: "tls-double-reattach", contents: [{ role: "user", parts: [{ text: "retry twice" }] }] };
  const dropOnce = () => new Promise(resolve => {
    const req = httpsRequest(new URL(`/v1beta/models/${model}:streamGenerateContent`, env.AGY_LLM_GATEWAY_URL), {
      ca, method: "POST", agent: false,
      headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" },
    });
    req.on("error", () => {});
    req.end(JSON.stringify(turn3));
    resolve(req);
  });
  const req3a = await dropOnce();
  await started3.promise;
  req3a.destroy();
  for (let i = 0; i < 20; i++) {
    if (handler.snapshot().stream_performance.active_total === 1) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  const req3b = await dropOnce();
  await new Promise(resolve => setTimeout(resolve, 40));
  req3b.destroy();
  await new Promise(resolve => setTimeout(resolve, 40));
  const res3cPromise = sendTls("streamGenerateContent", turn3);
  await new Promise(resolve => setTimeout(resolve, 40));
  gate3.resolve(new Response('data: {"choices":[{"delta":{"content":"third socket ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } }));
  const res3c = await res3cPromise;
  assert.equal(res3c.status, 200);
  assert.match(res3c.text, /third socket ok/);
  assert.equal(dispatches, beforeReattach + 1);
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  const rec3c = snap.stream_performance.recent_requests.find(row => row.request_id === res3c.requestId);
  assert.equal(rec3c?.outcome, "completed");
  assert.ok(rec3c?.context?.reconnect_request_id);
  const rec3a = snap.stream_performance.recent_requests.find(row => row.request_id === rec3c.context.reconnect_request_id);
  assert.equal(rec3a?.outcome, "completed");

  // 4. Reattached request receives upstream HTTP 502 -> both settle as failed, single http_errors row, zero unknown.
  const errorsBefore = handler.snapshot().http_errors.total;
  const gate4 = Promise.withResolvers(), started4 = Promise.withResolvers();
  nextResponse = () => { started4.resolve();return gate4.promise; };
  const turn4 = { sessionId: "tls-reattach-error", contents: [{ role: "user", parts: [{ text: "upstream fail" }] }] };
  const req4a = httpsRequest(new URL(`/v1beta/models/${model}:streamGenerateContent`, env.AGY_LLM_GATEWAY_URL), {
    ca, method: "POST", agent: false,
    headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" },
  });
  req4a.on("error", () => {});
  req4a.end(JSON.stringify(turn4));
  await started4.promise;
  req4a.destroy();
  await new Promise(resolve => setTimeout(resolve, 40));
  const res4bPromise = sendTls("streamGenerateContent", turn4);
  await new Promise(resolve => setTimeout(resolve, 40));
  gate4.resolve(new Response("bad gateway", { status: 502, headers: { "content-type": "text/plain" } }));
  const res4b = await res4bPromise;
  assert.equal(res4b.status, 502);
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  const rec4b = snap.stream_performance.recent_requests.find(row => row.request_id === res4b.requestId);
  assert.equal(rec4b?.outcome, "failed");
  assert.ok(rec4b?.context?.reconnect_request_id);
  assert.equal(snap.http_errors.total, errorsBefore + 1);

  // 5. Interrupted stream destroys response after headers -> settled as failed; retry gets 409 with x-should-retry: false + reconnect_request_id.
  const beforeInterrupt = dispatches;
  nextResponse = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      setTimeout(() => controller.error(new Error("upstream reset")), 20);
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const turn5 = { sessionId: "tls-interrupted-409", contents: [{ role: "user", parts: [{ text: "break mid stream" }] }] };
  const interrupted = await sendTls("streamGenerateContent", turn5);
  assert.equal(interrupted.interrupted, true);
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  assert.equal(snap.stream_performance.recent_requests.find(row => row.request_id === interrupted.requestId)?.outcome, "failed");

  const retry409 = await sendTls("streamGenerateContent", turn5);
  assert.equal(retry409.status, 409);
  assert.equal(retry409.headers["x-should-retry"], "false");
  assert.equal(dispatches, beforeInterrupt + 1);
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  const err409 = snap.http_errors.recent.find(row => row.request_id === retry409.requestId);
  assert.equal(err409?.code, "ccdx_antigravity_continuation_outcome_unknown");
  assert.equal(err409?.reconnect_request_id, interrupted.requestId);

  // 6. Client aborts mid-delivery -> settles as cancelled with active_total 0.
  const hold6 = Promise.withResolvers();
  nextResponse = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"streaming"}}]}\n\n'));
      hold6.promise.then(() => controller.close());
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const aborted6 = await sendTls("streamGenerateContent", { sessionId: "tls-client-cancel", contents: [{ role: "user", parts: [{ text: "cancel me" }] }] }, { abortAfterHeaders: true });
  assert.equal(aborted6.interrupted, true);
  hold6.resolve();
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);

  // 7. Detached request fails upstream while no client is attached -> settles cleanly with active_total 0.
  const gate7 = Promise.withResolvers(), started7 = Promise.withResolvers();
  nextResponse = () => { started7.resolve(); return gate7.promise; };
  const req7 = httpsRequest(new URL(`/v1beta/models/${model}:streamGenerateContent`, env.AGY_LLM_GATEWAY_URL), {
    ca, method: "POST", agent: false,
    headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" },
  });
  req7.on("error", () => {});
  req7.end(JSON.stringify({ sessionId: "tls-detached-fail", contents: [{ role: "user", parts: [{ text: "fail while detached" }] }] }));
  await started7.promise;
  req7.destroy();
  await new Promise(resolve => setTimeout(resolve, 40));
  gate7.reject(new Error("upstream socket dropped while detached"));
  snap = await waitIdle();
  assert.equal(snap.stream_performance.active_total, 0);
  assert.equal(snap.requests.by_route.antigravity.active, 0);
  assert.equal(snap.stream_performance.by_route.antigravity.terminal_outcomes.totals.unknown, 0);
});

test("OpenAI chat gateway restores cross-frame privacy tokens across reasoning fields and array content with >16 frames", { timeout: 10_000 }, async t => {
  const f = fixture(t, "stopped"), alias = "ccdx-copilot-gemini-4-carbon-high";
  const placeholder = "{{CCDX_" + "e".repeat(24) + "}}", secret = "private-reasoning-secret";
  let gateway, released = 0;
  const restoreDeep = value => typeof value === "string"
    ? value.replaceAll(placeholder, secret)
    : Array.isArray(value) ? value.map(restoreDeep)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreDeep(v)]))
    : value;
  const privacy = {
    prepareSession: async body => ({
      count: 1, body,
      restoreText: value => value.replaceAll(placeholder, secret),
      restoreValue: restoreDeep,
      release() { released++; },
    }),
  };
  const frames = [
    { choices: [{ delta: { reasoning_content: "think " + placeholder.slice(0, 12) } }] },
    { choices: [{ delta: { reasoning_content: placeholder.slice(12) + " end" } }] },
    { choices: [{ delta: { reasoning_text: "rt " + placeholder.slice(0, 10) } }] },
    { choices: [{ delta: { reasoning_text: placeholder.slice(10) } }] },
    { choices: [{ delta: { reasoning: "r " + placeholder.slice(0, 14) } }] },
    { choices: [{ delta: { reasoning: placeholder.slice(14) } }] },
    { choices: [{ delta: { content: [{ type: "text", text: "part " + placeholder.slice(0, 9) }] } }] },
    { choices: [{ delta: { content: [{ type: "text", text: placeholder.slice(9) }] } }] },
    ...Array.from({ length: 14 }, (_, i) => ({ choices: [{ delta: { content: ` c${i}` } }] })),
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
  const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  const runtime = f.createRuntime({ ...f.options, guardSource: undefined, privacy, readToken: () => "synthetic-chat-account",
    applicationControl: { snapshot: () => ({}), check: async () => {}, openStandaloneAntigravity: async prepare => {
      gateway = await prepare({ version: "2.38.0" });return { status: "opened" };
    } },
    client: { async chatCompletions(_body, options) { options.onUpstreamStart();return new Response(wire, { headers: { "content-type": "text/event-stream" } }); } } });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  await runtime.action({ action: "gateway-open", wire_protocol: "openai" });
  const env = gateway.environment;
  const reply = await new Promise((resolve, reject) => {
    const req = httpsRequest(new URL("/v1/chat/completions", env.AGY_LLM_GATEWAY_URL), { ca: fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),
      method: "POST", agent: false, signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" } }, res => {
      let text = "";res.setEncoding("utf8");res.on("data", chunk => { text += chunk; });
      res.once("end", () => resolve({ status: res.statusCode, text }));
    });
    req.once("error", reject);
    req.end(JSON.stringify({ model: alias, stream: true, messages: [{ role: "user", content: "hi" }] }));
  });
  assert.equal(reply.status, 200, reply.text);
  assert.doesNotMatch(reply.text, /\{\{CCDX_/);
  const parsed = reply.text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]").map(line => JSON.parse(line.slice(6)));
  assert.equal(parsed.map(p => p.choices?.[0]?.delta?.reasoning_content || "").join(""), `think ${secret} end`);
  assert.equal(parsed.map(p => p.choices?.[0]?.delta?.reasoning_text || "").join(""), `rt ${secret}`);
  assert.equal(parsed.map(p => p.choices?.[0]?.delta?.reasoning || "").join(""), `r ${secret}`);
  assert.equal(parsed.map(p => Array.isArray(p.choices?.[0]?.delta?.content) ? p.choices[0].delta.content.map(c => c.text).join("") : p.choices?.[0]?.delta?.content || "").join(""),
    `part ${secret}` + Array.from({ length: 14 }, (_, i) => ` c${i}`).join(""));
  assert.equal(released, 1);
});

test("startAntigravityGateway disables Node requestTimeout while preserving headersTimeout", async t => {
  const { startAntigravityGateway } = await import("../src/antigravity-gateway.mjs");
  const { createServer } = await import("node:https");
  let capturedOptions;
  const gateway = await startAntigravityGateway({
    handle(_req, res) { res.writeHead(200); res.end("ok"); },
    createServerImpl(options, listener) {
      capturedOptions = options;
      return createServer(options, listener);
    },
  });
  t.after(() => gateway.close());
  assert.equal(capturedOptions.headersTimeout, 10_000);
  assert.equal(capturedOptions.requestTimeout, 0);
  assert.equal(capturedOptions.minVersion, "TLSv1.2");
});

test("gateway snapshot avoids hardcoded Google copy, refreshes stale last_operation.app, and separates normal tool_wait from interrupted tool recovery", { timeout: 10_000 }, async t => {
  const f = fixture(t, "stopped"), alias = "ccdx-copilot-gemini-4-carbon-high";
  let gateway, appState = { status: "starting", running: false, launch_mode: "gateway", inspection: 1 };
  const runtime = f.createRuntime({
    ...f.options, guardSource: undefined, readToken: () => "synthetic-gateway-snapshot",
    applicationControl: {
      snapshot: () => ({ antigravity: appState }),
      check: async () => {},
      openStandaloneAntigravity: async prepare => {
        gateway = await prepare({ version: "2.38.0" });
        return { status: "opened", mode: "gateway", app: { ...appState } };
      },
    },
    client: {
      async chatCompletions(_body, options) {
        await options.onUpstreamStart();
        return new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_wait_1","type":"function","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n'
          + 'data: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  });

  await runtime.action({ action: "enable", accept_background_copilot: true });
  const opened = await runtime.action({ action: "gateway-open" });

  // Bug #11b: Gateway mode never claims Google for model_source or ordinary_chat_source
  assert.doesNotMatch(opened.model_source, /Google/);
  assert.doesNotMatch(opened.ordinary_chat_source, /Google/);
  assert.equal(opened.model_source, "GitHub Copilot");

  // Bug #11c: last_operation carries an ISO timestamp and reflects fresher applicationControl.snapshot().antigravity
  assert.equal(typeof opened.last_operation.at, "string");
  assert.ok(!Number.isNaN(Date.parse(opened.last_operation.at)));
  assert.equal(opened.last_operation.app.status, "starting");
  appState = { status: "managed", running: true, launch_mode: "gateway", inspection: 2 };
  const refreshed = runtime.snapshot();
  assert.equal(refreshed.last_operation.app.status, "managed");
  assert.equal(refreshed.last_operation.app.running, true);
  assert.equal(refreshed.last_operation.app.inspection, 2);

  // Bug #11a: normal tool_wait has interrupted: false + waiting_since, then flips to interrupted: true after recoverable tool error
  const env = gateway.environment, ca = fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT);
  const send = payload => new Promise((resolve, reject) => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    const req = httpsRequest(new URL(`/v1beta/models/${alias}:streamGenerateContent`, env.AGY_LLM_GATEWAY_URL), {
      ca, method: "POST", agent: false, signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY, "content-type": "application/json" },
    }, res => {
      let text = ""; res.setEncoding("utf8"); res.on("data", chunk => { text += chunk; });
      res.once("end", () => done({ status: res.statusCode, text }));
      res.once("close", () => done({ status: res.statusCode, text, interrupted: true }));
    });
    req.once("error", error => { if (!settled) { settled = true; reject(error); } });
    req.end(JSON.stringify(payload));
  });

  const base = { sessionId: "tool-wait-ux", contents: [{ role: "user", parts: [{ text: "run lookup" }] }], tools: [{ functionDeclarations: [{ name: "lookup" }] }] };
  const first = await send(base);
  assert.equal(first.status, 200, first.text);
  const normalWait = runtime.snapshot().recoveries.find(row => row.state === "tool");
  assert.ok(normalWait);
  assert.equal(normalWait.interrupted, false);
  assert.equal(typeof normalWait.waiting_since, "number");

  // Sending an incomplete tool turn (missing functionResponse) while waiting triggers ccdx_antigravity_incomplete_tool_turn -> marks interrupted: true
  const broken = await send({
    ...base,
    contents: [
      ...base.contents,
      { role: "model", parts: [{ functionCall: { id: "call_wait_1", name: "lookup", args: {} } }] },
    ],
  });
  assert.equal(broken.status, 400, broken.text);
  assert.match(broken.text, /CCDX recovery /);
  const flaggedWait = runtime.snapshot().recoveries.find(row => row.id === normalWait.id);
  assert.equal(flaggedWait?.state, "tool");
  assert.equal(flaggedWait?.interrupted, true);
  runtime.close();
});

test("antigravity runtime exposes lightweight busy() reflecting active requests", async t => {
  const f = fixture(t, "stopped");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const runtime = f.createRuntime({
    ...f.options,
    client: {
      async chatCompletions(_body, options) {
        options.onUpstreamStart();
        entered.resolve();
        await release.promise;
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      },
    },
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  assert.equal(runtime.busy(), false);

  const req = Readable.from([Buffer.from(JSON.stringify({
    model: "ccdx-copilot-gemini-4-carbon-high",
    requestType: "agent",
    request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
  }))]);
  req.method = "POST";
  req.url = "/antigravity/v1internal:streamGenerateContent?alt=sse";
  req.headers = { host: "127.0.0.1:2026", "content-type": "application/json", authorization: "Bearer GOOGLE_FIXTURE" };
  req.socket = { remoteAddress: "127.0.0.1" };
  const res = {
    destroyed: false, writableEnded: false, headersSent: false, statusCode: 200,
    writeHead(status) { this.statusCode = status; this.headersSent = true; return this; },
    flushHeaders() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    on() { return this; }, once() { return this; }, off() { return this; }, emit() { return false; },
  };
  const pending = runtime.handle(req, res);
  await entered.promise;
  assert.equal(runtime.busy(), true);
  release.resolve();
  await pending;
  assert.equal(runtime.busy(), false);
});

test("Google-mode Copilot conversations expose and arm non-legacy recoveries without exposing native gateway rows", async t => {
  const f = fixture(t, "stopped");
  let failTurn = false;
  const runtime = f.createRuntime({
    ...f.options,
    guardSource: undefined,
    readToken: () => "fixture-google-mode-user",
    nativeSources: () => [{ id: "api_fixture", name: "Gemini fixture", models: [{ id: "gemini-fixture" }] }],
    getSource: () => ({ profileId: () => "native:api_fixture", client: {} }),
    client: {
      async chatCompletions(body, dispatch) {
        await dispatch.onUpstreamStart();
        if (failTurn) {
          return new Response(
            "data: " + JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{ index: 0, id: "call_google_recover_1", type: "function", function: { name: "lookup", arguments: "{}" } }],
                },
                finish_reason: "tool_calls",
              }],
            }) + "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          "data: " + JSON.stringify({ choices: [{ delta: { content: "recovered in google mode" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  await runtime.action({ action: "models", native_source: "api_fixture" });
  const send = contents => {
    const req = Readable.from([JSON.stringify({
      model: "ccdx-copilot-gemini-4-carbon-high",
      requestType: "agent",
      request: {
        labels: { root_cascade_id: "google-mode-recovery" },
        tools: [{ functionDeclarations: [{ name: "lookup" }] }],
        contents,
      },
    })]);
    Object.assign(req, {
      method: "POST",
      url: "/antigravity/v1internal:streamGenerateContent?alt=sse",
      headers: { host: "127.0.0.1:2026", "content-type": "application/json", authorization: "Bearer GOOGLE_FIXTURE" },
      socket: { remoteAddress: "127.0.0.1" },
    });
    return invokeAdapterRequest({}, req, runtime.handle);
  };

  failTurn = true;
  const firstContents = [{ role: "user", parts: [{ text: "run lookup" }] }];
  const first = await send(firstContents);
  assert.equal(first.status, 200, first.text);

  // Trigger a recoverable incomplete tool turn while in Google mode (gateway inactive).
  const incomplete = await send([
    ...firstContents,
    { role: "model", parts: [{ functionCall: { id: "call_google_recover_1", name: "lookup", args: {} } }] },
  ]);
  assert.equal(incomplete.status, 400, incomplete.text);
  assert.match(incomplete.text, /ccdx app antigravity recover --id ([a-f0-9]{8})/);
  const code = incomplete.text.match(/ccdx app antigravity recover --id ([a-f0-9]{8})/)[1];

  let nativeRow;
  const nativeStore = createAntigravityContinuationStore({ home: f.home, env: f.options.env });
  try {
    const nativeEngine = createAntigravityContinuation(nativeStore);
    const nativeConv = nativeStore.conversation("native:api_fixture", "ccdx-api-api_fixture-gemini-fixture", ["session:native-hidden"]);
    const nativeTurn = nativeEngine.prepareNative(nativeConv.scope, "native:api_fixture", { contents: firstContents }, nativeConv.aliases);
    nativeTurn.begin();
    nativeTurn.headersReceived();
    nativeTurn.end();
    [nativeRow] = nativeEngine.recoveryRows("native:api_fixture");
  } finally {
    nativeStore.close();
  }
  assert.ok(nativeRow?.id);

  const snap = runtime.snapshot();
  assert.equal(snap.enterprise_gateway_running, false);
  const row = snap.recoveries.find(item => item.id.startsWith(code));
  assert.ok(row, JSON.stringify(snap.recoveries));
  assert.equal(row.state, "tool");
  assert.equal(row.interrupted, true);
  assert.equal(snap.recoveries.some(item => item.id === nativeRow.id), false);
  await assert.rejects(
    runtime.action({ action: "recover", confirmed: true, recovery_id: nativeRow.id }),
    { code: "ccdx_antigravity_continuation_recovery_expired" },
  );

  const armed = await runtime.action({ action: "recover", confirmed: true, recovery_id: row.id });
  assert.equal(armed.recoveries.find(item => item.id === row.id)?.state, "ready");

  failTurn = false;
  const resumed = await send([
    ...firstContents,
    { role: "user", parts: [{ text: "continue without that tool" }] },
  ]);
  assert.equal(resumed.status, 200, resumed.text);
  assert.match(resumed.text, /recovered in google mode/);
  assert.equal(runtime.snapshot().recoveries.some(item => item.id === row.id), false);
});

test("antigravity runtime exposes stale_recoveries and supports confirmed dismiss-recovery and dismiss-stale-recoveries", async t => {
  const f = fixture(t, "stopped");
  const token = "fixture-antigravity-dismiss-key";
  const copilotOwner = "github-credential:" + githubTokenFingerprint(token);
  const runtime = f.createRuntime({
    ...f.options,
    guardSource: undefined,
    readToken: () => token,
    nativeSources: () => [{ id: "api_fixture", name: "Gemini fixture", models: [{ id: "gemini-fixture" }] }],
    getSource: () => ({ profileId: () => "native:api_fixture", client: {} }),
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  await runtime.action({ action: "models", native_source: "api_fixture" });

  const day = 86_400_000;
  const staleAt = Date.now() - 10 * day;
  let staleId, freshId, foreignId;
  const staleStore = createAntigravityContinuationStore({ home: f.home, env: f.options.env }, { now: () => staleAt });
  try {
    const staleEngine = createAntigravityContinuation(staleStore, { now: () => staleAt });
    const conv = staleStore.conversation(copilotOwner, "ccdx-copilot-gemini-4-carbon-high", ["session:rt-stale"]);
    const turn = staleEngine.prepare(conv.scope, copilotOwner, { contents: [{ role: "user", parts: [{ text: "stale" }] }] }, conv.aliases);
    turn.begin({ messages: [{ role: "user", content: "stale" }] });
    turn.finish([{ id: "call_rt_stale", name: "lookup", args: {} }]);
    turn.end();
    staleId = turn.id;

    // Seed a foreign native owner stale recovery that must remain untouched when gateway is inactive.
    const nativeConv = staleStore.conversation("native:api_fixture", "ccdx-api-api_fixture-gemini-fixture", ["session:rt-native-stale"]);
    const nativeTurn = staleEngine.prepareNative(nativeConv.scope, "native:api_fixture", { contents: [{ role: "user", parts: [{ text: "native stale" }] }] }, nativeConv.aliases);
    nativeTurn.begin();
    nativeTurn.headersReceived();
    nativeTurn.end();
    [foreignId] = staleEngine.recoveryRows("native:api_fixture").map(row => row.id);
  } finally {
    staleStore.close();
  }

  const freshStore = createAntigravityContinuationStore({ home: f.home, env: f.options.env });
  try {
    const freshEngine = createAntigravityContinuation(freshStore);
    const conv = freshStore.conversation(copilotOwner, "ccdx-copilot-gemini-4-carbon-high", ["session:rt-fresh"]);
    const turn = freshEngine.prepare(conv.scope, copilotOwner, { contents: [{ role: "user", parts: [{ text: "fresh" }] }] }, conv.aliases);
    turn.begin({ messages: [{ role: "user", content: "fresh" }] });
    turn.headersReceived();
    turn.end();
    freshId = turn.id;
  } finally {
    freshStore.close();
  }

  const snap = runtime.snapshot();
  assert.equal(snap.stale_recoveries, 1);
  assert.equal(snap.recoveries.find(r => r.id === staleId)?.stale, true);
  assert.equal(snap.recoveries.find(r => r.id === freshId)?.stale, false);

  // Validation guards: missing confirmation, recovery_id on bulk prune, and foreign owner dismiss.
  await assert.rejects(runtime.action({ action: "dismiss-recovery", recovery_id: freshId }), { statusCode: 400 });
  await assert.rejects(runtime.action({ action: "dismiss-stale-recoveries" }), { statusCode: 400 });
  await assert.rejects(runtime.action({ action: "dismiss-stale-recoveries", confirmed: true, recovery_id: staleId }), { statusCode: 400 });
  await assert.rejects(runtime.action({ action: "dismiss-recovery", confirmed: true, recovery_id: foreignId }), {
    code: "ccdx_antigravity_continuation_recovery_expired",
  });

  // Bulk dismiss-stale-recoveries retires only the stale Copilot row.
  const pruned = await runtime.action({ action: "dismiss-stale-recoveries", confirmed: true });
  assert.equal(pruned.last_operation.status, "stale_recoveries_dismissed");
  assert.equal(pruned.last_operation.dismissed, 1);
  assert.equal(pruned.stale_recoveries, 0);
  assert.equal(pruned.recoveries.some(r => r.id === staleId), false);
  assert.equal(pruned.recoveries.some(r => r.id === freshId), true);

  // Second bulk prune is an honest no-op.
  const secondPrune = await runtime.action({ action: "dismiss-stale-recoveries", confirmed: true });
  assert.equal(secondPrune.last_operation.status, "no_stale_recoveries");
  assert.equal(secondPrune.last_operation.dismissed, 0);

  // Explicit single dismiss-recovery retires the remaining fresh row.
  const dismissed = await runtime.action({ action: "dismiss-recovery", confirmed: true, recovery_id: freshId });
  assert.equal(dismissed.last_operation.status, "recovery_dismissed");
  assert.equal(dismissed.recoveries.length, 0);

  // Foreign native stale recovery remained untouched because gateway was inactive.
  const verifyNative = createAntigravityContinuationStore({ home: f.home, env: f.options.env });
  try {
    const nativeEngine = createAntigravityContinuation(verifyNative);
    assert.equal(nativeEngine.recoveryRows("native:api_fixture").some(r => r.id === foreignId), true);
  } finally {
    verifyNative.close();
  }
});

test("backlog above 20 keeps full stale count off status and activity probes while stale_count=1 and prune remain exact", async t => {
  const f = fixture(t, "stopped");
  const token = "fixture-antigravity-backlog-key";
  const copilotOwner = "github-credential:" + githubTokenFingerprint(token);
  const day = 86_400_000;
  const staleAt = Date.now() - 10 * day;

  // Seed 12 stale recoveries older than 7 days, then 22 fresh recoveries so top-20 visible rows are all fresh.
  const staleStore = createAntigravityContinuationStore({ home: f.home, env: f.options.env }, { now: () => staleAt });
  try {
    const staleEngine = createAntigravityContinuation(staleStore, { now: () => staleAt });
    for (let i = 0; i < 12; i++) {
      const conv = staleStore.conversation(copilotOwner, "ccdx-copilot-gemini-4-carbon-high", [`session:bg-stale-${i}`]);
      const turn = staleEngine.prepare(conv.scope, copilotOwner, { contents: [{ role: "user", parts: [{ text: `stale-${i}` }] }] }, conv.aliases);
      turn.begin({ messages: [{ role: "user", content: `stale-${i}` }] });
      turn.headersReceived();
      turn.end();
    }
  } finally {
    staleStore.close();
  }

  const freshStore = createAntigravityContinuationStore({ home: f.home, env: f.options.env });
  try {
    const freshEngine = createAntigravityContinuation(freshStore);
    for (let i = 0; i < 22; i++) {
      const conv = freshStore.conversation(copilotOwner, "ccdx-copilot-gemini-4-carbon-high", [`session:bg-fresh-${i}`]);
      const turn = freshEngine.prepare(conv.scope, copilotOwner, { contents: [{ role: "user", parts: [{ text: `fresh-${i}` }] }] }, conv.aliases);
      turn.begin({ messages: [{ role: "user", content: `fresh-${i}` }] });
      turn.headersReceived();
      turn.end();
    }
  } finally {
    freshStore.close();
  }

  const runtime = f.createRuntime({
    ...f.options,
    guardSource: undefined,
    readToken: () => token,
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });

  // Fast status/summary snapshot skips full stale scan when capped at 20 rows (stale_recoveries: null).
  const fastSnap = runtime.snapshot();
  assert.equal(fastSnap.recoveries.length, 20);
  assert.equal(fastSnap.recoveries.filter(r => r.stale).length, 0);
  assert.equal(fastSnap.stale_recoveries, null);
  assert.equal((await runtime.action({ action: "summary" })).stale_recoveries, null);

  // Explicit include_stale_count computes the exact buried stale count (12).
  const exactSummary = await runtime.action({ action: "summary", include_stale_count: true });
  assert.equal(exactSummary.recoveries.length, 20);
  assert.equal(exactSummary.stale_recoveries, 12);

  // Guard: include_stale_count must be boolean and only allowed on status/summary.
  await assert.rejects(runtime.action({ action: "summary", include_stale_count: "yes" }), { statusCode: 400 });
  await assert.rejects(runtime.action({ action: "models", include_stale_count: true }), { statusCode: 400 });

  // Through the real adapter: activityProbe never calls snapshot() (or readToken()/SQLite), status/summary skip full scan, stale_count=1 returns 12.
  let readTokenCalls = 0;
  const handler = f.createHandler({
    env: f.options.env,
    dashboardOptions: { home: f.home },
    antigravityOptions: {
      ...f.options,
      guardSource: undefined,
      readToken: () => {
        readTokenCalls += 1;
        return token;
      },
    },
  });

  const getUi = url => {
    const req = Readable.from([]);
    Object.assign(req, {
      method: "GET",
      url,
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:2026", "x-ccdx-dashboard": "1" },
    });
    return invokeAdapterRequest({}, req, handler);
  };

  // Initialize antigravity runtime inside the adapter via summary route.
  const summaryRes = await getUi("/_ccdx/ui/gemini?scope=summary");
  assert.equal(summaryRes.status, 200, summaryRes.text);
  assert.equal(JSON.parse(summaryRes.text).recoveries.length, 20);
  assert.equal(JSON.parse(summaryRes.text).stale_recoveries, null);
  assert.ok(readTokenCalls >= 1);

  const callsBeforeProbes = readTokenCalls;
  for (let i = 0; i < 5; i++) {
    const probe = handler.activityProbe();
    assert.equal(probe.antigravity_gateway_running, false);
  }
  assert.equal(readTokenCalls, callsBeforeProbes, "activityProbe must not call antigravity.snapshot()");

  const statusRes = await getUi("/_ccdx/status");
  assert.equal(statusRes.status, 200, statusRes.text);
  assert.equal(JSON.parse(statusRes.text).gemini.recoveries.length, 20);
  assert.equal(JSON.parse(statusRes.text).gemini.stale_recoveries, null);

  const exactRes = await getUi("/_ccdx/ui/gemini?scope=summary&stale_count=1");
  assert.equal(exactRes.status, 200, exactRes.text);
  assert.equal(JSON.parse(exactRes.text).stale_recoveries, 12);

  // Bulk prune retires all 12 buried stale recoveries while keeping all 22 fresh recoveries intact.
  const pruned = await runtime.action({ action: "dismiss-stale-recoveries", confirmed: true });
  assert.equal(pruned.last_operation.status, "stale_recoveries_dismissed");
  assert.equal(pruned.last_operation.dismissed, 12);
  assert.equal(pruned.recoveries.length, 20);
  assert.equal(pruned.stale_recoveries, 0);
});

test("native Google HTTP 200 SSE 429 errors keep exact wire bytes while surfacing structured http_errors diagnostics", async t => {
  const f = fixture(t);
  await f.runtime.action({ action: "enable", accept_background_copilot: true });
  const wire = 'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for Bearer sk-private-secret"}}\n\n';
  const handler = f.createHandler({
    env: {},
    dashboardOptions: { home: f.home },
    codexModelRegistry: { models: catalog },
    antigravityOptions: {
      readToken: () => "synthetic-google-sse-429",
      googleFetch: async () => new Response(wire, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "retry-after": "9",
          "x-request-id": "google-sse-429",
        },
      }),
    },
  });
  const payload = {
    model: "gemini-native",
    requestType: "agent",
    request: {
      labels: { root_cascade_id: "google-sse-429" },
      contents: [{ role: "user", parts: [{ text: "fixture" }] }],
    },
  };
  const req = Readable.from([JSON.stringify(payload)]);
  Object.assign(req, {
    method: "POST",
    url: "/antigravity/v1internal:streamGenerateContent?alt=sse",
    socket: { remoteAddress: "127.0.0.1" },
    headers: {
      host: "127.0.0.1",
      "content-type": "application/json",
      authorization: "Bearer synthetic-native-app",
    },
  });
  const response = await invokeAdapterRequest({}, req, handler);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.text, wire);

  const snapshot = handler.snapshot();
  const failure = snapshot.http_errors.recent.find(row => row.request_id === response.headers["X-Request-Id"]);
  assert.ok(failure, "HTTP 200 embedded SSE 429 must be recorded in http_errors");
  assert.equal(failure.http_status, 200);
  assert.equal(failure.upstream_http_status, 429);
  assert.equal(failure.origin, "upstream_event");
  assert.equal(failure.code, "ccdx_antigravity_stream_failed");
  assert.equal(failure.error_body, "structured");
  assert.equal(failure.error_type, "RESOURCE_EXHAUSTED");
  assert.equal(failure.upstream_code, "quota_exhausted");
  assert.equal(failure.retry_after, "9");
  assert.equal(failure.upstream_request_id, "google-sse-429");
  assert.equal(failure.diagnostic_message, undefined);

  const perf = snapshot.stream_performance.recent_requests.find(row => row.request_id === response.headers["X-Request-Id"]);
  assert.equal(perf?.outcome, "failed");
  assert.equal(perf?.origin, "upstream_event");
  assert.equal(perf?.context?.usage_state, "missing");
});

test("Antigravity gateway catalog advertises prompt input limits for Copilot and custom Gemini models", async t => {
  const f = fixture(t, "stopped");
  let gateway;
  const limitedCatalog = {
    data: [{
      id: "gemini-4-carbon",
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        supports: { reasoning_effort: ["high"] },
        limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 872_000, max_output_tokens: 64_000 },
      },
    }],
  };
  const runtime = f.createRuntime({
    ...f.options,
    models: () => limitedCatalog,
    readToken: () => "synthetic-copilot-limit-account",
    guardSource: undefined,
    applicationControl: {
      snapshot: () => ({}),
      check: async () => {},
      openStandaloneAntigravity: async prepare => { gateway = await prepare({ version: "2.37.0" }); return { status: "opened" }; },
    },
    nativeSources: () => [{
      id: "api_gemini",
      name: "Custom Gemini",
      models: [{
        id: "gemini-custom",
        capability: { values: { context_window: 200_000, max_input_tokens: 128_000, max_output_tokens: 16_000 } },
      }],
    }],
    getSource: () => ({ profileId: () => "native:api_gemini", client: {} }),
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  await runtime.action({ action: "models", native_source: "api_gemini" });
  assert.equal(runtime.snapshot().models[0].context_window, 1_000_000);
  assert.equal(runtime.snapshot().model_groups[0].context_window, 1_000_000);
  await runtime.action({ action: "gateway-open" });
  const env = gateway.environment;
  const response = await new Promise((resolve, reject) => {
    const req = httpsRequest(new URL("/v1beta/models", env.AGY_LLM_GATEWAY_URL), {
      ca: fs.readFileSync(env.AGY_LLM_GATEWAY_CA_CERT),
      agent: false,
      method: "GET",
      signal: AbortSignal.timeout(6000),
      headers: { authorization: "Bearer " + env.AGY_LLM_GATEWAY_API_KEY },
    }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(response.status, 200);
  const byName = Object.fromEntries(response.body.models.map(entry => [entry.name, entry]));
  assert.equal(byName["models/ccdx-copilot-gemini-4-carbon-high"].inputTokenLimit, 872_000);
  const custom = response.body.models.find(entry => entry.displayName.includes("Custom Gemini"));
  assert.equal(custom?.inputTokenLimit, 128_000);
});

test("Antigravity runtime passes separate promptLimit and contextWindow to compaction for Copilot and custom Gemini", async t => {
  const f = fixture(t);
  const limitedCatalog = {
    data: [{
      id: "gemini-4-carbon",
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        supports: { vision: true, reasoning_effort: ["high"] },
        limits: { max_context_window_tokens: 32_000, max_prompt_tokens: 16_000, max_output_tokens: 16_000 },
      },
    }],
  };
  const copilotCalls = [];
  const customCalls = [];
  const apiProvider = createApiProvider({
    config: {
      id: "api_gemini",
      name: "Custom Gemini",
      base_url: "https://gemini.example.test",
      endpoints: { gemini: "https://gemini.example.test/v1beta" },
      models: [{
        id: "gemini-custom",
        protocols: ["gemini"],
        capabilities: { context_window: 32_000, max_input_tokens: 16_000, max_output_tokens: 16_000 },
      }],
    },
    secrets: { get: async () => "synthetic-gemini-fixture-token" },
    env: {},
    networkFactory: async () => ({
      healthy: () => true,
      close() {},
      retire: async () => {},
      async fetch(url, init) {
        const parsed = JSON.parse(init.body);
        customCalls.push({ url: String(url), body: parsed });
        if (customCalls.length === 1) {
          return Response.json({
            error: { message: "The input token count (20000) exceeds the maximum number of tokens allowed (16000)." },
          }, { status: 400 });
        }
        if (String(url).includes("streamGenerateContent")) {
          return new Response(
            "data: " + JSON.stringify({
              candidates: [{ index: 0, content: { role: "model", parts: [{ text: "runtime custom summary" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
            }) + "\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({
          candidates: [{ index: 0, content: { role: "model", parts: [{ text: "runtime custom continuation" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
        });
      },
    }),
  });
  t.after(() => apiProvider.close());

  const compaction = createContextCompactionService({ recordUsageFn() {} });
  const runtime = f.createRuntime({
    ...f.options,
    models: () => limitedCatalog,
    compaction,
    readToken: () => "synthetic-copilot-compaction-account",
    client: {
      async chatCompletions(value, options) {
        options.onUpstreamStart?.();
        copilotCalls.push(value);
        if (copilotCalls.length === 1) {
          return Response.json({ error: { type: "invalid_request_error", message: "Range of input length should be [1, 16000]" } }, { status: 400 });
        }
        return Response.json({
          model: value.model,
          usage: { prompt_tokens: 7, completion_tokens: 2 },
          choices: [{ index: 0, message: { content: "runtime copilot continuation" }, finish_reason: "stop" }],
        });
      },
    },
    nativeSources: () => [{
      id: "api_gemini",
      name: "Custom Gemini",
      models: apiProvider.models("gemini"),
    }],
    getSource: id => id === "api_gemini" ? apiProvider : null,
  });
  await runtime.action({ action: "enable", accept_background_copilot: true });
  await runtime.action({ action: "models", native_source: "api_gemini" });

  const runtimeSnapshot = runtime.snapshot();
  assert.equal(runtimeSnapshot.models[0].context_window, 32_000);
  assert.equal(runtimeSnapshot.model_groups[0].context_window, 32_000);

  const shortHistory = [
    { role: "user", parts: [{ text: "keep requirements" }] },
    { role: "model", parts: [{ text: "verified old facts" }] },
    { role: "user", parts: [{ text: "compact" }] },
  ];
  const send = payload => {
    const req = Readable.from([JSON.stringify(payload)]);
    Object.assign(req, {
      method: "POST",
      url: "/antigravity/v1internal:generateContent",
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1", "content-type": "application/json", authorization: "Bearer synthetic-native-app" },
    });
    return invokeAdapterRequest({}, req, runtime.handle);
  };

  // Copilot runtime path: context_window=32000, max_prompt_tokens=16000, maxOutputTokens=12000 -> 200.
  const copilotRes = await send({
    model: "ccdx-copilot-gemini-4-carbon-high",
    requestType: "summarization",
    request: {
      labels: { root_cascade_id: "runtime-copilot-compact" },
      contents: shortHistory,
      generationConfig: { maxOutputTokens: 12_000 },
    },
  });
  assert.equal(copilotRes.status, 200, copilotRes.text);
  assert.equal(copilotCalls.length, 3);
  assert.match(copilotRes.text, /runtime copilot continuation/);

  // Custom Gemini runtime path (via real createApiProvider): context_window=32000, max_input_tokens=16000, maxOutputTokens=12000 -> 200.
  const customRes = await send({
    model: "ccdx-gemini-api_gemini-gemini-custom",
    requestType: "summarization",
    request: {
      labels: { root_cascade_id: "runtime-custom-gemini-compact" },
      contents: shortHistory,
      generationConfig: { maxOutputTokens: 12_000 },
    },
  });
  assert.equal(customRes.status, 200, customRes.text);
  assert.equal(customCalls.length, 3);
  assert.match(customRes.text, /runtime custom continuation/);
});
