import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createAdapterHandler} from '../src/adapter.mjs';
import {createProviderRuntime} from '../src/provider-runtime.mjs';
import {readClientGatewayKeys} from '../src/client-gateway-keys.mjs';
import {createConversationSourceGuard} from '../src/conversation-source-guard.mjs';
import {runWithRequestContext,observeRequestedModel} from '../src/request-context.mjs';
import {hostedCodexAttribution} from '../src/request-application.mjs';
import {createApiProvider} from '../src/providers/api.mjs';

process.env.CCDX_DISABLE_USAGE='1';

test('custom sources enforce explicit hosted search support for the selected protocol', async t => {
  const protocolModels = ['responses', 'chat'].flatMap(protocol => ['on','off','unknown'].map(state => ({
    id:protocol+'-'+state,protocols:[protocol],...(state==='unknown'?{}:{capabilities:{web_search:state==='on'?[protocol]:[]}}),
  })));
  const provider=createApiProvider({config:{id:'api_fixture',name:'Fixture',base_url:'https://example.test/v1',
    endpoints:{responses:'https://example.test/v1/responses',chat:'https://example.test/v1/chat/completions'},
    models:protocolModels}});
  t.after(()=>provider.close());
  const search={type:'web_search'}, helper={type:'function',name:'web_search'};
  for(const protocol of ['responses','chat']){
    for (const state of ['on','off','unknown']){
      const body={model:protocol+'-'+state,tools:[search,helper]};
      provider.applyRequestPolicies(body);
      assert.deepEqual(body.tools,state==='off'?[helper]:[search,helper]);
    }
    assert.throws(()=>provider.applyRequestPolicies({model:protocol+'-off',tools:[search],tool_choice:'required'}),
      {code:'ccdx_api_web_search_unavailable',statusCode:400});
    assert.throws(()=>provider.applyRequestPolicies({model:protocol+'-off',tools:[search,helper],tool_choice:search}),
      {code:'ccdx_api_web_search_unavailable',statusCode:400});
  }
});

