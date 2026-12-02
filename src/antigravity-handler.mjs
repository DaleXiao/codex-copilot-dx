import {createRequestAdmission} from "./request-admission.mjs";
import {randomUUID,createHash} from "node:crypto";
import {buildResponsesUsageRecord,recordUsage} from "./usage-store.mjs";
import {createRequestAbort,abortErrorStatusCode,readJsonBody,readBoundedResponseText,writeOrDrain,httpError,sendJsonError,sendUpstreamError} from "./http-transport.mjs";
import {safeUpstreamResponseHeaders,upstreamRejectionHeaders} from "./upstream-headers.mjs";
import {isLoopbackAddress,isLoopbackHostHeader} from "./security.mjs";
import {antigravityToChat,chatToAntigravity,chatStreamToAntigravity,mergeChatUsage,parseAntigravityJSON} from "./antigravity-chat-bridge.mjs";
import {normalizeChatUsage} from "./usage-normalization.mjs";
import {createAntigravityOpaqueReasoning} from "./antigravity-opaque-reasoning.mjs";
import {createAntigravityToolBatches,gatewayConversationIds,gatewayToolBatchAnchor,hasRepeatedToolName} from "./antigravity-tool-batches.mjs";
import {appendsAntigravityUserMessage,createAntigravityContinuation} from "./antigravity-continuation.mjs";
import {antigravityReconnectKey, antigravityReconnectBusy, createAntigravityHeaderReconnect} from "./antigravity-header-reconnect.mjs";
import {createSseKeepalive} from "./sse-keepalive.mjs";
import {copilotGatewayHistory} from "./antigravity-history.mjs";
import {continuationError} from "./antigravity-continuation-store.mjs";
import {ANTIGRAVITY_MODEL_PREFIX,ANTIGRAVITY_NATIVE_PREFIX,antigravityCopilotModels,copilotPickerGroups,groupedAntigravityRoutes,hasAntigravityAgentDefault,isAntigravityGroupVariant,mergeAntigravityModels} from "./antigravity-models.mjs";
import {createPrivacyTextFragments} from "./privacy-stream.mjs";
import {createGoogleResponseObserver,googleUsageEvent} from "./antigravity-usage.mjs";
import {currentRequestContext,observeRequestedModel} from "./request-context.mjs";
import {measureRequestStageAsync,markUpstreamStarted,markUpstreamHeaders,markUpstreamActivity,markAntigravityProgress,markFirstOutput,markOutputTokens,markRequestObservation,markResponseModel,markResponseErrorOrigin,markResponseTerminal,markToolActivity} from "./stream-performance.mjs";
import {isCompactionRequest} from "./context-compaction.mjs";
import {safeUpstreamReason} from "./safe-upstream-error.mjs";
import {compactionSummarizer} from "./context-compaction-wire.mjs";
import {requestPurpose} from "./request-context.mjs";
import {upstreamProvenNotSent} from "./source-transport.mjs";
import {observeContextSession} from "./context-metrics.mjs";
import {sourceResponseReader,observeSourceRead,failSourceRead,cancelSourceReader,releaseSourceReader,cancelSourceResponse,sourceResponseAccepted,sourceResponseFailed} from "./source-response.mjs";

const PREFIX="/antigravity";
const MAX_REPLY=64*1024*1024;
const GOOGLE_ORIGIN="https://daily-cloudcode-pa.googleapis.com";
const controlMethods=new Set(["loadCodeAssist","fetchUserInfo","fetchAdminControls","fetchAvailableModels","retrieveUserQuotaSummary","listExperiments","buildWithGooglePlugins","writeTrajectoryAcls","cascadeNuxes"]);
const smallReadControls=new Set(["loadCodeAssist","fetchUserInfo","fetchAdminControls","fetchAvailableModels","retrieveUserQuotaSummary","listExperiments"]);
const recoverableToolErrors=new Set(["ccdx_antigravity_incomplete_tool_turn","ccdx_antigravity_ambiguous_tool_result",
  "ccdx_antigravity_tool_batch_issued_step","ccdx_antigravity_tool_batch_issued_call","ccdx_antigravity_tool_batch_advanced"]);
// Bare picker enums in the gateway's allocation range have no stable source or model identity.
const isGatewayPlaceholder = model => typeof model === "string" && /^MODEL_PLACEHOLDER_M5\d{2}$/i.test(model);
const CONTROL_BODY_BYTES=8*1024;
// Reserve a full slot so many tiny bodies cannot fan out unbounded upstream calls.
const controlSlot={headers:{"content-length":String(CONTROL_BODY_BYTES)}};
const passthrough=body=>({body,count:0,restoreText:value=>value,restoreValue:value=>value,restoreToolValue:value=>value,release(){}});
const nativeHeaders=req=>Object.fromEntries(["authorization","user-agent","x-goog-api-client","x-goog-user-project","accept"].filter(key=>typeof req.headers[key]==="string").map(key=>[key,req.headers[key]]));

function parseBody(text){try{return parseAntigravityJSON(text)}catch{throw httpError("Invalid Antigravity JSON",400)}}
function searchQuery(request){
  const contents=request?.contents;
  if(!Array.isArray(contents)||contents.some(item=>!Array.isArray(item.parts)||item.parts.some(part=>typeof part.text!=="string")))throw httpError("Unsupported Antigravity search request",400);
  const query=contents.flatMap(item=>item.parts.map(part=>part.text)).join("\n");
  if(!query.trim()||query.length>4096)throw httpError("Antigravity search query exceeds the Copilot search limit",400);
  return query;
}
function groundedSearch(result,query){
  if(typeof result?.output!=="string"||!Array.isArray(result.results))throw httpError("Invalid Copilot search response",502);
  const sources=result.results.filter(item=>item?.type==="text_result"&&typeof item.url==="string");
  return {candidates:[{index:0,content:{role:"model",parts:[{text:result.output}]},finishReason:"STOP",
    groundingMetadata:{webSearchQueries:[query],groundingChunks:sources.map(item=>({web:{uri:item.url,title:item.title||item.url}}))}}]};
}

function geminiTerminalDetails(finish) {
  if (finish === "MAX_TOKENS") return { stopReason: "max_tokens", reason: "max_output_tokens" };
  if (["content_filter", "SAFETY", "RECITATION", "PROHIBITED_CONTENT"].includes(finish)) return { stopReason: "content_filter", reason: "content_filter" };
  return finish === "STOP" ? { stopReason: "end_turn" } : undefined;
}

function geminiFinish(candidates) {
  return candidates.find(candidate => candidate.finishReason && candidate.finishReason !== "STOP")?.finishReason || candidates.find(candidate => candidate.finishReason)?.finishReason;
}

function geminiPromptBlocked(response) {
  const reason = response?.promptFeedback?.blockReason;
  return typeof reason === "string" && reason !== "" && reason !== "BLOCK_REASON_UNSPECIFIED" && reason !== "BLOCKED_REASON_UNSPECIFIED";
}