test('a configured Chat source preserves non-stream tools, usage and diagnostic host attribution', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccdx-custom-chat-'));
  const env = {CCDX_M365:'0'};
  const upstream = [];
  const runtime = createProviderRuntime({
    home, env, githubRegistry: {models:{data:[]}},
    secretStore: {set:async()=>{},get:async()=> 'synthetic-key',close(){}},
    inspectDesktop: async () => false,
    createApi: options => createApiProvider({
      ...options,
      networkFactory: async () => ({
        close() {},
        async fetch(url, request) {
          if (url.endsWith('/models')) return Response.json({data:[{id:'chat-fixture',supported_endpoints:['/v1/chat/completions']}]});
          assert.ok(url.endsWith('/chat/completions'));
          upstream.push(JSON.parse(request.body));
          if (upstream.length > 1) return Response.json({error:{message:'unavailable'}},{status:503});
          return Response.json({
            model:'chat-fixture',
            choices:[{message:{tool_calls:[{id:'call_fixture',type:'function',function:{name:'lookup',arguments:'{}'}}]},finish_reason:'tool_calls'}],
            usage:{prompt_tokens:7,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:3},
              completion_tokens_details:{reasoning_tokens:0}},
          });
        },
      }),
    }),
  });
  const handler = createAdapterHandler({providerRuntime:runtime});
  const server = http.createServer(handler);
  t.after(async () => {
    handler.cleanup?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await runtime.close();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const saved = await runtime.manageConnections({operation:'save_api',config:{
    name:'Custom Chat',base_url:'https://example.test/v1',endpoints:{chat:'https://example.test/v1/chat/completions'},
    auth_header:'bearer',models:[{id:'chat-fixture',protocols:['chat']}],
  },key:'synthetic-key',allowed:['codex']});
  const source = saved.providers.find(provider => !provider.builtin).id;
  await runtime.manageConnections({operation:'client',id:'codex',enabled:true,allowed:[source],source,deployments:[{source,model:'chat-fixture'}]});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const markers = {'x-codex-window-id':'synthetic-window','x-codex-turn-metadata':'synthetic-metadata'};
  const client = readClientGatewayKeys({home,env}).codex;
  const send = originator => fetch(`http://127.0.0.1:${server.address().port}/v1/responses`,{
    method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${client}`,originator,...markers},
    body:JSON.stringify({model:'chat-fixture',input:'fixture',tools:[{type:'function',name:'lookup',parameters:{type:'object',properties:{}}}],stream:false}),
  });
  const response = await send('T3 Code');
  assert.equal(response.status,200);
  const data = await response.json();
  assert.equal(upstream[0].stream,false);
  assert.equal(upstream[0].stream_options,undefined);
  assert.equal(data.output.find(item => item.type === 'function_call')?.call_id,'call_fixture');
  assert.deepEqual(data.usage,{input_tokens:10,output_tokens:2,total_tokens:12,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:0}});
  const row = handler.snapshot().stream_performance.recent_requests.at(-1);
  assert.equal(row.request_host,'t3_code');
  assert.equal(row.execution_engine,'codex');
  assert.doesNotMatch(JSON.stringify(row),/synthetic-window|synthetic-metadata/);
  assert.deepEqual(hostedCodexAttribution({'user-agent':'Claude Code/2.1.0',...markers}),{request_host:'claude_code',execution_engine:'codex'});
  assert.equal(hostedCodexAttribution({originator:'Claude Code','x-codex-window-id':markers['x-codex-window-id']}),undefined);
  const unavailable = await send('Claude Code');
  assert.equal(unavailable.status,503);
  await unavailable.text();
});
test('model resolution failures retain their requested model and app without any upstream call',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-request-evidence-')),env={CCDX_M365:'0'};
 const registry={models:{data:[{id:'gpt-visible',supported_endpoints:['/responses']}]}};let calls=0;
 const runtime=createProviderRuntime({home,env,githubRegistry:registry,githubClient:{responses:async()=>{calls++;throw Error('unexpected');}},secretStore:{close(){}},inspectDesktop:async()=>false});
 await runtime.manageConnections({operation:'client',id:'codex',enabled:true,allowed:['github'],deployments:[{source:'github',model:'gpt-visible'}]});
 const handler=createAdapterHandler({providerRuntime:runtime,modelRegistry:registry});
 const server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{handler.dispose?.();server.closeAllConnections();await new Promise(r=>server.close(r));await runtime.close();fs.rmSync(home,{recursive:true,force:true});});
 const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/responses`,{method:'POST',headers:{'Content-Type':'application/json',originator:'codex_app'},body:JSON.stringify({model:'gpt-unselected',input:'private synthetic prompt'})});
 assert.equal(response.status,400);assert.equal((await response.json()).error.reason,'ccdx_model_not_selected');assert.equal(calls,0);
 const issue=handler.snapshot().http_errors.capability_recent.at(-1);
 assert.equal(issue.model,'gpt-unselected');assert.equal(issue.requested_model,'gpt-unselected');assert.equal(issue.application,'codex_app');assert.equal(issue.reason,'ccdx_model_not_selected');assert.equal(issue.upstream_attempts,0);assert.equal(handler.snapshot().stream_performance.recent_requests.at(-1).rejection_reason,'ccdx_model_not_selected');assert.doesNotMatch(JSON.stringify(issue),/private synthetic/);
 await runtime.manageConnections({operation:'client',id:'codex',enabled:false,allowed:['github']});
 const off=await fetch(`http://127.0.0.1:${server.address().port}/v1/responses`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-visible',input:'synthetic'})});
 assert.equal(off.status,503);await off.text();
 const notice=handler.snapshot().http_errors.capability_recent.at(-1);assert.equal(notice.reason,'ccdx_client_source_disabled');assert.equal(handler.snapshot().http_errors.actionable_recent.length,0);
});

test('Claude API counts retain source, model, HTTP origin and real or cached call counts',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-count-evidence-')),env={CCDX_M365:'0'};let upstream=0;
 const {createApiProvider}=await import('../src/providers/api.mjs');
 const runtime=createProviderRuntime({home,env,githubRegistry:{models:{data:[]}},secretStore:{set:async()=>{},get:async()=> 'synthetic-secret-key',close(){}},inspectDesktop:async()=>false,
  createApi:options=>createApiProvider({...options,networkFactory:async()=>({close(){},fetch:async()=>{upstream++;return Response.json({error:{code:'missing'}},{status:404});}})})});
 const saved=await runtime.manageConnections({operation:'save_api',config:{name:'Example',base_url:'https://example.test/v1',endpoints:{messages:'https://example.test/v1/messages'},auth_header:'bearer',models:[{id:'reasoner-model',protocols:['messages']}]},key:'synthetic-secret-key',allowed:['claude_app']});
 const id=saved.providers.find(x=>!x.builtin).id;
 await runtime.manageConnections({operation:'client',id:'claude_app',enabled:true,allowed:[id],deployments:[{source:id,model:'reasoner-model'}]});
 const handler=createAdapterHandler({providerRuntime:runtime}),server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{handler.dispose?.();server.closeAllConnections();await new Promise(r=>server.close(r));await runtime.close();fs.rmSync(home,{recursive:true,force:true});});
 const key=readClientGatewayKeys({home,env}).claude_app;
 for(let i=0;i<2;i++){
  const response=await fetch(`http://127.0.0.1:${server.address().port}/anthropic/v1/messages/count_tokens`,{method:'POST',headers:{'Content-Type':'application/json','x-api-key':key},body:JSON.stringify({model:'reasoner-model',messages:[]})});
  assert.equal(response.status,404);await response.text();
  const issue=handler.snapshot().http_errors.capability_recent.at(-1);
  assert.equal(issue.model,'reasoner-model');assert.equal(issue.provider,id);assert.equal(issue.application,'claude_app');assert.equal(issue.origin,i?'capability_cache':'upstream_http');assert.equal(issue.upstream_attempts,i?0:1);
 }
 assert.equal(handler.snapshot().http_errors.by_category.inference,0);
 assert.equal(handler.snapshot().http_errors.actionable_recent.length,0);
});

test('a count_tokens 501 is capability-only and does not disable subsequent Messages',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-count-501-')),env={CCDX_M365:'0'};let counts=0,messages=0;
 const {createApiProvider}=await import('../src/providers/api.mjs');
 const runtime=createProviderRuntime({home,env,githubRegistry:{models:{data:[]}},secretStore:{set:async()=>{},get:async()=> 'synthetic-key',close(){}},inspectDesktop:async()=>false,
  createApi:options=>createApiProvider({...options,networkFactory:async()=>({close(){},fetch:async(url)=>{
   if(url.endsWith('/models'))return Response.json({data:[{id:'reasoner-model',supported_endpoints:['/v1/messages']}]});
   if(url.endsWith('/count_tokens')){counts++;return Response.json({error:{code:'not_implemented'}},{status:501});}
   messages++;return Response.json({id:'msg_fixture',type:'message',role:'assistant',model:'reasoner-model',content:[{type:'text',text:'OK'}],stop_reason:'end_turn',usage:{input_tokens:2,output_tokens:1}});
  }})})});
 const saved=await runtime.manageConnections({operation:'save_api',config:{name:'Example',base_url:'https://example.test/v1',endpoints:{messages:'https://example.test/v1/messages'},auth_header:'bearer',models:[{id:'reasoner-model',protocols:['messages']}]},key:'synthetic-key',allowed:['claude_app']});
 const id=saved.providers.find(x=>!x.builtin).id;
 await runtime.manageConnections({operation:'client',id:'claude_app',enabled:true,allowed:[id],deployments:[{source:id,model:'reasoner-model'}]});
 const handler=createAdapterHandler({providerRuntime:runtime}),server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{handler.dispose?.();server.closeAllConnections();await new Promise(r=>server.close(r));await runtime.close();fs.rmSync(home,{recursive:true,force:true});});
 const key=readClientGatewayKeys({home,env}).claude_app,base=`http://127.0.0.1:${server.address().port}/anthropic/v1/messages`;
 const init={method:'POST',headers:{'Content-Type':'application/json','x-api-key':key},body:JSON.stringify({model:'reasoner-model',messages:[{role:'user',content:'synthetic'}],max_tokens:4})};
 for(let i=0;i<2;i++){const response=await fetch(base+'/count_tokens',init);assert.equal(response.status,501);await response.text();}
 const reply=await fetch(base,init);assert.equal(reply.status,200);assert.equal((await reply.json()).content[0].text,'OK');
 const snapshot=handler.snapshot();assert.equal(counts,2);assert.equal(messages,1);assert.equal(snapshot.http_errors.by_category.inference,0);
 assert.equal(snapshot.http_errors.capability_recent.at(-1).http_status,501);assert.equal(snapshot.http_errors.actionable_recent.length,0);
 assert.equal(runtime.connections().providers.find(provider=>provider.id===id).enabled,true);
});