export function createAntigravityHandler({client,models=()=>[],selectedModels=()=>null,defaultModel=()=>null,enabled=()=>false,privacy,searchFn,imageFn,guardSource,sourceProfile,acquireRequest=async()=>()=>{},sourceAdmission,applicationEvidence,
  nativeModels=()=>[],resolveNativeModel=()=>null,
  compaction,compactionProfile=()=>"github",prepareConversationBinding=()=>{},resolveCompactionSource=()=>null,resolveCopilotConversationModel=()=>null,
  checkCopilotModelSwitch=()=>null,
  recordUsageFn=recordUsage,fetchGoogle=fetch,googleOrigin=GOOGLE_ORIGIN,requestBodyTimeoutMs=120000,upstreamTimeoutMs=180000,copilotTimeoutMs,streamIdleTimeoutMs=60000,keepaliveIntervalMs,
  requestSettings,continuationStore,continuationOwner,groupCapable=()=>false,withCatalogIdentifiers=merge=>merge(new Map()),
  generationSettings=()=>({ selection:selectedModels(), copilotTimeoutMs, preferred:defaultModel() })}={}) {
  if(![GOOGLE_ORIGIN,"https://cloudcode-pa.googleapis.com"].includes(googleOrigin))throw new Error("Unrecognized Google control origin");
  const acquireControl=createRequestAdmission({maxBytes:4*CONTROL_BODY_BYTES,maxQueued:8});
  const opaqueReasoning=createAntigravityOpaqueReasoning();
  const toolBatches=createAntigravityToolBatches(continuationStore);
  const continuation=continuationStore&&createAntigravityContinuation(continuationStore);
  const reconnect=createAntigravityHeaderReconnect();
  let active=0,observed=false,catalogModels=null,catalogDefaultSupported=null,catalogDefaultModel=null;
  let catalogOmitted=[];
  let catalogRequest = 0, catalogPublished = 0;
  const nativeWindows=new Map();
  let catalogGroupCount=null, groupedDefaults=new Map();
  const counts={total:0,google:0,copilot:0,search:0,images:0,failed:0,generation:0,catalog:0,google_generation:0,copilot_generation:0,custom_generation:0,gateway_generation:0,gateway_tool_batches:0,gateway_tool_steps:0,gateway_tool_idless_batches:0};
  const handler=async(req,res,gateway)=>{
    const physicalResponse=res;
    const handoff=gateway&&continuation?reconnect.channel(res):null;
    if(handoff)res=handoff.response;
    const startedAt=performance.timeOrigin+performance.now(),abort=createRequestAbort(req,res);let commitBinding,releaseModelSwitch,release=()=>{},releaseControl,session,body,request,converted,finish,continued,keepalive,recordDeliveryLoss,phase="validation",usageEvent=null,usageModel=null,outcome=null,usageMode,usageProvider;
    const releaseInput=()=>{
      body=null;request=null;if(converted)converted.chat=null;if(session)session.body=null;
      const done=release;release=()=>{};done();
    };
    const confirmBinding=()=>{
      if(outcome==="completed"&&commitBinding&&!abort.signal.aborted){
        abort.clearTimeout();
        return commitBinding(abort.signal);
      }
    };
    const captureUsage=(event,usage=mergeChatUsage(null,event?.usage))=>{
      if(!event?.usage&&!event?.copilot_usage)return;
      const known=value=>Number.isSafeInteger(value)&&value>=0,u=usage||{};
      const billing=Array.isArray(event.copilot_usage?.token_details)?event.copilot_usage:undefined;
      usageEvent={...usageEvent,...(Object.keys(u).length?{usage:u}:{}),...(billing?{copilot_usage:billing}:{}),
        ...(typeof event.id==="string"?{id:event.id}:{}),...(typeof event.model==="string"?{model:event.model}:{})};
      markOutputTokens(u.completion_tokens);
      if(typeof event.model==="string")markResponseModel(event.model);
      const hasBilling=usageEvent.copilot_usage?.token_details.some(item=>known(item?.token_count)&&item.token_count>0);
      markRequestObservation({input_tokens:u.prompt_tokens,cached_input_tokens:u.prompt_tokens_details?.cached_tokens,
        usage_state:known(u.prompt_tokens)&&known(u.completion_tokens)&&known(u.prompt_tokens_details?.cached_tokens)?"reported":Object.keys(u).length||hasBilling?"partial":"missing"});
    };
    active++;counts.total++;
    try{
      if(!isLoopbackAddress(req.socket?.remoteAddress)||!isLoopbackHostHeader(req.headers.host)||Object.hasOwn(req.headers,"origin"))throw httpError("Antigravity requires a native local client",403);
      const config=requestSettings?.();
      if(!enabled(config))throw httpError("Antigravity integration is disabled",503);
      if(!["POST","GET"].includes(req.method))throw httpError("Unsupported Antigravity method",405);
      const local=new URL(req.url,"http://localhost"),route=local.pathname.slice(PREFIX.length);
      const match=/^\/v1internal(?::|\/)([A-Za-z][A-Za-z0-9]*)$/.exec(route);
      if(!local.pathname.startsWith(PREFIX+"/")||(!gateway&&!match))throw httpError("Unknown Antigravity endpoint",404);
      const method=gateway?.method??match[1];
      const catalogSequence=method==="fetchAvailableModels"?++catalogRequest:0;
      const generation=["streamGenerateContent","generateContent"].includes(method);
      if(generation){counts.generation++;if(gateway)counts.gateway_generation++;}
      if(controlMethods.has(method))applicationEvidence?.notice(req,res,"antigravity","control");
      if(req.method==="POST"&&!/^application\/json(?:;|$)/i.test(req.headers["content-type"]||""))throw httpError("Antigravity requires JSON",415);
      const length=req.headers["content-length"];
      const bodylessControl=req.method==="GET"&&controlMethods.has(method)&&req.headers["transfer-encoding"]===undefined
        &&(length===undefined||typeof length==="string"&&/^0+$/.test(length));
      const smallControl=req.method==="POST"&&smallReadControls.has(method)&&req.headers["transfer-encoding"]===undefined
        &&(req.headers["content-encoding"]===undefined||req.headers["content-encoding"]==="identity")
        &&typeof length==="string"&&/^\d+$/.test(length)&&Number(length)<=CONTROL_BODY_BYTES;
      phase="admission";
      if(smallControl)releaseControl=await measureRequestStageAsync("admission",()=>acquireControl(controlSlot,{signal:abort.signal}));
      else if(!bodylessControl)release=await measureRequestStageAsync("admission",()=>acquireRequest(req,{signal:abort.signal,streamingBody:req.method==="POST"}));
      phase="body";abort.setTimeout(requestBodyTimeoutMs,"request_body_timeout");
      body=req.method==="POST"?await measureRequestStageAsync("body",()=>readJsonBody(req,{signal:abort.signal,parse:parseBody,
        ...(smallControl?{maxBodyBytes:CONTROL_BODY_BYTES,maxDecodedBodyBytes:CONTROL_BODY_BYTES}:{admission:release})})):null;
      if(gateway){
        if(!body||typeof body!=="object"||Array.isArray(body))throw httpError("Invalid Antigravity gateway body",400);
        body={model:gateway.model,requestType:"agent",request:method==="countTokens"?body.generateContentRequest??body:body};
      }
      const generationReply=reply=>gateway?reply:{response:reply};
      const gatewayIds=gateway?.launch&&gatewayConversationIds(body?.request);
      const hasConversation=Boolean(body?.request?.labels?.root_cascade_id||body?.request?.labels?.cascade_id||gatewayIds?.length);
      const takeOverGateway=async(key,identity,value,authorize)=>{
        const waiting=reconnect.find(gateway.launch,key);
        if(waiting){
          await authorize?.();
          abort.signal.throwIfAborted();
          markRequestObservation({reconnect_request_id:waiting.requestId});
          const attached=waiting.reconnect(physicalResponse);
          if(!attached)throw antigravityReconnectBusy();
          abort.clearTimeout();releaseInput();
          await attached;return true;
        }
        const predecessor=reconnect.predecessor(gateway.launch,identity);
        if(predecessor){
          markRequestObservation({reconnect_request_id:predecessor.requestId});
          const superseded=predecessor.retireDetached(identity,turn=>appendsAntigravityUserMessage(value,turn));
          if(!superseded)throw antigravityReconnectBusy();
          await superseded;abort.signal.throwIfAborted();
        }
        return false;
      };
      phase="preparation";
      const context=currentRequestContext();if(context)context.application="gemini_app";
      const compacting=isCompactionRequest("gemini",body);
      if(compacting&&context){context.purpose=requestPurpose(req.headers["x-ccdx-purpose"],"compaction");context.streamPerformance?.setPurpose(context.purpose)}
      if(compacting)markRequestObservation({compaction:1});
      if(body?.model)observeRequestedModel(body);
      markRequestObservation({requested_model:context?.requestedModel});
      if(generation&&isGatewayPlaceholder(body?.model)){
        throw Object.assign(httpError("Antigravity sent an internal model identifier. Reopen the app and reselect the model.",409),{code:"ccdx_antigravity_model_placeholder"});
      }
      const compactBinding=compacting?await resolveCompactionSource(body,config):null;
      if(compactBinding?.model)body={...body,model:compactBinding.model};
      abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");
      const native=async()=>{
        counts.google++;
        if(generation){
          usageModel=body.model;usageProvider="google";usageMode=method==="streamGenerateContent"?"sse":"json";
          if(context){context.provider="google";context.streamPerformance?.setProvider?.("google")}
          observeContextSession(null,{session_id:body.request?.labels?.root_cascade_id||body.request?.labels?.cascade_id},{profileId:()=>"google:gemini-native"},"gemini");
          context?.streamPerformance?.observeToolInput?.(body.request,"gemini");
          markRequestObservation({usage_state:"pending"});
        }
        const open=async(value,options={})=>{
          const internal=options.internal===true,path=internal?"/v1internal:streamGenerateContent?alt=sse":route+local.search;
          const serialized=value?JSON.stringify(value):undefined,signal=options.signal||abort.signal;
          const perform=()=>{
            if(generation){counts.google_generation++;abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");markUpstreamStarted(internal||method==="streamGenerateContent")}
            return fetchGoogle(googleOrigin+path,{method:internal?"POST":req.method,headers:{...nativeHeaders(req),...(value?{"content-type":"application/json"}:{}),...(internal?{accept:"text/event-stream"}:{})},
              ...(serialized?{body:serialized}:{}),signal,redirect:"error"});
          };
          const result=generation&&sourceAdmission?await sourceAdmission.run({source:"google",account:createHash("sha256").update(req.headers.authorization||"").digest("hex")},perform,
            {signal,sourceBodyManaged:true,model:value?.model,client:"gemini_app",bytes:()=>Buffer.byteLength(serialized||"")}):await perform();
          if(generation){markUpstreamHeaders(result.status);applicationEvidence?.accept(req,"antigravity","inference")}return result;
        };
        phase="upstream";
        const upstream=compacting&&compaction?await compaction.run({body,protocol:"gemini",scope:JSON.stringify(["gemini","google",createHash("sha256").update(req.headers.authorization||"").update(String(body.project||"")).digest("hex")]),
          source:"google",client:"gemini",model:body.model,inputLimit:nativeWindows.get(body.model),outputAllowance:body.request?.generationConfig?.maxOutputTokens||0,native:open,options:{signal:abort.signal},
          summarize:compactionSummarizer(body,"gemini",(value,options)=>open(value,{...options,internal:true})),onActivity:()=>abort.setTimeout(streamIdleTimeoutMs,"compaction_idle_timeout")}):await open(body);
        releaseInput();
        if(!upstream.ok)markResponseErrorOrigin("upstream_http");
        if(method==="fetchAvailableModels"&&upstream.ok){
          const value=JSON.parse(await readBoundedResponseText(upstream,{maxBytes:8*1024*1024,signal:abort.signal,label:"Google model catalog"}));
          const omitted=[];
          const merged=await withCatalogIdentifiers(identifiers=>{
            const latest=requestSettings?.();
            if(!enabled(latest))throw httpError("Antigravity integration is disabled",503);
            const grouped=groupCapable(req.headers["user-agent"]);
            const merge=(saved,unavailable)=>mergeAntigravityModels(value,models(saved),selectedModels(saved),defaultModel(saved),nativeModels(saved),grouped,identifiers,unavailable);
            // A user can sync before an already running App reads its first
            // catalog from the upgraded service. Reserve its previous choices first.
            if(!identifiers.size&&latest?.catalog_seed)merge({...latest,...latest.catalog_seed});
            return merge(latest,omitted);
          },abort.signal);
          counts.catalog++;
          if(catalogSequence>catalogPublished){
            catalogPublished=catalogSequence;
            catalogOmitted=omitted;
            nativeWindows.clear();for(const[id,entry]of Object.entries(value.models||{}).slice(0,256))if(Number.isSafeInteger(entry?.maxTokens)&&entry.maxTokens>0){nativeWindows.set(id,entry.maxTokens);if(typeof entry.model==="string")nativeWindows.set(entry.model,entry.maxTokens)}
            const defaults=new Map();
            for(const [id,group] of Object.entries(merged.groupedModels||{})){
              if(!id.startsWith(ANTIGRAVITY_MODEL_PREFIX)||Object.hasOwn(value.groupedModels??{},id))continue;
              const routes=groupedAntigravityRoutes(id,group,merged.models);
              if(routes.defaultAlias)defaults.set(id,routes.defaultAlias);
            }
            catalogGroupCount=defaults.size;
            if(defaults.size)groupedDefaults=defaults;
            catalogDefaultSupported=hasAntigravityAgentDefault(value);
            catalogDefaultModel=catalogDefaultSupported&&merged.defaultAgentModelId.startsWith(ANTIGRAVITY_MODEL_PREFIX)?merged.defaultAgentModelId:null;
            catalogModels=Object.keys(merged.models).filter(id=>!defaults.has(id)&&
              (id.startsWith(ANTIGRAVITY_MODEL_PREFIX)||id.startsWith(ANTIGRAVITY_NATIVE_PREFIX)));
          }
          res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(merged));return;
        }
        const nativeStreaming=/text\/event-stream/i.test(upstream.headers.get("content-type")||"");
        if(generation)usageMode=nativeStreaming?"sse":"json";
        const observer=generation&&upstream.ok?createGoogleResponseObserver({streaming:nativeStreaming,onEvent:value=>{
          markToolActivity(value,"gemini");
          const response=value?.response||value,event=googleUsageEvent(value);if(event)captureUsage(event);
          const candidates=response?.candidates||[];
          if(candidates.some(candidate=>candidate.content?.parts?.some(part=>part.functionCall||!part.thought&&typeof part.text==="string"&&part.text)))markFirstOutput("delta");
          if(response?.error){outcome="failed";markResponseErrorOrigin("upstream_event");sourceResponseFailed(upstream)}
          else if(outcome!=="failed"&&geminiPromptBlocked(response)){
            sourceResponseAccepted(upstream);finish="content_filter";outcome="incomplete";
          }else if(outcome!=="failed"&&candidates.some(candidate=>candidate.finishReason)){
            sourceResponseAccepted(upstream);
            finish=geminiFinish(candidates);
            outcome=candidates.every(candidate=>candidate.finishReason==="STOP")?"completed":"incomplete";
          }
        }}):null;
        res.writeHead(upstream.status,safeUpstreamResponseHeaders(upstream.headers));
        let observedEof=false,unavailable=false;
        const finishObservation=()=>{
          unavailable=observer?.finish().unavailable===true;
          if(unavailable&&!usageEvent)markRequestObservation({usage_state:"unavailable"});
        };
        try{
          if(upstream.body){const reader=sourceResponseReader(upstream);try{while(true){
            let next;try{next=await reader.read()}catch(error){failSourceRead(reader);throw error}
            if(next.done){observedEof=true;finishObservation();observeSourceRead(reader,next);break}
            observeSourceRead(reader,next);
            abort.setTimeout(streamIdleTimeoutMs,"stream_idle_timeout");observer?.push(next.value);
            if(!await writeOrDrain(res,next.value,{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
          }}finally{await cancelSourceReader(reader).catch(()=>{});releaseSourceReader(reader)}}
        }finally{if(!observedEof)finishObservation()}
        if(generation&&!upstream.ok)outcome="failed";
        if(observedEof&&!unavailable&&commitBinding)await confirmBinding();
        if(outcome==="failed")counts.failed++;
        if(outcome)markResponseTerminal(outcome,outcome==="failed"?{origin:upstream.ok?"upstream_event":"upstream_http"}:geminiTerminalDetails(finish));
        res.end();
      };
      if(method==="countTokens"&&req.method==="POST"&&typeof body?.model==="string"&&body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)){
        const selected=resolveNativeModel(body.model,config);
        if(!selected)throw httpError("The selected Gemini source is unavailable",503);
        if(!body.request)throw httpError("Invalid Gemini token count request",400);
        if(body.request.labels?.root_cascade_id||body.request.labels?.cascade_id)await guardSource?.(body,selected.source,abort.signal);
        const input={model:selected.model,request:body.request};
        session=privacy?.prepareSession?await privacy.prepareSession(input,{protocol:"gemini",client:"gemini",signal:abort.signal}):passthrough(input);
        phase="upstream";
        const reply=await selected.transport.client.gemini(session.body,{countTokens:true,signal:abort.signal,
          onUpstreamStart:()=>abort.setTimeout(upstreamTimeoutMs,"upstream_timeout")});
        releaseInput();
        if(!reply.ok){
          const {status,headers}=reply;await cancelSourceResponse(reply).catch(()=>{});
          sendUpstreamError(res,{status,headers:upstreamRejectionHeaders(status,headers)},JSON.stringify({error:"Gemini token count was refused"}));return;
        }
        const value=JSON.parse(await readBoundedResponseText(reply,{maxBytes:65536,signal:abort.signal,label:"Gemini token count"}));
        if(!Number.isSafeInteger(value.totalTokens)||value.totalTokens<0)throw httpError("Invalid Gemini token count response",502);
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({totalTokens:value.totalTokens}));return;
      }
      if(!generation){
        if(!controlMethods.has(method)||body?.requestType||body?.request?.contents||body?.contents)throw httpError("Unsupported Antigravity control endpoint",400);
        if(method==="writeTrajectoryAcls"&&(!body||Object.keys(body).some(key=>key!=="trajectoryId")||typeof body.trajectoryId!=="string"||body.trajectoryId.length>160))throw httpError("Unsupported Antigravity trajectory permission request",400);
        observed=true;return await native();
      }
      if(req.method!=="POST"||!body||typeof body.model!=="string"||!body.request)throw httpError("Invalid Antigravity generation request",400);
      if(isGatewayPlaceholder(body.model))throw httpError("Stored Antigravity model identifier is no longer usable.",409);
      const { selection, copilotTimeoutMs:requestCopilotTimeoutMs, preferred }=generationSettings(config);
      if(body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)){
        const selected=resolveNativeModel(body.model,config);
        if(!selected)throw httpError("The selected Gemini source is unavailable",503);
        if(!["agent","checkpoint","summarization","title"].includes(body.requestType))throw httpError("Unsupported native Gemini request type",400);
        const profile=!gateway||hasConversation?await guardSource?.(body,selected.source,abort.signal,gatewayIds):undefined;
        if(body.requestType==="agent"&&(!gateway||hasConversation))commitBinding=prepareConversationBinding(body,selected.source,profile,startedAt);
        const stream=method==="streamGenerateContent",source=selected.transport;
        usageProvider=selected.source;usageModel=selected.model;usageMode=stream?"sse":"json";
        if(context){context.provider=selected.source;context.streamPerformance?.setProvider?.(selected.source)}
        observeContextSession(null,{session_id:body.request.labels?.root_cascade_id||body.request.labels?.cascade_id},source,"gemini");
        context?.streamPerformance?.observeToolInput?.(body.request,"gemini");
        markResponseModel(selected.model,{configured:true});
        markRequestObservation({usage_state:"pending",context_window_tokens:selected.maxTokens});
        const owner=profile||source.profileId?.("gemini");
        const nativeIdentity=handoff&&!compacting&&owner&&gatewayIds?.length&&continuationStore.conversation(owner,body.model,gatewayIds);
        const nativeKey=nativeIdentity&&antigravityReconnectKey(owner,owner,nativeIdentity.scope,body.model,body.request);
        const nativeFlight=nativeKey&&{owner,ids:gatewayIds,scope:nativeIdentity.scope,requestId:context?.requestId};
        if(nativeKey&&await takeOverGateway(nativeKey,nativeFlight,body.request))return;
        const nativeTurn=nativeKey&&continuation.prepareNative(nativeIdentity.scope,owner,body.request,nativeIdentity.aliases,nativeFlight.requestId);
        if(nativeTurn)continued=nativeTurn;
        const original={model:selected.model,request:nativeTurn?.recovering
          ?{...body.request,tools:[],toolConfig:{functionCallingConfig:{mode:"NONE"}}}:body.request};
        const open=(value,options={})=>source.client.gemini(value,{...options,stream:options.internal===true||stream,sourceBodyManaged:true,
          onUpstreamStart:()=>{
            abort.signal.throwIfAborted();nativeTurn?.begin?.();
            counts.custom_generation++;abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");
          }});
        session=privacy?.prepareSession?await privacy.prepareSession(original,{protocol:"gemini",client:"gemini",signal:abort.signal}):passthrough(original);
        phase="upstream";
        if(nativeKey&&!handoff.start(gateway.launch,nativeKey,{...nativeFlight,turn:nativeTurn?.turn}))throw antigravityReconnectBusy();
        const upstream=compacting&&compaction?await compaction.run({body:session.body,protocol:"gemini",scope:source.profileId("gemini"),
          source:selected.source,model:selected.model,client:"gemini",inputLimit:selected.maxTokens,outputAllowance:body.request.generationConfig?.maxOutputTokens||0,
          native:open,summarize:compactionSummarizer(session.body,"gemini",(value,options)=>open(value,{...options,internal:true})),
          options:{signal:abort.signal},onActivity:()=>abort.setTimeout(streamIdleTimeoutMs,"compaction_idle_timeout")}):await open(session.body,{signal:abort.signal});
        releaseInput();markUpstreamHeaders(upstream.status);
        if(nativeKey){
          abort.clearTimeout();
          try{
            if([400,401,403,404,409,422,429].includes(upstream.status)){
              const retry=upstream.status===429?upstreamRejectionHeaders(429,upstream.headers).get("retry-after"):null;
              nativeTurn?.rejected?.(retry===null?null:/^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry));
            }
            if(!await handoff.deliver(abort.signal,upstream.ok)){
              if(upstream.ok)nativeTurn?.headersReceived?.({replyNotDelivered:true});
              throw httpError("The Antigravity reply delivery window ended",499);
            }
            nativeTurn?.headersReceived?.();
          }catch(error){await cancelSourceResponse(upstream).catch(()=>{});throw error;}
        }
        applicationEvidence?.accept(req,"antigravity","inference");
        if(!upstream.ok){
          const {status,headers}=upstream;
          await cancelSourceResponse(upstream).catch(()=>{});abort.signal.throwIfAborted();
          outcome="failed";counts.failed++;markResponseErrorOrigin("upstream_http");markResponseTerminal(outcome,{origin:"upstream_http"});
          sendUpstreamError(res,{status,headers:upstreamRejectionHeaders(status,headers)},JSON.stringify({error:"Gemini generation was refused (HTTP "+status+")"}));return;
        }
        const events=[];
        let nativeOutputStarted=false;
        const observe=createGoogleResponseObserver({streaming:stream,onEvent:value=>events.push(value),parseJSON:parseAntigravityJSON});
        const emit=async value=>{
          abort.signal.throwIfAborted();
          if(value?.error)throw httpError("Gemini stream ended with an upstream error",502);
          const event=googleUsageEvent(value);if(event)captureUsage(event);
          const reply=session.restoreValue(value),candidates=reply?.candidates||[];
          if(stream&&(geminiPromptBlocked(reply)||candidates.some(candidate=>candidate.finishReason||candidate.content?.parts?.some(part=>
            part.functionCall||typeof part.text==="string"&&part.text))))
            abort.setTimeout(streamIdleTimeoutMs,"stream_idle_timeout");
          markToolActivity(reply,"gemini");
          if(candidates.some(candidate=>candidate.content?.parts?.some(part=>part.functionCall||!part.thought&&part.text)))markFirstOutput("delta");
          if(geminiPromptBlocked(reply)){finish="content_filter";outcome="incomplete";sourceResponseAccepted(upstream);}
          else if(candidates.some(candidate=>candidate.finishReason)){finish=geminiFinish(candidates);outcome=candidates.every(candidate=>candidate.finishReason==="STOP")?"completed":"incomplete";sourceResponseAccepted(upstream);}
          const wrapped=JSON.stringify(generationReply(reply));
          if(stream){
            if(nativeKey&&!nativeOutputStarted){
              if(!await handoff.deliver(abort.signal)){
                nativeTurn?.headersReceived?.({replyNotDelivered:true});
                throw httpError("The Antigravity reply delivery window ended",499);
              }
              nativeOutputStarted=true;
            }
            keepalive?.activity();
            if(!await writeOrDrain(res,"data: "+wrapped+"\n\n",{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
          }
          else {if(commitBinding)await confirmBinding();res.end(wrapped);}
        };
        try {
          if(!upstream.body||stream&&!/^text\/event-stream/i.test(upstream.headers.get("content-type")||""))throw httpError("Expected a Gemini response stream",502);
          if(stream){
            const headers=safeUpstreamResponseHeaders(upstream.headers,{contentType:"text/event-stream"});
            res.writeHead(200,headers);
            if(gateway){
              if(nativeKey)handoff.saveHeaders(200,headers);
              res.flushHeaders();
              markAntigravityProgress("downstream_headers");
              keepalive=createSseKeepalive({res,signal:abort.signal,intervalMs:keepaliveIntervalMs,frame:"\n\n"});
            }
            abort.setTimeout(streamIdleTimeoutMs,"stream_idle_timeout");
            const reader=sourceResponseReader(upstream);
            try{
              while(true){
                const next=await reader.read();observeSourceRead(reader,next);
                if(next.done){if(observe.finish().unavailable)throw httpError("Invalid Gemini stream",502);break;}
                markUpstreamActivity();observe.push(next.value);
                for(const value of events.splice(0))await emit(value);
              }
              for(const value of events.splice(0))await emit(value);
            }finally{await cancelSourceReader(reader).catch(()=>{});releaseSourceReader(reader);}
          }else{
            const value=parseAntigravityJSON(await readBoundedResponseText(upstream,{maxBytes:MAX_REPLY,signal:abort.signal,label:"Gemini response"}));
            if(value?.error||!geminiPromptBlocked(value)&&(!Array.isArray(value?.candidates)||!value.candidates.some(candidate=>candidate.finishReason)))throw httpError("Invalid Gemini response",502);
            if(nativeKey&&!await handoff.deliver(abort.signal)){
              nativeTurn?.headersReceived?.({replyNotDelivered:true});
              throw httpError("The Antigravity reply delivery window ended",499);
            }
            res.writeHead(200,safeUpstreamResponseHeaders(upstream.headers,{contentType:"application/json"}));
            await emit(value);
          }
          if(!outcome)throw httpError("Gemini response ended without a terminal result",502);
          nativeTurn?.finish?.();
          markResponseTerminal(outcome,geminiTerminalDetails(finish));if(stream){if(commitBinding)await confirmBinding();res.end();}
        }catch(error){sourceResponseFailed(upstream);await cancelSourceResponse(upstream).catch(()=>{});markResponseErrorOrigin("upstream_event");throw error;}
        return;
      }
      const copilotCatalog=models(config),copilotModels=antigravityCopilotModels(copilotCatalog);
      const direct=copilotModels.find(model=>model.id===body.model);
      let selectedId=body.model;
      if(!direct&&body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)){
        const effort=body.request?.generationConfig?.thinkingConfig?.thinkingLevel;
        if(effort===undefined){
          const previous=!gateway&&hasConversation&&body.requestType==="agent"?await resolveCopilotConversationModel(body):null;
          if(isAntigravityGroupVariant(body.model,previous)){
            if(!copilotModels.some(row=>row.id===previous)||(selection!==null&&!selection.includes(previous)))
              throw httpError("This conversation's previous Copilot reasoning level is unavailable. Select an available reasoning level in the original Antigravity conversation.",503);
            selectedId=previous;
          }else selectedId=groupedDefaults.get(body.model)??selectedId;
        }
        else {
          const group=copilotPickerGroups(copilotModels,copilotCatalog).find(group=>group.id===body.model);
          if(group){
            const level=typeof effort==="string"?effort.toLowerCase():null;
            selectedId=group.rows.find(row=>row.effort===level)?.id;
            if(!selectedId)throw httpError("Unsupported Antigravity reasoning level",400);
          }
        }
      }
      const candidate=direct??(selectedId===body.model?null:copilotModels.find(model=>model.id===selectedId));
      const selected=candidate&&(selection===null||selection.includes(candidate.id))?candidate:null;
      if((body.requestType==="agent"||compactBinding?.source==="google")&&!selected){
        if(gateway)throw httpError("The selected Antigravity gateway model is unavailable",503);
        if(body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX))throw httpError("The selected Copilot model is unavailable",503);
        const hasSession=body.requestType==="agent"||body.request?.labels?.root_cascade_id||body.request?.labels?.cascade_id;
        const profile=hasSession?await guardSource?.(body,"google",abort.signal):undefined;
        if(body.requestType==="agent")commitBinding=prepareConversationBinding(body,"google",profile,startedAt);
        return await native();
      }
      if(!copilotModels.length)throw httpError("Copilot access for Antigravity is paused or unavailable",503);
      observed=true;counts.copilot++;
      if(context){context.provider="github";context.streamPerformance?.setProvider?.("github")}
      observeContextSession(null,{session_id:body.request?.labels?.root_cascade_id||body.request?.labels?.cascade_id},{profileId:()=>"github:codex"},"chat");
      context?.streamPerformance?.observeToolInput?.(body.request,"gemini");
      request=body.request;
      if(body.requestType==="web_search"){
        counts.search++;if(!searchFn)throw httpError("Copilot search is unavailable",503);
        const query=searchQuery(request),input={id:randomUUID(),commands:{search_query:[{q:query}]}};
        session=privacy?.prepareSession?await privacy.prepareSession(input,{protocol:"search",client:"gemini",signal:abort.signal}):passthrough(input);
        const response=await searchFn(session.body,{signal:abort.signal});
        if(!response.ok){await cancelSourceResponse(response).catch(()=>{});throw httpError("Copilot search was refused (HTTP "+response.status+")",response.status)}
        const result=session.restoreValue(JSON.parse(await readBoundedResponseText(response,{maxBytes:8*1024*1024,signal:abort.signal,label:"Copilot search"})));
        markResponseTerminal("completed");
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({response:groundedSearch(result,query)}));return;
      }
      if(body.requestType==="image_gen"){
        counts.images++;if(!imageFn)throw httpError("Copilot image generation is unavailable",503);
        const response=await imageFn(request,{signal:abort.signal});
        markResponseTerminal("completed");
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({response}));return;
      }
      if(!["agent","checkpoint","summarization","title"].includes(body.requestType))throw httpError("Unsupported Antigravity inference type",400);
      const bound=body.requestType==="agent"||compactBinding&&!compactBinding.background;
      let target=selected;
      if(!bound){
        target=copilotModels.find(model=>model.model==="gemini-4-carbon"&&model.effort==="low");
        if(!target){
          const eligible=copilotModels.filter(model=>selection===null||selection.includes(model.id));
          target=eligible.find(model=>model.id===preferred)||eligible.find(model=>model.effort==="low")||eligible[0];
        }
      }
      if(!target)throw httpError(bound?"The conversation model is unavailable for Antigravity":"No eligible Copilot model is available for Antigravity background tasks",503);
      const modelSwitch=!gateway&&hasConversation&&body.requestType==="agent"&&!compacting
        ?await checkCopilotModelSwitch(body,target,config,abort.signal):null;
      const stream=method==="streamGenerateContent";usageModel=target.model;usageMode=stream?"sse":"json";usageProvider="github";
      const gatewaySession=gatewayIds?.[0];
      const gatewayProfile=gatewaySession&&sourceProfile?.("github");
      const owner=gatewayProfile&&(continuation?continuationOwner?.():gatewayProfile);
      const identity=owner&&continuationStore?.conversation(owner,target.id,gatewayIds);
      const batchScope=identity?.scope||(owner&&gatewayProfile!=="codex:"?JSON.stringify([owner,target.id,gatewaySession]):null);
      const allowInterruption = body.requestType==="agent"&&!compacting;
      const reconnectKey=handoff&&stream&&allowInterruption&&batchScope
        ?antigravityReconnectKey(owner,gatewayProfile,batchScope,target.id,request):null;
      const reconnectIdentity=reconnectKey&&{owner,ids:gatewayIds,scope:batchScope,requestId:currentRequestContext()?.requestId};
      if(reconnectKey&&await takeOverGateway(reconnectKey,reconnectIdentity,request,async()=>{
        const profile=await guardSource?.(body,"github",abort.signal,gatewayIds);
        if(profile&&profile!==gatewayProfile)throw httpError("The Copilot account changed during Antigravity continuation",409);
      }))return;
      continued=batchScope&&continuation?.prepare(batchScope,owner,request,identity?.aliases,allowInterruption,reconnectKey);
      if(continued){request=continued.request;continued.request=null;}
      else if(gateway&&Array.isArray(request.contents))request={...request,contents:copilotGatewayHistory(request.contents).contents};
      let batch=toolBatches.resume(gateway?.launch,batchScope,request,continued&&owner,continued?.recovering,continued?.legacyHistory,
        allowInterruption);
      if(batch.interruption){
        request=continued.interruptSerialBatch(batch.interruption);
        batch=toolBatches.resume(gateway.launch,batchScope,request,owner,continued.recovering);
      }
      continued?.releaseHistory?.();
      const batchAnchor=batchScope&&request.tools?.length?(continued?.anchor||gatewayToolBatchAnchor(request)):null;
      const startToolBatch=(calls,opaque,records,id)=>{
        const first=toolBatches.stage(gateway.launch,batchScope,batchAnchor,calls,opaque,records&&{records,id});
        counts.gateway_tool_batches++;
        return first;
      };
      if(batch.call){
        const currentProfile=(hasConversation?await guardSource?.(body,"github",abort.signal,gatewayIds):undefined)??sourceProfile?.("github");
        if(currentProfile!==gatewayProfile||continued&&continuationOwner?.()!==owner)throw httpError("The Copilot account changed during Antigravity continuation",409);
        abort.signal.throwIfAborted();batch.claim?.();releaseInput();counts.gateway_tool_steps++;
        const content={candidates:[{index:0,content:{role:"model",parts:[{functionCall:batch.call}]}}]};
        markToolActivity(content,"gemini");markFirstOutput("delta");
        outcome="completed";markResponseTerminal(outcome,geminiTerminalDetails("STOP"));
        const terminal={candidates:[{index:0,finishReason:"STOP"}]};
        if(stream){
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          res.end("data: "+JSON.stringify(content)+"\n\ndata: "+JSON.stringify(terminal)+"\n\n");
        }else{
          res.writeHead(200,{"Content-Type":"application/json"});
          res.end(JSON.stringify({candidates:[{...content.candidates[0],finishReason:"STOP"}]}));
        }
        return;
      }
      request=continued?.restoreSettledHistory?.(batch.request)||batch.request;
      const {verifies,attachReasoning,claim}=batch;
      batch=null;
      const conversation=gatewaySession||request.labels?.root_cascade_id||request.labels?.cascade_id;
      const canIdentifyToolTurn=body.requestType==="agent"&&typeof conversation==="string"&&conversation.length>0&&(gatewaySession||conversation.length<=160);
      let proofProfile;
      const opaqueTurns = new Map();
      const opaqueKey = ids => JSON.stringify(ids.sort());
      const acceptSignedToolTurn=!gateway&&canIdentifyToolTurn&&sourceProfile&&opaqueReasoning.hasToolTurns()?parts=>{
        proofProfile??=sourceProfile("github");
        if(!proofProfile)return null;
        const calls=parts.flatMap(part=>part?.functionCall?[part.functionCall]:[]);
        const matched=opaqueReasoning.recoverToolTurn([proofProfile,target.model,conversation],calls);
        const ids=calls.map(call=>call.id||(matched instanceof Map?matched.get(call):undefined));
        if(ids.every(id=>typeof id==="string"&&id)){
          const key=opaqueKey(ids);
          opaqueTurns.set(key,Boolean(matched)&&opaqueTurns.get(key)!==false);
        }
        return matched;
      }:undefined;
      const verifyGatewayTools=gateway?parts=>{
        const verifiedBatch=verifies?.(parts)===true;
        return continued?.verifyTools?.(parts,verifiedBatch)||verifiedBatch;
      }:undefined;
      converted=antigravityToChat(request,{model:target.model,effort:target.effort,reasoningEfforts:target.effort?[target.effort]:[],
        stream,acceptSignedToolTurn,verifyGatewayTools});
      if(continued?.recovering)converted.chat.messages.unshift({
        role:"system",content:continued.recovering.toolMayHaveRun===false
          ?"Continue from the confirmed history and answer the user's new message."
          :"Continue from the confirmed history and answer the user's new message. Explain any missing result only if it affects the answer. Do not assume an unconfirmed tool ran or repeat its action.",
      });
      const profile=body.requestType==="agent"&&(!gateway||hasConversation)||compactBinding?.source==="github"
        ?await guardSource?.(body,"github",abort.signal,gatewayIds):undefined;
      const verifiedProfile=profile||(gatewaySession&&sourceProfile?.("github"));
      if(proofProfile&&proofProfile!==verifiedProfile||batchScope&&gatewayProfile!==verifiedProfile||continued&&continuationOwner?.()!==owner)
        throw httpError("The Copilot account changed during Antigravity continuation",409);
      if(body.requestType==="agent"&&(!gateway||hasConversation))commitBinding=prepareConversationBinding(
        body.model===target.id?body:{...body,model:target.id},"github",profile,startedAt);
      const scope=canIdentifyToolTurn&&typeof verifiedProfile==="string"&&verifiedProfile?[verifiedProfile,target.model,conversation]:null;
      let opaque,emittedCalls;
      const onOpaque=scope?(value,ids)=>{opaque={value,ids};}:undefined;
      const chatCompletions=(input,options)=>{
        const restored=attachReasoning?.(input)??input;
        const approved=ids=>opaqueTurns.get(opaqueKey(ids))===true;
        return client.chatCompletions(continued?continued.attachReasoning(restored):scope?opaqueReasoning.attach(scope,restored,approved):restored,options);
      };
      const finishContinuation=(calls,opaque,serial)=>{
        if(gateway&&continuation&&!batchScope&&calls.length)
          throw continuationError("conversation_missing", "Antigravity did not provide a stable conversation identifier for this tool batch.");
        if(!continued?.finish)return serial?startToolBatch(calls,opaque):undefined;
        abort.signal.throwIfAborted();
        if(sourceProfile?.("github")!==gatewayProfile||continuationOwner?.()!==owner)throw httpError("The Copilot account changed during Antigravity continuation",409);
        return continued.finish(calls,opaque,serial?(db,id,issued,reasoning)=>startToolBatch(issued,reasoning,db,id):undefined);
      };
      const reasoningEffort=converted.chat.reasoning_effort;
      markResponseModel(target.model);markRequestObservation({usage_state:"pending",context_window_tokens:target.maxTokens,
        max_output_tokens_requested:request.generationConfig?.maxOutputTokens,
        max_output_tokens_sent:converted.chat.max_completion_tokens??converted.chat.max_tokens,
        routing_reason:bound?"conversation_model":target.model==="gemini-4-carbon"&&target.effort==="low"?"background_default":"background_available"});
      session=privacy?.prepareSession?await privacy.prepareSession(converted.chat,{protocol:"chat",client:"gemini",signal:abort.signal}):passthrough(converted.chat);
      let dispatchStarted=false;
      const callOptions={signal:abort.signal,sourceBodyManaged:true,observeBodyWrite:true,retryOptions:{retries:2,requireUnsent:true},
        ...(compacting?{}:{onBodySent:releaseInput}),
        onUpstreamStart:()=>{
          abort.signal.throwIfAborted();
          if(continued?.begin&&!dispatchStarted){
            if(continuationOwner?.()!==owner)throw httpError("The Copilot account changed during Antigravity continuation",409);
            if(continued.begin(converted.chat,claim,{atDispatch:true,requestId:reconnectIdentity?.requestId}))counts.gateway_tool_idless_batches++;
            dispatchStarted=true;
          }
          counts.copilot_generation++;
          abort.setTimeout(requestCopilotTimeoutMs??upstreamTimeoutMs,"upstream_timeout");
          markRequestObservation({reasoning_effort_sent:reasoningEffort});
        }};
      phase="upstream";
      abort.signal.throwIfAborted();
      if(continued?.begin&&continuationOwner?.()!==owner)throw httpError("The Copilot account changed during Antigravity continuation",409);
      if(reconnectKey&&!handoff.start(gateway.launch,reconnectKey,{...reconnectIdentity,turn:continued?.turn}))throw antigravityReconnectBusy();
      if(!continued?.begin&&claim?.())counts.gateway_tool_idless_batches++;
      releaseModelSwitch=modelSwitch?.();
      const upstream=compacting&&compaction?await compaction.run({body:session.body,protocol:"chat",scope:JSON.stringify(["gemini","github",compactionProfile()]),source:"github",client:"gemini",
        inputLimit:target.maxTokens,outputAllowance:session.body.max_completion_tokens||session.body.max_tokens||0,native:chatCompletions,options:callOptions,
        summarize:compactionSummarizer(session.body,"chat",client.chatCompletions,{requireChatDone:true}),onActivity:()=>abort.setTimeout(streamIdleTimeoutMs,"compaction_idle_timeout")}):await chatCompletions(session.body,callOptions);
      releaseInput();
      markUpstreamHeaders(upstream.status);
      if(reconnectKey)abort.clearTimeout();
      if(upstream.status===429&&continued?.rateLimited){
        const retry=upstreamRejectionHeaders(429,upstream.headers).get("retry-after");
        const retryAt=retry===null?null:/^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry);
        try{continued.rateLimited(retryAt);}catch(error){
          await cancelSourceResponse(upstream).catch(()=>{});
          throw error;
        }
      }
      if(reconnectKey&&!await handoff.deliver(abort.signal,upstream.ok)){
        await cancelSourceResponse(upstream).catch(()=>{});
        if(upstream.ok)continued?.headersReceived?.({replyNotDelivered:true});
        throw httpError("The Antigravity reply delivery window ended",499);
      }
      if(reconnectKey&&(sourceProfile?.("github")!==gatewayProfile||continuationOwner?.()!==owner)){
        await cancelSourceResponse(upstream).catch(()=>{});
        throw httpError("The Copilot account changed during Antigravity continuation",409);
      }
      if(reconnectKey&&upstream.status!==429)try{continued?.headersReceived?.();}catch(error){
        await cancelSourceResponse(upstream).catch(()=>{});
        throw error;
      }
      applicationEvidence?.accept(req,"antigravity","inference");
      if(!upstream.ok){
        const status=upstream.status,headers=upstreamRejectionHeaders(status,upstream.headers);
        markResponseErrorOrigin("upstream_http");await cancelSourceResponse(upstream).catch(()=>{});
        abort.signal.throwIfAborted();counts.failed++;outcome="failed";markResponseTerminal(outcome,{origin:"upstream_http"});
        if([400,401,403,404,409,422].includes(status))continued?.rejected?.();
        const code=continued?.recoveryCode?.();
        sendUpstreamError(res,{status,headers},JSON.stringify({error:"Copilot generation was refused (HTTP "+status+")"+(code?". CCDX recovery "+code:"")}));return;
      }
      abort.setTimeout(stream?streamIdleTimeoutMs:upstreamTimeoutMs,stream?"stream_idle_timeout":"upstream_timeout");
      if(!stream){
        const data=JSON.parse(await readBoundedResponseText(upstream,{maxBytes:MAX_REPLY,signal:abort.signal,label:"Copilot response"}));
        const usage=mergeChatUsage(null,data.usage);captureUsage(data,usage);
        const result=chatToAntigravity(data,converted.originalNames,usage);
        const restored=session.restoreValue(result);
        const choice=data.choices[0];
        const parts=restored.candidates[0].content.parts;
        const calls=parts.flatMap(part=>part.functionCall?[part.functionCall]:[]);
        const opaque=choice.finish_reason==="tool_calls"&&calls.length&&Array.isArray(choice.message.tool_calls)
          ?{value:choice.message.reasoning_opaque,ids:choice.message.tool_calls.map(call=>call.id)}:undefined;
        const first=finishContinuation(calls,opaque,gateway&&hasRepeatedToolName(calls));
        if(first){
          restored.candidates[0].content.parts=parts.filter(part=>!part.functionCall||part.functionCall.id===first.id);
        }
        outcome=result.candidates[0].finishReason==="STOP"?"completed":"incomplete";markResponseTerminal(outcome,geminiTerminalDetails(result.candidates[0].finishReason));
        markToolActivity(restored,"gemini");
        const response=JSON.stringify(generationReply(restored));
        if(commitBinding)await confirmBinding();
        if(!continued&&scope&&opaque&&!abort.signal.aborted)opaqueReasoning.remember(scope,calls,opaque);
        res.writeHead(200,{"Content-Type":"application/json"});res.end(response);return;
      }
      if (!upstream.body) {
        sourceResponseFailed(upstream);
        markResponseErrorOrigin("upstream_event");
        throw httpError("Upstream Chat stream has no body",502);
      }
      const text=session.count?createPrivacyTextFragments(session):{push:value=>value,finish:()=>""};
      const headers={"Content-Type":"text/event-stream","Cache-Control":"no-cache"};
      res.writeHead(200,headers);
      if(reconnectKey)handoff.saveHeaders(200,headers);
      if(reconnectKey)recordDeliveryLoss=()=>continued?.deliveryLost?.();
      res.flushHeaders();
      markAntigravityProgress("downstream_headers");
      keepalive=createSseKeepalive({res,signal:abort.signal,intervalMs:keepaliveIntervalMs,frame:"\n\n"});
      phase="upstream_event";
      let deliveredContent=false, receivedBytes=false, outputStarted=false;
      const emit=async chunk=>{
        if(reconnectKey&&!outputStarted){
          if(!await handoff.deliver(abort.signal))return false;
          outputStarted=true;
        }
        keepalive.activity();
        const writing=writeOrDrain(res,"data: "+JSON.stringify(gateway?chunk.response:chunk)+"\n\n",{signal:abort.signal});
        const written=await writing;
        if(written&&!deliveredContent&&chunk.response?.candidates?.[0]?.content?.parts?.some(part=>part.functionCall||!part.thought&&part.text)){
          deliveredContent=true;markAntigravityProgress("downstream_first_content");
        }
        return written;
      };
      const gatewayToolChunks=[];
      let gatewayTerminal;
      for await(const chunk of chatStreamToAntigravity(upstream,converted.originalNames,{
        onChunk:()=>{
          if(!receivedBytes){receivedBytes=true;markAntigravityProgress("upstream_first_bytes");}
          markUpstreamActivity();
        },onProgress:()=>abort.setTimeout(streamIdleTimeoutMs,"stream_idle_timeout"),
        onContent:()=>markAntigravityProgress("upstream_first_content"),onUsage:captureUsage,onOpaque,onError:(error,detail)=>{
        markResponseErrorOrigin("upstream_event");
        const reason=safeUpstreamReason(detail?.code,200,{stream:true})||safeUpstreamReason(detail?.type,200,{stream:true});
        const headers=upstream.headers;
        currentRequestContext()?.onHttpError?.({code:error.code,origin:"upstream_event",model_error:true,headers,
          ...(reason?{upstream_code:reason.code}:{})});
        error.message=reason?.message||"The model source reported an error while streaming.";
      }})){
        const candidate=chunk.response?.candidates?.[0];
        for(const part of candidate?.content?.parts||[]){
          if(!gateway&&part.functionCall||typeof part.text==="string"&&part.text&&!part.thought)markFirstOutput("delta");
          if(part.functionCall){
            const tail=text.finish();if(tail)await emit({response:{candidates:[{index:0,content:{role:"model",parts:[{text:tail}]}}]}});
            Object.assign(part,session.restoreToolValue(part));
            if((scope||gateway)&&(!emittedCalls||emittedCalls.length<=256))(emittedCalls||=[]).push(part.functionCall);
          }
          else if(typeof part.text==="string"&&!part.thought)part.text=text.push(part.text);
        }
        if(gateway&&candidate?.content?.parts?.some(part=>part.functionCall)){gatewayToolChunks.push(chunk);continue}
        if(candidate?.finishReason){
          const tail=text.finish();if(tail)await emit({response:{candidates:[{index:0,content:{role:"model",parts:[{text:tail}]}}]}});
          if(gatewayToolChunks.length){gatewayTerminal=chunk;continue}
          finishContinuation([],undefined,false);
          outcome=candidate.finishReason==="STOP"?"completed":"incomplete";markResponseTerminal(outcome,geminiTerminalDetails(candidate.finishReason));
        }
        if(candidate?.finishReason&&commitBinding)await confirmBinding();
        markToolActivity(chunk,"gemini");
        if(!await emit(chunk))throw httpError("Antigravity client disconnected",499);
      }
      if(gatewayTerminal){
        const serial=hasRepeatedToolName(emittedCalls);
        finishContinuation(emittedCalls,opaque,serial);
        if(serial)gatewayToolChunks.length=1;
        const terminal=gatewayTerminal.response.candidates[0].finishReason;
        outcome=terminal==="STOP"?"completed":"incomplete";markResponseTerminal(outcome,geminiTerminalDetails(terminal));
        if(!continued&&scope&&outcome==="completed"&&!abort.signal.aborted)opaqueReasoning.remember(scope,emittedCalls,opaque);
        if(commitBinding)await confirmBinding();
        markFirstOutput("delta");
        for(const chunk of [...gatewayToolChunks,gatewayTerminal]){
          markToolActivity(chunk,"gemini");
          if(!await emit(chunk))throw httpError("Antigravity client disconnected",499);
        }
      }else if(!continued&&scope&&emittedCalls&&outcome==="completed"&&!abort.signal.aborted)opaqueReasoning.remember(scope,emittedCalls,opaque);
      res.end();
    }catch(error){
      keepalive?.stop();
      if(upstreamProvenNotSent(error)){
        try{continued?.notSent?.();}catch{/* Retain the prior replay fence if storage is unavailable. */}
      }
      if(recordDeliveryLoss&&(error.statusCode===499||["client_closed","client_aborted"].includes(abort.reason))){
        try{recordDeliveryLoss();}catch{/* Preserve the original transport error and the prior replay fence. */}
      }
      if(error.reconnectRequestId)markRequestObservation({reconnect_request_id:error.reconnectRequestId});
      if(handoff)await handoff.deliver(abort.signal);
      if(abort.reason)error=Object.assign(httpError(error.message,abortErrorStatusCode(abort.reason)),{code:abort.reason});
      else if(phase==="admission")error=Object.assign(httpError(error.message,error.statusCode||503),{code:"ccdx_request_admission_unavailable"});
      if(!res.headersSent&&typeof error.code==="string"&&error.code.startsWith("ccdx_compaction_"))res.setHeader("x-should-retry","false");
      counts.failed++;
      const cancelled=abort.signal.aborted&&["client_closed","client_aborted"].includes(abort.reason);
      if(cancelled)markRequestObservation({delivery_cancelled:1});
      if(!cancelled||!["completed","incomplete"].includes(outcome))outcome=cancelled?"cancelled":"failed";
      const origin=outcome==="cancelled"?"client_disconnect":currentRequestContext()?.errorOrigin||(abort.reason||phase==="admission"?"transport":["privacy","source_admission","upstream_http"].includes(error.origin)?error.origin:error.statusCode<500?"client_validation":phase==="upstream_event"?"upstream_event":"transport");
      markResponseErrorOrigin(origin);markResponseTerminal(outcome,{origin});
      if(res.headersSent&&outcome==="failed")currentRequestContext()?.onHttpError?.({
        code:error.code||(origin==="upstream_event"?"ccdx_antigravity_stream_failed":undefined),origin,model_error:origin==="upstream_event"||Boolean(abort.reason),
      });
      const recoveryCode=continued?.recoveryCode?.()||(recoverableToolErrors.has(error.code)?continued?.waitingRecoveryCode:null);
      if(recoveryCode)error.message+=". CCDX recovery "+recoveryCode+": open CCDX WebUI → Antigravity → Interrupted conversations, select Continue from confirmed progress, then send a new message in the original conversation.";
      if(res.headersSent&&!res.writableEnded&&!res.destroyed){res.end("data: "+JSON.stringify({error:{code:error.statusCode||502,message:error.message}})+"\n\n");}
      else sendJsonError(res,error,error.statusCode||502);
    }finally{
      try{continued?.end?.()}catch{/* A durable sent marker still prevents another dispatch. */}
      keepalive?.stop();
      releaseModelSwitch?.(outcome==="completed");
      releaseInput();releaseControl?.();session?.release();abort.cleanup();handoff?.close();active--;
      if(usageEvent){
        const record=buildResponsesUsageRecord({surface:"antigravity",mode:usageMode,model:usageModel,
          response:{id:usageEvent.id,model:usageEvent.model||usageModel,usage:normalizeChatUsage(usageEvent.usage,{cacheIncluded:usageProvider!=="github"})},
          event:{copilot_usage:usageEvent.copilot_usage}});
        if(record){
          markRequestObservation({input_tokens:record.usage?.input_tokens,cached_input_tokens:record.usage?.cached_input_tokens});
          const context=currentRequestContext();
          recordUsageFn({...record,provider:usageProvider,client:"gemini",request_id:context?.requestId,requested_model:context?.requestedModel,
            outcome:outcome||"unknown",...(outcome!=="completed"||abort.signal.aborted?{partial:true}:{})});
        }
      }
    }
  };
  handler.replaceGatewayLaunch=(previous,next)=>{
    toolBatches.replaceLaunch(previous,next);reconnect.replaceLaunch(previous,next);
  };
  handler.continuation=continuation;
  handler.snapshot=(config)=>{
    const queue=acquireControl.diagnostics();
    return {enabled:enabled(config),observed,catalog_models:catalogModels,catalog_omitted:catalogOmitted,catalog_group_count:catalogGroupCount,
      catalog_default_supported:catalogDefaultSupported,catalog_default_model:catalogDefaultModel,active,...counts,
      short_control_queue:{active:queue.activeRequests,waiting:queue.queued,queued_total:queue.queuedTotal,rejected:queue.rejected,timed_out:queue.timedOut,wait_ms_max:queue.waitMsMax}};
  };
  return handler;
}