test('diagnostic model capture rejects credential forms and arbitrary body content',()=>{
 for(const model of ['sk-private-value','Bearer private','x'.repeat(200),{value:'private'}]){const c={};runWithRequestContext(c,()=>observeRequestedModel({model}));assert.equal(c.requestedModel,undefined);}
});

test('a Claude child keeps a separate source guard while the parent and each child remain pinned',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-child-scope-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const guard=createConversationSourceGuard({home,env:{}}),body={messages:[{role:'user',content:'synthetic'}]},headers={'x-claude-code-session-id':'session-one'},salt='synthetic-key';
 await guard('claude_code','source-a',body,headers,salt);
 await guard('claude_code','source-b',body,{...headers,'x-claude-code-agent-id':'child-one'},salt);
 await guard('claude_code','source-a',body,headers,salt);
 await assert.rejects(()=>guard('claude_code','source-c',body,{...headers,'x-claude-code-agent-id':'child-one'},salt),{code:'ccdx_conversation_source_changed'});
 await assert.rejects(()=>guard('claude_code','source-b',body,headers,salt),{code:'ccdx_conversation_source_changed'});
});

test('manual Messages preserve declared budget adjustments, stop reason and safe transport causes',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-message-budget-')),env={CCDX_M365:'0'};let fail=false,sent;
 const {createApiProvider}=await import('../src/providers/api.mjs');
 const runtime=createProviderRuntime({home,env,githubClient:{},githubRegistry:{models:{data:[]}},secretStore:{set:async()=>{},get:async()=> 'synthetic-key',close(){}},configureClaude:()=>({app:'configured',code:'configured'}),inspectDesktop:async()=>false,
  createApi:options=>createApiProvider({...options,networkFactory:async()=>({close(){},fetch:async(url,options)=>{
   if(url.endsWith('/models'))return Response.json({data:[{id:'budget-model',supported_endpoints:['/v1/messages']}]});
   if(fail)throw Object.assign(Error('input=private-content'),{transport:{code:'ECONNRESET',phase:'tls',reused_socket:true}});
   sent=JSON.parse(options.body);return Response.json({id:'msg_budget',type:'message',model:'budget-model',content:[],stop_reason:'max_tokens',usage:{input_tokens:3,output_tokens:10}});
  }})})});
 t.after(async()=>{await runtime.close();fs.rmSync(home,{recursive:true,force:true});});
 const saved=await runtime.manageConnections({operation:'save_api',config:{name:'Example',base_url:'https://example.test/v1',endpoints:{messages:'https://example.test/v1/messages'},auth_header:'bearer',models:[{id:'budget-model',protocols:['messages'],capabilities:{context_window:128000,max_output_tokens:10}}]},key:'synthetic-key',allowed:['claude_app']});
 const id=saved.providers.find(x=>!x.builtin).id;await runtime.manageConnections({operation:'client',id:'claude_app',enabled:true,allowed:[id],deployments:[{source:id,model:'budget-model'}]});
 const handler=createAdapterHandler({providerRuntime:runtime}),server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{handler.dispose?.();server.closeAllConnections();await new Promise(r=>server.close(r));});
 const key=readClientGatewayKeys({home,env}).claude_app;
 const send=()=>fetch(`http://127.0.0.1:${server.address().port}/anthropic/v1/messages`,{method:'POST',headers:{'Content-Type':'application/json','x-api-key':key},body:JSON.stringify({model:'budget-model',messages:[],max_tokens:50})});
 const reply=await send();assert.equal(reply.status,200);await reply.text();assert.equal(sent.max_tokens,10);
 const row=runtime.snapshot().claude.requests.performance.recent_requests.at(-1);assert.equal(row.stop_reason,'max_tokens');assert.equal(row.context.max_output_tokens_requested,50);assert.equal(row.context.max_output_tokens_sent,10);assert.equal(row.context.output_tokens,10);assert.equal(row.context.context_window_tokens,128000);assert.equal(row.outcome,'incomplete');
 fail=true;const failed=await send();assert.equal(failed.status,502);const error=await failed.json();assert.equal(error.error.diagnostic.code,'ECONNRESET');
 const issue=handler.snapshot().http_errors.actionable_recent.at(-1);assert.deepEqual(issue.transport,{code:'ECONNRESET',phase:'tls',reused_socket:true});assert.doesNotMatch(JSON.stringify(issue),/private-content/);
});

test('Claude App attribution survives req.headers restoration and early 401/503 rejections without synthetic provider noise',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'ccdx-claude-attribution-')),env={CCDX_M365:'0'};
 const runtime=createProviderRuntime({home,env,githubClient:{},githubRegistry:{models:{data:[]}},secretStore:{set:async()=>{},get:async()=> 'synthetic-key',close(){}},inspectDesktop:async()=>false,
  createApi:options=>createApiProvider({...options,networkFactory:async()=>({close(){},fetch:async()=>Response.json({data:[{id:'allowed-model',supported_endpoints:['/v1/messages']}]})})})});
 const saved=await runtime.manageConnections({operation:'save_api',config:{name:'Example',base_url:'https://example.test/v1',endpoints:{messages:'https://example.test/v1/messages'},auth_header:'bearer',models:[{id:'allowed-model',protocols:['messages']}]},key:'synthetic-key',allowed:['claude_app']});
 const sourceId=saved.providers.find(x=>!x.builtin).id;
 await runtime.manageConnections({operation:'client',id:'claude_app',enabled:true,allowed:[sourceId],deployments:[{source:sourceId,model:'allowed-model'}]});
 const handler=createAdapterHandler({providerRuntime:runtime}),server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{handler.dispose?.();server.closeAllConnections();await new Promise(r=>server.close(r));await runtime.close();fs.rmSync(home,{recursive:true,force:true});});
 const key=readClientGatewayKeys({home,env}).claude_app,url=`http://127.0.0.1:${server.address().port}/anthropic/v1/messages`;

 // 1. Unauthenticated /anthropic/v1/messages without x-ccdx-client -> Anthropic 401 envelope + application="claude"
 const unauth=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','x-api-key':'invalid'},body:JSON.stringify({model:'ccdx/claude-compatible-123456',messages:[],max_tokens:4})});
 assert.equal(unauth.status,401);
 const unauthBody=await unauth.json();
 assert.equal(unauthBody.type,'error');assert.equal(unauthBody.error.type,'authentication_error');assert.equal(unauthBody.error.code,'ccdx_client_credential_required');
 const unauthIssue=handler.snapshot().http_errors.recent.at(-1);
 assert.equal(unauthIssue.application,'claude');assert.equal(unauthIssue.provider,undefined);

 // 2. Verified Claude App without x-ccdx-client fails pre-resolve on unselected alias -> survives header restore, keeps alias, no connections/unknown provider
 const unselected=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','x-api-key':key},body:JSON.stringify({model:'ccdx/claude-compatible-123456',messages:[{role:'user',content:'hello'}],max_tokens:4})});
 assert.equal(unselected.status,400);
 const unselectedBody=await unselected.json();
 assert.equal(unselectedBody.type,'error');assert.equal(unselectedBody.error.reason,'ccdx_model_not_selected');
 const unselectedIssue=handler.snapshot().http_errors.capability_recent.at(-1);
 assert.equal(unselectedIssue.application,'claude_app');assert.equal(unselectedIssue.verified_application,'claude_app');assert.equal(unselectedIssue.provider,undefined);
 const perf=runtime.snapshot().claude.requests.performance;
 const latestPerf=perf.recent_requests.at(-1);
 assert.equal(latestPerf.application,'claude_app');assert.equal(latestPerf.model,'ccdx/claude-compatible-123456');assert.equal(latestPerf.provider,undefined);
 assert.equal(perf.by_route.messages.by_provider.connections,undefined);assert.equal(perf.by_route.messages.by_provider.unknown,undefined);

 // 3. Disabled Claude App throws 503 before handler runs -> Anthropic 503 envelope + verified claude_app attribution
 await runtime.manageConnections({operation:'client',id:'claude_app',enabled:false,allowed:[sourceId]});
 const paused=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01','x-api-key':key},body:JSON.stringify({model:'allowed-model',messages:[],max_tokens:4})});
 assert.equal(paused.status,503);
 const pausedBody=await paused.json();
 assert.equal(pausedBody.type,'error');assert.equal(pausedBody.error.type,'overloaded_error');assert.equal(pausedBody.error.code,'ccdx_client_source_disabled');
 const pausedIssue=handler.snapshot().http_errors.capability_recent.at(-1);
 assert.equal(pausedIssue.application,'claude_app');assert.equal(pausedIssue.verified_application,'claude_app');assert.equal(pausedIssue.provider,undefined);
});
