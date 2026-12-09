import {createRequestAdmission} from "./request-admission.mjs";
import {randomUUID,createHash} from "node:crypto";
import {buildResponsesUsageRecord,recordUsage} from "./usage-store.mjs";
import {createRequestAbort,abortErrorStatusCode,readJsonBody,readBoundedResponseText,writeOrDrain,httpError,sendJsonError,sendUpstreamError} from "./http-transport.mjs";
import {safeUpstreamResponseHeaders,upstreamRejectionHeaders} from "./upstream-headers.mjs";
import {isLoopbackAddress,isLoopbackHostHeader} from "./security.mjs";
import {antigravityChatRequest,chatCheckpoint,chatCheckpointPattern,nativeChatReply,retainAntigravityChatMessages} from "./antigravity-chat-request.mjs";
import {antigravityProtocolNumber,antigravityToChat,chatToAntigravity,chatStreamToAntigravity,gemini4SmallOutputEffort,mergeChatUsage,parseAntigravityJSON,validateAntigravityChatHistory} from "./antigravity-chat-bridge.mjs";
import {normalizeCarbonToolSchemas} from "./carbon-tool-schema.mjs";
import {normalizeChatUsage} from "./usage-normalization.mjs";
import {createAntigravityOpaqueReasoning} from "./antigravity-opaque-reasoning.mjs";
import {antigravityCascadeId,createAntigravityToolBatches,gatewayConversationIds,gatewayToolBatchAnchor,hasRepeatedToolName} from "./antigravity-tool-batches.mjs";
import {appendsAntigravityUserMessage,createAntigravityContinuation,isAntigravitySourceRejection,prepareAntigravityCopilotHistory} from "./antigravity-continuation.mjs";
import {antigravityReconnectKey, antigravityReconnectBusy, createAntigravityHeaderReconnect} from "./antigravity-header-reconnect.mjs";
import {createSseKeepalive} from "./sse-keepalive.mjs";
import {copilotGatewayHistory} from "./antigravity-history.mjs";
import {continuationError} from "./antigravity-continuation-store.mjs";
import {ANTIGRAVITY_MODEL_PREFIX,ANTIGRAVITY_NATIVE_PREFIX,antigravityCopilotModels,copilotPickerGroups,groupedAntigravityRoutes,hasAntigravityAgentDefault,isAntigravityGroupVariant,mergeAntigravityModels} from "./antigravity-models.mjs";
import {RUNTIME_DEFAULTS} from "./runtime-config.mjs";
import {createPrivacyTextFragments} from "./privacy-stream.mjs";
import {createGoogleResponseObserver,googleUsageEvent} from "./antigravity-usage.mjs";
import {currentRequestContext,observeRequestedModel} from "./request-context.mjs";
import {measureRequestStageAsync,markUpstreamStarted,markUpstreamHeaders,markUpstreamActivity,markAntigravityProgress,markFirstOutput,markOutputTokens,markRequestObservation,markRequestPhase,markResponseModel,markResponseErrorOrigin,markResponseTerminal,markToolActivity} from "./stream-performance.mjs";
import {isCompactionRequest} from "./context-compaction.mjs";
import {safeUpstreamReason} from "./safe-upstream-error.mjs";
import {compactionSummarizer} from "./context-compaction-wire.mjs";
import {requestPurpose} from "./request-context.mjs";
import {upstreamProvenNotSent} from "./source-transport.mjs";
import {observeContextSession} from "./context-metrics.mjs";
import {sourceResponseReader,observeSourceRead,failSourceRead,cancelSourceReader,releaseSourceReader,cancelSourceResponse,sourceResponseAccepted,sourceResponseFailed} from "./source-response.mjs";

const PREFIX="/antigravity";
const MAX_REPLY=64*1024*1024;
const NATIVE_USAGE_TRAILER_MS=250;
const NEON_TOOL_STREAM_IDLE_MS=300_000;
const GOOGLE_ORIGIN="https://daily-cloudcode-pa.googleapis.com";
const COPILOT_CONTINUATION_CHANNEL="github-copilot";
const controlMethods=new Set(["loadCodeAssist","fetchUserInfo","fetchAdminControls","fetchAvailableModels","retrieveUserQuotaSummary","listExperiments","buildWithGooglePlugins","writeTrajectoryAcls","cascadeNuxes"]);
const smallReadControls=new Set(["loadCodeAssist","fetchUserInfo","fetchAdminControls","fetchAvailableModels","retrieveUserQuotaSummary","listExperiments"]);
const recoverableToolErrors=new Set(["ccdx_antigravity_incomplete_tool_turn","ccdx_antigravity_ambiguous_tool_result",
  "ccdx_antigravity_tool_batch_issued_step","ccdx_antigravity_tool_batch_issued_call","ccdx_antigravity_tool_batch_advanced"]);
const terminalContinuationErrors=new Set(["header_timeout","reply_not_delivered","already_sent","previous_generation_failed","history_unverified","legacy_recovery_pending"]
  .map(reason=>"ccdx_antigravity_continuation_"+reason));
// Bare picker enums in the gateway's allocation range have no stable source or model identity.
const isGatewayPlaceholder = model => typeof model === "string" && /^MODEL_PLACEHOLDER_M5\d{2}$/i.test(model);
const CONTROL_BODY_BYTES=8*1024;
// Reserve a full slot so many tiny bodies cannot fan out unbounded upstream calls.
const controlSlot={headers:{"content-length":String(CONTROL_BODY_BYTES)}};
const passthrough=body=>({body,count:0,restoreText:value=>value,restoreValue:value=>value,restoreToolValue:value=>value,release(){}});
const nativeHeaders=req=>Object.fromEntries(["authorization","user-agent","x-goog-api-client","x-goog-user-project","accept"].filter(key=>typeof req.headers[key]==="string").map(key=>[key,req.headers[key]]));

function parseBody(text){try{return parseAntigravityJSON(text)}catch{throw httpError("Invalid Antigravity JSON",400)}}
export function restoreChatGatewayFrame(frame,{text,refusal,reasoningFragments,reasoningRestorer,session}){
  if(!Array.isArray(frame?.choices))return {...frame};
  const choices=frame.choices.map(choice=>{
    if(!choice?.delta)return choice;
    const delta={...choice.delta};
    delete delta.reasoning_opaque;
    delete delta.tool_calls;
    if(typeof delta.content==="string")delta.content=text.push(delta.content);
    else if(Array.isArray(delta.content)&&session.count){
      delta.content=delta.content.map(part=>part&&typeof part==="object"&&part.type==="text"&&typeof part.text==="string"
        ?{...part,text:text.push(part.text)}:session.restoreValue(part));
    }
    if(refusal&&typeof delta.refusal==="string")delta.refusal=refusal.push(delta.refusal);
    if(reasoningFragments)for(const field of ["reasoning_content","reasoning_text","reasoning"]){
      if(typeof delta[field]==="string")delta[field]=reasoningRestorer(field).push(delta[field]);
    }
    return {...choice,...(choice.finish_reason?{finish_reason:null}:{}),delta};
  });
  return {...frame,choices};
}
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

function geminiTerminalDetails(finish, { hasToolCalls = false, origin } = {}) {
  const base = origin ? { origin } : {};
  if (finish === "MAX_TOKENS") return { ...base, stopReason: "max_tokens", reason: "max_output_tokens" };
  if (["content_filter", "SAFETY", "RECITATION", "PROHIBITED_CONTENT"].includes(finish)) return { ...base, stopReason: "content_filter", reason: "content_filter" };
  if (finish === "STOP") return { ...base, stopReason: hasToolCalls ? "tool_use" : "end_turn" };
  return origin ? base : undefined;
}

function geminiFinish(candidates) {
  return candidates.find(candidate => candidate.finishReason && candidate.finishReason !== "STOP")?.finishReason || candidates.find(candidate => candidate.finishReason)?.finishReason;
}

function geminiPromptBlocked(response) {
  const reason = response?.promptFeedback?.blockReason;
  return typeof reason === "string" && reason !== "" && reason !== "BLOCK_REASON_UNSPECIFIED" && reason !== "BLOCKED_REASON_UNSPECIFIED";
}

const emptyNativeReply=()=>Object.assign(httpError("Gemini ended without a reply or tool call",502),{code:"ccdx_gemini_no_visible_output"});

function visibleGeminiPart(part) {
  return part?.functionCall?.name || part && !part.thought && (typeof part.text === "string" && part.text
    || (part.inlineData ?? part.inline_data)?.data || (part.fileData ?? part.file_data)?.fileUri
    || part.executableCode?.code || part.codeExecutionResult?.output);
}

function carriesGeminiState(candidate) {
  return candidate?.finishReason || candidate?.content?.parts?.some(part=>part&&
    (part.text||Object.keys(part).some(key=>key!=="text"&&key!=="thought")));
}

async function writeInformationalFrame(handoff, wire, keepalive, signal) {
  // Use the physical recipient so an optional frame waiting for drain does
  // not keep the original flight blocked after that socket closes.
  const recipient=handoff.recipient;
  if(!recipient)return;
  keepalive?.activity();
  await writeOrDrain(recipient,wire,{signal});
}

function rejectionRetryAt(upstream) {
  if(upstream.status!==429)return null;
  const retry=upstreamRejectionHeaders(429,upstream.headers).get("retry-after");
  return retry===null?null:/^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry);
}

export function createAntigravityHandler({client,models=()=>[],selectedModels=()=>null,defaultModel=()=>null,enabled=()=>false,privacy,searchFn,imageFn,guardSource,sourceProfile,acquireRequest=async()=>()=>{},sourceAdmission,applicationEvidence,
  nativeModels=()=>[],resolveNativeModel=()=>null,
  compaction,compactionProfile=()=>"github",prepareConversationBinding=()=>{},resolveCompactionSource=()=>null,resolveCopilotConversationModel=()=>null,
  recordUsageFn=recordUsage,fetchGoogle=fetch,googleOrigin=GOOGLE_ORIGIN,requestBodyTimeoutMs=120000,upstreamTimeoutMs=180000,copilotTimeoutMs,copilotStreamIdleTimeoutMs,streamIdleTimeoutMs=60000,streamIdleTimeoutConfigured=false,keepaliveIntervalMs,
  requestSettings,continuationStore,shareGemini4Reasoning=false,continuationOwner,continuationIdentity=()=>({owner:continuationOwner?.()}),bindGatewaySource,
  groupCapable=()=>false,withCatalogIdentifiers=merge=>merge(new Map()),
  generationSettings=()=>({ selection:selectedModels(), copilotTimeoutMs, copilotStreamIdleTimeoutMs, preferred:defaultModel() })}={}) {
  if(![GOOGLE_ORIGIN,"https://cloudcode-pa.googleapis.com"].includes(googleOrigin))throw new Error("Unrecognized Google control origin");
  const acquireControl=createRequestAdmission({maxBytes:4*CONTROL_BODY_BYTES,maxQueued:8});
  const reasoningOptions={allowFamily:shareGemini4Reasoning};
  const opaqueReasoning=createAntigravityOpaqueReasoning(reasoningOptions);
  const toolBatches=createAntigravityToolBatches(continuationStore,reasoningOptions);
  const continuation=continuationStore&&createAntigravityContinuation(continuationStore,reasoningOptions);
  const reconnect=createAntigravityHeaderReconnect();
  let active=0,observedAt=null,catalogModels=null,catalogDefaultSupported=null,catalogDefaultModel=null;
  let catalogOmitted=[];
  let catalogRequest = 0, catalogPublished = 0;
  const nativeWindows=new Map();
  let catalogGroupCount=null, groupedDefaults=new Map();
  const counts={total:0,google:0,copilot:0,search:0,images:0,failed:0,generation:0,catalog:0,google_generation:0,copilot_generation:0,custom_generation:0,gateway_generation:0,gateway_tool_batches:0,gateway_tool_steps:0,gateway_tool_idless_batches:0};
  const handler=async(req,res,gateway)=>{
    const chatGateway=gateway?.method==="chat-completions";
    const physicalResponse=res;
    const onPrivacyWarmCancel=cancel=>{
      // A finished 503 leaves work available for the retry. A dropped socket
      // before that response finishes has no client to receive Retry-After.
      const onClose=()=>{if(!physicalResponse.writableFinished)cancel();};
      const unsubscribe=()=>{
        req.off("aborted",cancel);physicalResponse.off("close",onClose);physicalResponse.off("finish",unsubscribe);
      };
      req.once("aborted",cancel);physicalResponse.once("close",onClose);physicalResponse.once("finish",unsubscribe);
      if(req.aborted||physicalResponse.destroyed&&!physicalResponse.writableFinished)cancel();
      else if(physicalResponse.writableFinished)unsubscribe();
      return unsubscribe;
    };
    const handoff=gateway&&continuation?reconnect.channel(res):null;
    if(handoff){res=handoff.response;currentRequestContext()?.trackResponse?.(res);}
    const startedAt=performance.timeOrigin+performance.now(),abort=createRequestAbort(req,res);let commitBinding,release=()=>{},releaseControl,session,body,request,preparedHistory,converted,finish,continued,keepalive,recordDeliveryLoss,phase="validation",usageEvent=null,usageModel=null,outcome=null,usageMode,usageProvider;
    let interruptedGatewayStream=false, deliveredChatContent=false, deliveredStreamOutput=false, failedStreamResponse, copilotResponseHeaders, detachedStatusCode=0;
    const releaseInput=()=>{
      body=null;request=null;preparedHistory=null;if(converted)converted.chat=null;if(session)session.body=null;
      const done=release;release=()=>{};done();
    };
    const recordTerminal=(value,details)=>{
      markResponseTerminal(value,details);
      handoff?.notifyTerminal?.(value,details);
    };
    const confirmBinding=async(restoreTimeoutMs)=>{
      if(outcome==="completed"&&commitBinding&&!abort.signal.aborted){
        abort.clearTimeout();
        try{return await commitBinding(abort.signal);}
        finally{if(restoreTimeoutMs&&!abort.signal.aborted)abort.setTimeout(restoreTimeoutMs,"stream_idle_timeout");}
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
        output_tokens:u.completion_tokens,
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
      let method=gateway?.method??match[1];
      const catalogSequence=method==="fetchAvailableModels"?++catalogRequest:0;
      const generation=chatGateway||["streamGenerateContent","generateContent"].includes(method);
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
      let counterEnvelope,chatInput,chatIdentity;
      if(gateway){
        if(!body||typeof body!=="object"||Array.isArray(body))throw httpError("Invalid Antigravity gateway body",400);
        if(chatGateway){
          chatInput={body,...antigravityChatRequest(body)};
          method=body.stream===true?"streamGenerateContent":"generateContent";
          body={model:body.model,requestType:"agent",request:chatInput.request};
        }else{
          if(method==="countTokens"&&body.generateContentRequest)counterEnvelope=body;
          body={model:gateway.model,requestType:"agent",request:method==="countTokens"?body.generateContentRequest??body:body};
        }
      }
      const generationReply=reply=>gateway?reply:{response:reply};
      const checkpointRef=chatInput&&chatCheckpoint(chatInput.body.messages);
      if(chatInput&&continuationStore&&(chatInput.anchor||chatInput.groups.length||checkpointRef)){
        const {owner,previousOwner}=continuationIdentity();
        if(!owner)throw httpError("The Copilot account is unavailable for the Chat gateway",503);
        const chatCopilot=typeof body.model==="string"&&body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX);
        const channel=chatCopilot?COPILOT_CONTINUATION_CHANNEL:undefined;
        let legacyModels;
        const chatConversation=id=>{
          const current=continuationStore.conversation(owner,body.model,[id],previousOwner,{channel});
          if(current.matched||!channel)return current;
          legacyModels??=antigravityCopilotModels(models(config)).map(model=>model.id);
          return continuationStore.conversation(owner,body.model,[id],previousOwner,{channel,legacyModels});
        };
        const fromTools=continuation.scopeForChat(owner,body.model,chatInput.groups,{acceptCopilotModel:chatCopilot});
        const fromCheckpoint=checkpointRef&&chatConversation("chat-checkpoint:"+checkpointRef);
        if(fromCheckpoint&&!fromCheckpoint.matched)throw continuationError("history_unverified","Antigravity could not verify this Chat checkpoint.");
        const chatId="chat:"+continuationStore.fingerprint(chatInput.anchor?"chat-conversation-anchor":"chat-tool-scope",chatInput.anchor||fromTools||fromCheckpoint.scope);
        const anchored=chatConversation(chatId);
        const known=[fromTools,fromCheckpoint?.scope,anchored.matched?anchored.scope:null].filter(Boolean);
        if(new Set(known).size>1)throw continuationError("conversation_conflict","The Chat history contains conflicting conversation evidence.");
        chatIdentity={scope:known[0]??anchored.scope,aliases:[...anchored.aliases,...(fromCheckpoint?.aliases??[])],owner};
        body.request.sessionId=chatId;
      }else if(chatInput?.groups.length)throw continuationError("conversation_missing","Antigravity could not verify the conversation of these Chat tool results.");
      let gatewayIds=gateway?.launch&&(chatGateway&&body.request.sessionId?[body.request.sessionId]:gatewayConversationIds(body?.request));
      if(counterEnvelope&&gatewayIds)gatewayIds=[...new Set([...gatewayIds,...gatewayConversationIds(counterEnvelope)])];
      const cascadeId=antigravityCascadeId(body?.request?.labels);
      const sessionHint=cascadeId||gatewayIds?.[0];
      const hasConversation=Boolean(cascadeId||gatewayIds?.length);
      const deferredBinding=bindGatewaySource&&gatewayIds?.length;
      const checkSource=source=>guardSource?.(body,source,abort.signal,gatewayIds,deferredBinding?{checkOnly:true,deferBind:true}:undefined);
      const bindAndDispatch=(source,expected,dispatch,ids=gatewayIds)=>{
        if(!bindGatewaySource||!ids?.length)return dispatch();
        return bindGatewaySource(body,source,abort.signal,ids,{expectedProfile:expected}).then(profile=>{
          abort.signal.throwIfAborted();
          if(profile!==expected)throw httpError("The Antigravity conversation source changed before dispatch",409);
          return dispatch();
        });
      };
      const takeOverGateway=async(key,identity,value,aliases,authorize,alternateKey)=>{
        let waiting=reconnect.find(gateway.launch,key),predecessor;
        if(!waiting&&alternateKey){
          predecessor=reconnect.predecessor(gateway.launch,identity);
          if(predecessor)waiting=reconnect.find(gateway.launch,alternateKey());
        }
        if(waiting){
          if(!waiting.detached)throw antigravityReconnectBusy(waiting.requestId);
          await authorize?.();
          abort.signal.throwIfAborted();
          markRequestObservation({reconnect_request_id:waiting.requestId});
          const targetContext=currentRequestContext();
          const attached=waiting.reconnect(physicalResponse,gateway.launch,aliases?.length
            ?()=>continuationStore.change(identity.scope,identity.journalOwner??identity.owner,db=>db.bindAliases(aliases,{createScope:true})):undefined,
            (terminalOutcome,details)=>{
              if(details?.origin){
                if(targetContext)targetContext.errorOrigin=details.origin;
                targetContext?.streamPerformance?.setErrorOrigin?.(details.origin);
              }
              targetContext?.streamPerformance?.terminal?.(terminalOutcome,details);
            });
          if(!attached)throw antigravityReconnectBusy(waiting.requestId);
          if(targetContext)targetContext.suppressHttpErrorRecord=true;
          abort.clearTimeout();releaseInput();
          await attached;return true;
        }
        predecessor??=reconnect.predecessor(gateway.launch,identity);
        if(predecessor){
          markRequestObservation({reconnect_request_id:predecessor.requestId});
          const superseded=predecessor.retireDetached(identity,turn=>appendsAntigravityUserMessage(value,turn));
          if(!superseded)throw antigravityReconnectBusy(predecessor.requestId);
          await superseded;abort.signal.throwIfAborted();
        }
        return false;
      };
      phase="preparation";
      const context=currentRequestContext();if(context)context.application="gemini_app";
      const compacting=chatInput?.compacting===true||isCompactionRequest("gemini",body);
      if(compacting&&context){context.purpose=requestPurpose(req.headers["x-ccdx-purpose"],"compaction");context.streamPerformance?.setPurpose(context.purpose)}
      if(compacting)markRequestObservation({compaction:1});
      if(body?.model)observeRequestedModel(body);
      markRequestObservation({requested_model:context?.requestedModel});
      if(generation&&isGatewayPlaceholder(body?.model)){
        throw Object.assign(httpError("Antigravity sent an internal model identifier. Reopen the app and reselect the model.",409),{code:"ccdx_antigravity_model_placeholder"});
      }
      const compactBinding=(compacting||hasConversation&&body?.requestType==="title")?await resolveCompactionSource(body,config):null;
      if(compactBinding?.model)body={...body,model:compactBinding.model};
      abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");
      const native=async()=>{
        counts.google++;
        if(generation){
          usageModel=body.model;usageProvider="google";usageMode=method==="streamGenerateContent"?"sse":"json";
          if(context){context.provider="google";context.streamPerformance?.setProvider?.("google")}
          observeContextSession(null,{session_id:sessionHint},{profileId:()=>"google:gemini-native"},"gemini");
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
          source:"google",client:"gemini",model:body.model,inputLimit:nativeWindows.get(body.model),outputAllowance:antigravityProtocolNumber(body.request?.generationConfig?.maxOutputTokens)||0,native:open,options:{signal:abort.signal},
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
        let nativeHasToolCalls=false;
        const observer=generation&&upstream.ok?createGoogleResponseObserver({streaming:nativeStreaming,onEvent:value=>{
          markToolActivity(value,"gemini");
          const response=value?.response||value,event=googleUsageEvent(value);if(event)captureUsage(event);
          const candidates=response?.candidates||[];
          if(candidates.some(candidate=>candidate.content?.parts?.some(part=>part.functionCall)))nativeHasToolCalls=true;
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
        if(outcome)recordTerminal(outcome,outcome==="failed"?{origin:upstream.ok?"upstream_event":"upstream_http"}:geminiTerminalDetails(finish,{hasToolCalls:nativeHasToolCalls,origin:"upstream_response"}));
        res.end();
      };
      if(method==="countTokens"&&req.method==="POST"&&typeof body?.model==="string"&&body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)){
        const selected=resolveNativeModel(body.model,config);
        if(!selected)throw httpError("The selected Gemini source is unavailable",503);
        if(!body.request)throw httpError("Invalid Gemini token count request",400);
        if(gatewayIds?.length)await guardSource?.(body,selected.source,abort.signal,gatewayIds,{checkOnly:true});
        else if(cascadeId)await guardSource?.(body,selected.source,abort.signal);
        const input={model:selected.model,request:body.request};
        session=privacy?.prepareSession?await privacy.prepareSession(input,{protocol:"gemini",client:"gemini",signal:abort.signal,onPrivacyWarmCancel}):passthrough(input);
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
        observedAt=Date.now();return await native();
      }
      if(req.method!=="POST"||!body||typeof body.model!=="string"||!body.request)throw httpError("Invalid Antigravity generation request",400);
      if(isGatewayPlaceholder(body.model))throw httpError("Stored Antigravity model identifier is no longer usable.",409);
      const { selection, copilotTimeoutMs:requestCopilotTimeoutMs, copilotStreamIdleTimeoutMs:requestCopilotStreamIdleMs, preferred }=generationSettings(config);
      if(body.model.startsWith(ANTIGRAVITY_NATIVE_PREFIX)){
        const selected=resolveNativeModel(body.model,config);
        if(!selected)throw httpError("The selected Gemini source is unavailable",503);
        if(!["agent","checkpoint","summarization","title"].includes(body.requestType))throw httpError("Unsupported native Gemini request type",400);
        const profile=!gateway||hasConversation?await checkSource(selected.source):undefined;
        if(body.requestType==="agent"&&(!gateway||hasConversation))commitBinding=prepareConversationBinding(body,selected.source,profile,startedAt);
        const stream=method==="streamGenerateContent",source=selected.transport;
        const candidateCount=antigravityProtocolNumber(body.request.generationConfig?.candidateCount)??1;
        const boundedTrailer=gateway&&stream&&Number.isSafeInteger(candidateCount)&&candidateCount>0;
        const candidateTerminals=boundedTrailer&&candidateCount>1?new Map():null;
        usageProvider=selected.source;usageModel=selected.model;usageMode=stream?"sse":"json";
        if(context){context.provider=selected.source;context.streamPerformance?.setProvider?.(selected.source)}
        observeContextSession(null,{session_id:sessionHint},source,"gemini");
        context?.streamPerformance?.observeToolInput?.(body.request,"gemini");
        markResponseModel(selected.model,{configuredModel:true});
        markRequestObservation({usage_state:"pending",context_window_tokens:selected.maxTokens});
        const owner=profile||source.profileId?.("gemini");
        const nativeIdentity=handoff&&!compacting&&owner&&gatewayIds?.length&&continuationStore.conversation(owner,body.model,gatewayIds);
        const nativeKey=nativeIdentity&&method+":"+antigravityReconnectKey(owner,owner,nativeIdentity.scope,body.model,body.request);
        const nativeFlight=nativeKey&&{owner,ids:gatewayIds,scope:nativeIdentity.scope,requestId:context?.requestId};
        if(nativeKey&&await takeOverGateway(nativeKey,nativeFlight,body.request,nativeIdentity.aliases,
          deferredBinding?()=>bindAndDispatch(selected.source,profile,()=>{}):undefined))return;
        const nativeTurn=nativeKey?continuation.prepareNative(nativeIdentity.scope,owner,body.request,nativeIdentity.aliases,nativeFlight.requestId,nativeKey):undefined;
        if(nativeTurn)continued=nativeTurn;
        const original={model:selected.model,request:nativeTurn?.recovering
          ?{...body.request,tools:[],toolConfig:{functionCallingConfig:{mode:"NONE"}}}:body.request};
        const open=(value,options={})=>source.client.gemini(value,{...options,stream:options.internal===true||stream,sourceBodyManaged:true,
          onUpstreamStart:()=>bindAndDispatch(selected.source,profile,()=>{
            abort.signal.throwIfAborted();nativeTurn?.begin?.();
            if(nativeKey)handoff.dispatched();
            counts.custom_generation++;abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");
          })});
        phase="privacy";
        session=privacy?.prepareSession?await privacy.prepareSession(original,{protocol:"gemini",client:"gemini",signal:abort.signal,onPrivacyWarmCancel}):passthrough(original);
        phase="upstream";
        if(nativeKey&&!handoff.start(gateway.launch,nativeKey,{...nativeFlight,turn:nativeTurn?.turn}))
          throw antigravityReconnectBusy(reconnect.find(gateway.launch,nativeKey)?.requestId??reconnect.predecessor(gateway.launch,nativeFlight)?.requestId);
        const upstream=compacting&&compaction?await compaction.run({body:session.body,protocol:"gemini",scope:source.profileId("gemini"),
          source:selected.source,model:selected.model,client:"gemini",inputLimit:selected.maxTokens,outputAllowance:antigravityProtocolNumber(body.request.generationConfig?.maxOutputTokens)||0,
          native:open,summarize:compactionSummarizer(session.body,"gemini",(value,options)=>open(value,{...options,internal:true})),
          options:{signal:abort.signal},onActivity:()=>abort.setTimeout(streamIdleTimeoutMs,"compaction_idle_timeout")}):await open(session.body,{signal:abort.signal});
        releaseInput();markUpstreamHeaders(upstream.status);
        if(!upstream.ok)await cancelSourceResponse(upstream).catch(()=>{});
        if(nativeKey){
          abort.clearTimeout();
          try{
            if(isAntigravitySourceRejection(upstream.status))nativeTurn?.rejected(upstream.status,rejectionRetryAt(upstream));
            else if(!upstream.ok)nativeTurn?.headersReceived();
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
          abort.signal.throwIfAborted();
          outcome="failed";counts.failed++;markResponseErrorOrigin("upstream_http");recordTerminal(outcome,{origin:"upstream_http"});
          sendUpstreamError(res,{status,headers:upstreamRejectionHeaders(status,headers)},JSON.stringify({error:"Gemini generation was refused (HTTP "+status+")"}));
          try{nativeTurn?.rejectionDelivered();}catch{/* The recorded refusal remains available to a retry. */}
          return;
        }
        const events=[];
        let nativeOutputStarted=false, receivedBytes=false, hasOutput=false, hasToolCalls=false, deliveredContent=false, terminalDelivered=false;
        const observeBytes=()=>{
          if(!receivedBytes){receivedBytes=true;markAntigravityProgress("upstream_first_bytes");}
        };
        if(nativeTurn) recordDeliveryLoss=()=>nativeTurn.headersReceived({replyNotDelivered:true});
        const observe=createGoogleResponseObserver({streaming:stream,onEvent:value=>events.push(value),parseJSON:parseAntigravityJSON});
        const emit=async value=>{
          abort.signal.throwIfAborted();
          const event=googleUsageEvent(value);if(event)captureUsage(event);
          if(terminalDelivered){
            // Optional usage after the delivered terminal must not keep the
            // client blocked on a second write or extend the trailer deadline.
            if(event&&!value?.error&&!value.candidates?.length&&!res.writableNeedDrain&&!res.writableEnded&&!res.destroyed)
              res.write("data: "+JSON.stringify(generationReply(session.restoreValue(value)))+"\n\n");
            return;
          }
          if(value?.error)throw httpError("Gemini stream ended with an upstream error",502);
          const reply=session.restoreValue(value),candidates=reply?.candidates||[];
          if(candidates.some(candidate=>candidate.content?.parts?.some(part=>part?.functionCall)))hasToolCalls=true;
          const visible=candidates.some(candidate=>candidate.content?.parts?.some(visibleGeminiPart));
          const blocked=geminiPromptBlocked(reply), terminal=geminiFinish(candidates);
          if(terminal&&candidateTerminals)for(const candidate of candidates){
            const index=candidate.index??0;
            if(candidate.finishReason&&Number.isInteger(index)&&index>=0&&index<candidateCount)
              candidateTerminals.set(index,candidate.finishReason);
          }
          const allCandidatesFinished=candidateTerminals?.size===candidateCount;
          const hasTerminal=blocked||terminal&&(!candidateTerminals||allCandidatesFinished);
          // A frame containing native parts may carry a thought signature even
          // if the App has no text to show yet. Preserve its delivery fence.
          const commits=blocked||candidates.some(carriesGeminiState);
          if(stream&&commits)abort.setTimeout(streamIdleTimeoutMs,"stream_idle_timeout");
          if(visible&&!hasOutput){
            hasOutput=true;
            markAntigravityProgress("upstream_first_content");markFirstOutput("delta");
          }
          if(blocked){finish="content_filter";outcome="incomplete";sourceResponseAccepted(upstream);}
          else if(hasTerminal){
            finish=allCandidatesFinished?[...candidateTerminals.values()].find(reason=>reason!=="STOP")||"STOP":terminal;
            outcome=(allCandidatesFinished?finish==="STOP":candidates.every(candidate=>candidate.finishReason==="STOP"))?"completed":"incomplete";
            if(outcome==="completed"&&!hasOutput)throw emptyNativeReply();
            sourceResponseAccepted(upstream);
          }
          const wrapped=JSON.stringify(generationReply(reply));
          if(stream){
            if(nativeKey&&!nativeOutputStarted){
              if(!commits){
                await writeInformationalFrame(handoff,"data: "+wrapped+"\n\n",keepalive,abort.signal);
                return;
              }
              if(!await handoff.deliver(abort.signal)){
                nativeTurn?.headersReceived?.({replyNotDelivered:true});
                throw httpError("The Antigravity reply delivery window ended",499);
              }
              nativeOutputStarted=true;
            }
            keepalive?.activity();
            if(!await writeOrDrain(res,"data: "+wrapped+"\n\n",{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
            if(visible||hasTerminal||candidates.some(candidate=>candidate.content?.parts?.some(part=>part?.thoughtSignature||part?.thought_signature)))deliveredStreamOutput=true;
            if(boundedTrailer&&hasTerminal){
              nativeTurn?.finish();
              terminalDelivered=true;abort.clearTimeout();keepalive?.stop();
            }
          }else{
            if(nativeKey&&!await handoff.deliver(abort.signal)){
              nativeTurn?.headersReceived({replyNotDelivered:true});
              throw httpError("The Antigravity reply delivery window ended",499);
            }
            if(commitBinding)await confirmBinding();
            markToolActivity(reply,"gemini");
            if(visible&&!deliveredContent){deliveredContent=true;markAntigravityProgress("downstream_first_content");}
            recordTerminal(outcome,geminiTerminalDetails(finish,{hasToolCalls,origin:"upstream_response"}));
            res.writeHead(200,safeUpstreamResponseHeaders(upstream.headers,{contentType:"application/json"}));
            markAntigravityProgress("downstream_headers");
            res.end(wrapped);
            return;
          }
          markToolActivity(reply,"gemini");
          if(visible&&!deliveredContent){deliveredContent=true;markAntigravityProgress("downstream_first_content");}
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
            const stopReading=()=>{void cancelSourceReader(reader,abort.signal.reason).catch(()=>{});};
            abort.signal.addEventListener("abort",stopReading,{once:true});
            let trailerTimer;
            try{
              abort.signal.throwIfAborted();
              while(true){
                let next;
                try{next=await reader.read();}catch(error){if(terminalDelivered)break;throw error;}
                if(next.done){
                  if(observe.finish().unavailable&&!terminalDelivered)throw httpError("Invalid Gemini stream",502);
                  for(const value of events.splice(0))await emit(value);
                  if(candidateTerminals&&!terminalDelivered)sourceResponseFailed(upstream);
                  observeSourceRead(reader,next);
                  break;
                }
                observeSourceRead(reader,next);
                if(next.value?.byteLength)observeBytes();
                markUpstreamActivity();observe.push(next.value);
                for(const value of events.splice(0))await emit(value);
                if(terminalDelivered&&!trailerTimer)trailerTimer=setTimeout(stopReading,NATIVE_USAGE_TRAILER_MS);
              }
              abort.signal.throwIfAborted();
            }finally{
              clearTimeout(trailerTimer);
              abort.signal.removeEventListener("abort",stopReading);
              await cancelSourceReader(reader).catch(()=>{});releaseSourceReader(reader);
            }
          }else{
            abort.setTimeout(upstreamTimeoutMs,"upstream_timeout");
            const value=parseAntigravityJSON(await readBoundedResponseText(upstream,{maxBytes:MAX_REPLY,signal:abort.signal,
              label:"Gemini response",onFirstChunk:observeBytes}));
            if(value?.error||!geminiPromptBlocked(value)&&(!Array.isArray(value?.candidates)||!value.candidates.some(candidate=>candidate.finishReason)))throw httpError("Invalid Gemini response",502);
            await emit(value);
          }
          if(candidateTerminals&&!terminalDelivered)throw httpError("Gemini response ended before all candidates finished",502);
          if(!outcome)throw httpError("Gemini response ended without a terminal result",502);
          if(outcome==="completed"&&!hasOutput)throw emptyNativeReply();
          if(!terminalDelivered)nativeTurn?.finish();
          if(stream){if(commitBinding)await confirmBinding();recordTerminal(outcome,geminiTerminalDetails(finish,{hasToolCalls,origin:"upstream_response"}));res.end();}
        }catch(error){
          interruptedGatewayStream=Boolean(gateway&&stream&&!terminalDelivered);
          sourceResponseFailed(upstream);await cancelSourceResponse(upstream).catch(()=>{});
          markResponseErrorOrigin("upstream_event");throw error;
        }
        return;
      }
      const copilotCatalog=models(config),copilotModels=antigravityCopilotModels(copilotCatalog);
      const direct=copilotModels.find(model=>model.id===body.model);
      let previousModelPromise;
      const previousCopilotModel=()=>hasConversation?(previousModelPromise??=Promise.resolve(resolveCopilotConversationModel(body))):Promise.resolve(null);
      let selectedId=body.model;
      if(!direct&&body.model.startsWith(ANTIGRAVITY_MODEL_PREFIX)){
        const effort=body.request?.generationConfig?.thinkingConfig?.thinkingLevel;
        if(effort===undefined){
          const previous=!gateway&&hasConversation&&body.requestType==="agent"?await previousCopilotModel():null;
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
        const hasSession=body.requestType==="agent"||cascadeId;
        const profile=hasSession?await guardSource?.(body,"google",abort.signal):undefined;
        if(body.requestType==="agent")commitBinding=prepareConversationBinding(body,"google",profile,startedAt);
        return await native();
      }
      if(!copilotModels.length)throw httpError("Copilot access for Antigravity is paused or unavailable",503);
      observedAt=Date.now();counts.copilot++;
      if(context){context.provider="github";context.streamPerformance?.setProvider?.("github")}
      observeContextSession(null,{session_id:sessionHint},{profileId:()=>"github:codex"},"chat");
      context?.streamPerformance?.observeToolInput?.(chatInput?chatInput.body:body.request,chatInput?"chat":"gemini");
      request=body.request;
      if(body.requestType==="web_search"){
        counts.search++;if(!searchFn)throw httpError("Copilot search is unavailable",503);
        const query=searchQuery(request),input={id:randomUUID(),commands:{search_query:[{q:query}]}};
        session=privacy?.prepareSession?await privacy.prepareSession(input,{protocol:"search",client:"gemini",signal:abort.signal,onPrivacyWarmCancel}):passthrough(input);
        const response=await searchFn(session.body,{signal:abort.signal});
        if(!response.ok){await cancelSourceResponse(response).catch(()=>{});throw httpError("Copilot search was refused (HTTP "+response.status+")",response.status)}
        const result=session.restoreValue(JSON.parse(await readBoundedResponseText(response,{maxBytes:8*1024*1024,signal:abort.signal,label:"Copilot search"})));
        recordTerminal("completed",{origin:"upstream_response"});
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({response:groundedSearch(result,query)}));return;
      }
      if(body.requestType==="image_gen"){
        counts.images++;if(!imageFn)throw httpError("Copilot image generation is unavailable",503);
        const response=await imageFn(request,{signal:abort.signal});
        recordTerminal("completed",{origin:"upstream_response"});
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({response}));return;
      }
      if(!["agent","checkpoint","summarization","title"].includes(body.requestType))throw httpError("Unsupported Antigravity inference type",400);
      const bound=body.requestType==="agent"||compactBinding&&!compactBinding.background;
      let target=selected;
      if(!bound){
        target=copilotModels.find(model=>model.model==="gemini-4-carbon"&&model.effort==="low");
        if(!target){
          const eligible=copilotModels.filter(model=>selection===null||selection.includes(model.id));
          const preferredEntry=eligible.find(model=>model.id===preferred);
          target=(preferredEntry&&eligible.find(model=>model.model===preferredEntry.model&&model.effort==="low"))
            ||preferredEntry||eligible.find(model=>model.effort==="low")||eligible[0];
        }
      }
      if(!target)throw httpError(bound?"The conversation model is unavailable for Antigravity":"No eligible Copilot model is available for Antigravity background tasks",503);
      const stream=method==="streamGenerateContent";usageModel=target.model;usageMode=stream?"sse":"json";usageProvider="github";
      markResponseModel(target.model);
      if(gateway&&!Array.isArray(request.contents))throw httpError("Invalid Antigravity conversation history",400);
      const gatewaySession=gatewayIds?.[0];
      const agent=body.requestType==="agent"&&!(chatGateway&&compacting);
      const readOnly=!agent&&(chatGateway&&compacting||compactBinding?.source==="github");
      const bindingIds=gatewayIds?.length?gatewayIds:!gateway&&hasConversation?gatewayConversationIds(request).filter(id=>id.startsWith("cascade:")):[];
      const journalIds=gateway||/^Bearer \S+$/i.test(req.headers.authorization||"")?bindingIds:[];
      const profile=agent&&(!gateway||hasConversation)||readOnly
        ?await guardSource?.(body,"github",abort.signal,bindingIds,bindGatewaySource&&bindingIds.length?{checkOnly:true,deferBind:agent}:undefined):undefined;
      const verifiedProfile=profile||(gatewaySession&&sourceProfile?.("github"));
      const gatewayProfile=(agent||readOnly)&&journalIds.length&&sourceProfile?.("github");
      const ownerInfo=gatewayProfile&&continuation?continuationIdentity():null;
      const owner=ownerInfo?ownerInfo.owner:gatewayProfile;
      const ownsCopilotTurn=()=>{
        const current=continuationIdentity();
        return current.owner===owner||current.previousOwner===owner;
      };
      const previousModel=owner&&!chatIdentity&&journalIds.length&&continuationStore?await previousCopilotModel():null;
      const legacyModels=previousModel&&previousModel!==target.id?[previousModel]:[];
      let identity=owner&&(chatIdentity??continuationStore?.conversation(owner,target.id,journalIds,ownerInfo?.previousOwner,
        {channel:COPILOT_CONTINUATION_CHANNEL,legacyModels}));
      if(!chatGateway&&gateway&&identity&&!identity.existing){
        const groups=request.contents.flatMap(item=>{
          const calls=item?.parts?.flatMap(part=>part?.functionCall?[part.functionCall]:[])??[];
          return calls.length&&calls.every(call=>typeof call.id==="string"&&call.id)?[calls]:[];
        });
        if(groups.length){
          const shared=continuation.scopeForChat(owner,target.id,groups,{missingAllowed:true,acceptCopilotModel:true});
          if(shared)identity={...identity,scope:shared};
        }
      }
      if(chatIdentity&&chatIdentity.owner!==owner)throw httpError("The Copilot account changed during Antigravity continuation",409);
      const batchScope=agent&&(identity?.scope||(gatewaySession&&owner&&gatewayProfile!=="codex:"?JSON.stringify([owner,COPILOT_CONTINUATION_CHANNEL,gatewaySession]):null));
      const allowInterruption = agent;
      const reconnectable=handoff&&allowInterruption&&batchScope;
      if(Array.isArray(request.contents)){
        preparedHistory=copilotGatewayHistory(request.contents);
        if(continuation&&(batchScope||readOnly&&identity))
          preparedHistory=prepareAntigravityCopilotHistory(request.contents,preparedHistory);
      }
      const keyForOwner=identityOwner=>(stream?"":"generateContent:")+antigravityReconnectKey(identityOwner,gatewayProfile,batchScope,target.id,
        preparedHistory?.digest?{...request,contents:preparedHistory.digest}:request);
      const reconnectKey=reconnectable?keyForOwner(owner):null;
      const previousDispatchKey=reconnectKey&&ownerInfo?.previousOwner?()=>keyForOwner(ownerInfo.previousOwner):undefined;
      const reconnectIdentity=reconnectKey&&{owner:gatewayProfile,journalOwner:owner,ids:gatewayIds,scope:batchScope,requestId:currentRequestContext()?.requestId};
      if(reconnectKey&&await takeOverGateway(reconnectKey,reconnectIdentity,request,identity?.aliases,async()=>{
        const profile=await guardSource?.(body,"github",abort.signal,gatewayIds);
        if(profile&&profile!==gatewayProfile)throw httpError("The Copilot account changed during Antigravity continuation",409);
      },previousDispatchKey))return;
      const resolvedPreviousModel=previousModel??(identity&&preparedHistory?await previousCopilotModel():null);
      const legacyRecovery=Boolean(identity&&preparedHistory&&resolvedPreviousModel);
      continued=batchScope&&continuation?.prepare(batchScope,owner,request,identity?.aliases,allowInterruption,reconnectKey,
        {trackResponseHeaders:stream,history:preparedHistory,previousDispatchKey,legacyRecovery,codeAssist:true,
          allowUnframedRecoveryTools:Boolean(gateway&&!chatGateway),model:target.id,upstreamModel:target.model,previousModel:resolvedPreviousModel});
      const inspection=readOnly&&identity&&continuation.prepare(identity.scope,owner,request,undefined,false,undefined,
        {history:preparedHistory,inspectOnly:true,legacyRecovery,codeAssist:true,model:target.id,upstreamModel:target.model,previousModel:resolvedPreviousModel});
      const toolHistory=continued||inspection;
      if(toolHistory){request=toolHistory.request;toolHistory.request=null;}
      else if(preparedHistory)request={...request,contents:preparedHistory.contents};
      preparedHistory=null;
      if(readOnly||compacting)request={...request,tools:[],toolConfig:{functionCallingConfig:{mode:"NONE"}}};
      const batchModel={model:target.id,upstreamModel:target.model,previousModel:resolvedPreviousModel};
      let batch=chatGateway?{request}:toolBatches.resume(gateway?.launch,batchScope,request,continued&&owner,continued?.recovering,continued?.legacyHistory,
        allowInterruption,batchModel);
      if(batch.interruption){
        request=continued.interruptSerialBatch(batch.interruption);
        batch=toolBatches.resume(gateway.launch,batchScope,request,owner,continued.recovering,undefined,false,batchModel);
      }
      continued?.releaseHistory?.();
      const batchAnchor=batchScope&&request.tools?.length?(continued?.anchor||gatewayToolBatchAnchor(request)):null;
      const startToolBatch=(calls,opaque,records,id)=>{
        const first=toolBatches.stage(handoff?.launch??gateway.launch,batchScope,batchAnchor,calls,opaque,records&&{records,id});
        counts.gateway_tool_batches++;
        return first;
      };
      if(batch.call){
        const currentProfile=(hasConversation?await guardSource?.(body,"github",abort.signal,gatewayIds):undefined)??sourceProfile?.("github");
        if(currentProfile!==gatewayProfile||continued&&!ownsCopilotTurn())throw httpError("The Copilot account changed during Antigravity continuation",409);
        abort.signal.throwIfAborted();batch.claim?.();releaseInput();
        counts.generation--;if(gateway)counts.gateway_generation--;counts.copilot--;counts.gateway_tool_steps++;
        markRequestPhase("local_replay");
        markRequestObservation({gateway_tool_batch_replay:1});
        const content={candidates:[{index:0,content:{role:"model",parts:[{functionCall:batch.call}]}}]};
        markToolActivity(content,"gemini");markFirstOutput("delta");
        outcome="completed";recordTerminal(outcome,geminiTerminalDetails("STOP",{hasToolCalls:true,origin:"local_replay"}));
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
      request=chatGateway?batch.request:toolHistory?.restoreSettledHistory?.(batch.request)||batch.request;
      const neonTextRecovery=gateway&&!chatGateway&&!compacting&&target.model==="gemini-4-neon"&&continued?.recovering
        &&request.toolConfig?.functionCallingConfig?.mode==="NONE"&&body.request.tools?.length;
      if(neonTextRecovery)request={...request,tools:body.request.tools};
      const {verifies,attachReasoning,claim}=batch;
      batch=null;
      const conversation=gatewaySession||cascadeId;
      const scope=!toolHistory&&!gateway&&agent&&typeof verifiedProfile==="string"&&verifiedProfile&&typeof conversation==="string"
        &&conversation.length>0&&conversation.length<=160?[verifiedProfile,conversation]:null;
      const opaqueTurns = new Map();
      const opaqueKey = ids => JSON.stringify(ids.sort());
      const verifyTools=parts=>{
        const verifiedBatch=verifies?.(parts)===true;
        if(toolHistory)return toolHistory.verifyTools?.(parts,verifiedBatch)||verifiedBatch;
        if(!scope||!opaqueReasoning.hasToolTurns())return verifiedBatch;
        const calls=parts.flatMap(part=>part?.functionCall?[part.functionCall]:[]);
        const matched=opaqueReasoning.recoverToolTurn(scope,calls);
        if(matched)opaqueTurns.set(opaqueKey(calls.map(call=>call.id||matched.get(call))),true);
        return matched;
      };
      const modelEfforts=[...new Set(copilotModels.filter(model=>model.model===target.model&&model.effort).map(model=>model.effort))];
      const bridgeEfforts=(!bound||!target.effort)&&modelEfforts.includes("low")
        ?[...new Set([...(target.effort?[target.effort]:[]),"low"])]:target.effort?[target.effort]:[];
      if(chatInput){
        validateAntigravityChatHistory(request,{verifyTools,allowsUnansweredTool:inspection?.allowsUnansweredTool});
        const retained=retainAntigravityChatMessages(chatInput.body,chatInput.request.contents,request.contents);
        const {messages,model:_model,reasoning_effort:_effort,user:_user,metadata:_metadata,...wire}=retained;
        const neonChatTextRecovery=gateway&&chatGateway&&!compacting&&target.model==="gemini-4-neon"&&continued?.recovering
          &&request.toolConfig?.functionCallingConfig?.mode==="NONE"&&Array.isArray(wire.tools)&&wire.tools.length>0;
        const permitted=request.tools?.length!==0 ? wire.tools : undefined;
        if(permitted!==undefined&&!Array.isArray(permitted))throw httpError("Invalid Chat tool list",400);
        const originalNames=new Map((permitted||[]).map(tool=>[tool.function?.name,tool.function?.name]).filter(([name])=>typeof name==="string"));
        if(permitted?.some(tool=>!originalNames.has(tool.function?.name)))throw httpError("Invalid Chat tools",400);
        const chatMaxTokens=antigravityProtocolNumber(wire.max_completion_tokens??wire.max_tokens);
        const chatEffort=gemini4SmallOutputEffort(target.model,chatMaxTokens,{
          effort:target.effort,explicitThinking:typeof _effort==="string"&&_effort.length>0,background:!bound,reasoningEfforts:modelEfforts,
        });
        converted={originalNames,chat:{...wire,messages:messages.map(message=>{
          const marker=typeof message.content==="string"&&message.content.includes("<!--ccdx-chat:");
          if(!marker&&!Object.hasOwn(message,"reasoning_opaque"))return message;
          const {reasoning_opaque,...value}=message;
          if(marker)value.content=value.content.replace(chatCheckpointPattern,"");
          return value;
        }),model:target.model,...(chatEffort?{reasoning_effort:chatEffort}:{})}};
        if(neonChatTextRecovery){converted.chat.tools=wire.tools;converted.chat.tool_choice="none";}
        else if(!permitted?.length){delete converted.chat.tools;delete converted.chat.tool_choice;}
        chatInput=null;
      }else{
        converted=antigravityToChat(request,{model:target.model,effort:target.effort,reasoningEfforts:bridgeEfforts,
          stream,verifyTools,allowsUnansweredTool:inspection?.allowsUnansweredTool,background:!bound});
      }
      if(target.model==="gemini-4-carbon"&&Array.isArray(converted.chat?.tools)&&converted.chat.tools.length){
        converted.chat=normalizeCarbonToolSchemas(converted.chat);
      }
      const checkpoint=inspection?.checkpointChat?.(converted.chat,compacting);
      if(checkpoint)converted.chat=checkpoint.chat;
      if(continued?.resumeCheckpoint)converted.chat=continued.resumeCheckpoint(converted.chat);
      if(toolHistory?.legacyProjection)converted.chat.messages.unshift({role:"system",
        content:"Some older tool calls and results could not be verified and were omitted. Continue from the remaining conversation. Do not assume the omitted actions were completed or repeat them unless the user explicitly requests them."});
      if(continued?.recovering)converted.chat.messages.unshift({
        role:"system",content:continued.recovering.toolMayHaveRun===false
          ?"Continue from the confirmed history and answer the user's new message."
          :"Continue from the confirmed history and answer the user's new message. Explain any missing result only if it affects the answer. Do not assume an unconfirmed tool ran or repeat its action.",
      });
      if((continued?.recovering||toolHistory?.legacyProjection)&&(!converted.chat.tools?.length||converted.chat.tool_choice==="none")){
        const prompt=converted.chat.messages.findLastIndex(message=>message.role==="system"&&typeof message.content==="string");
        if(prompt!==-1){
          const current=converted.chat.messages[prompt];
          converted.chat.messages[prompt]={...current,content:current.content+
            "\n\nFor this recovery turn, answer in text using the confirmed history because no tools are available."};
        }
      }
      if((batchScope||inspection)&&gatewayProfile!==verifiedProfile||toolHistory&&!ownsCopilotTurn())
        throw httpError("The Copilot account changed during Antigravity continuation",409);
      if(body.requestType==="agent"&&(!gateway||hasConversation))commitBinding=prepareConversationBinding(
        body.model===target.id?body:{...body,model:target.id},"github",profile,startedAt);
      let opaque,emittedCalls;
      const onOpaque=scope||continued?(value,ids)=>{opaque={value,ids,model:target.model};}:undefined;
      const chatCompletions=(input,options)=>{
        const restored=attachReasoning?.(input)??input;
        const approved=ids=>opaqueTurns.get(opaqueKey(ids))===true;
        return client.chatCompletions(toolHistory?toolHistory.attachReasoning(restored):scope?opaqueReasoning.attach(scope,restored,approved):restored,options);
      };
      const finishContinuation=(calls,opaque,serial)=>{
        if(gateway&&continuation&&!batchScope&&calls.length)
          throw continuationError("conversation_missing", "Antigravity did not provide a stable conversation identifier for this tool batch.");
        if(!continued?.finish)return serial?startToolBatch(calls,opaque):undefined;
        abort.signal.throwIfAborted();
        if(sourceProfile?.("github")!==gatewayProfile||!ownsCopilotTurn())throw httpError("The Copilot account changed during Antigravity continuation",409);
        return continued.finish(calls,opaque,serial?(db,id,issued,reasoning)=>startToolBatch(issued,reasoning,db,id):undefined);
      };
      const savePendingCheckpoint=()=>{
        if(sourceProfile?.("github")!==gatewayProfile||!ownsCopilotTurn())throw httpError("The Copilot account changed during Antigravity continuation",409);
        return inspection.saveCheckpoint(checkpoint.pending);
      };
      const saveChatCheckpoint=completion=>{
        if(!chatGateway||!compacting||!identity||!ownsCopilotTurn()||typeof completion!=="string"||!completion)return "";
        const marker=continuationStore.fingerprint("chat-checkpoint",JSON.stringify([identity.scope,completion]));
        const proof=continuationStore.conversation(owner,target.id,["chat-checkpoint:"+marker],undefined,{channel:COPILOT_CONTINUATION_CHANNEL});
        if(proof.existing&&proof.scope!==identity.scope)throw continuationError("conversation_conflict","This summary belongs to another conversation.");
        continuationStore.change(identity.scope,owner,db=>db.bindAliases(proof.aliases));
        return "\n<!--ccdx-chat:"+marker+"-->";
      };
      const reasoningEffort=converted.chat.reasoning_effort;
      const toolsAllowed=converted.originalNames.size>0&&converted.chat.tool_choice!=="none";
      const baseCopilotStreamIdleMs=compacting?streamIdleTimeoutMs:requestCopilotStreamIdleMs??streamIdleTimeoutMs;
      // Neon can return all arguments for a large tool call in one late frame.
      const copilotStreamIdleMs=!compacting&&gateway&&toolsAllowed&&target.model==="gemini-4-neon"&&!streamIdleTimeoutConfigured
        &&requestCopilotStreamIdleMs===undefined&&streamIdleTimeoutMs===RUNTIME_DEFAULTS.streamIdleTimeoutMs
        ?NEON_TOOL_STREAM_IDLE_MS:baseCopilotStreamIdleMs;
      markRequestObservation({usage_state:"pending",context_window_tokens:target.maxTokens,
        max_output_tokens_requested:request.generationConfig?.maxOutputTokens,
        max_output_tokens_sent:converted.chat.max_completion_tokens??converted.chat.max_tokens,
        routing_reason:bound?"conversation_model":target.model==="gemini-4-carbon"&&target.effort==="low"?"background_default":"background_available"});
      phase="privacy";
      session=privacy?.prepareSession?await privacy.prepareSession(converted.chat,{protocol:"chat",client:"gemini",signal:abort.signal,onPrivacyWarmCancel}):passthrough(converted.chat);
      let dispatchStarted=false;
      const callOptions={signal:abort.signal,sourceBodyManaged:true,observeBodyWrite:true,retryOptions:{retries:2,requireUnsent:true,
        ...(stream&&!compacting&&copilotStreamIdleMs>Math.min(streamIdleTimeoutMs,RUNTIME_DEFAULTS.streamIdleTimeoutMs)?{windowsRequestTimeoutMs:Math.max(copilotStreamIdleMs,requestCopilotTimeoutMs??upstreamTimeoutMs)}:{})},
        ...(compacting?{}:{onBodySent:releaseInput}),
        onUpstreamStart:()=>bindAndDispatch("github",profile,()=>{
          abort.signal.throwIfAborted();
          if(verifiedProfile&&sourceProfile&&sourceProfile("github")!==verifiedProfile||inspection&&!ownsCopilotTurn())
            throw httpError("The Copilot account changed during Antigravity continuation",409);
          if(continued?.begin&&!dispatchStarted){
            if(!ownsCopilotTurn())throw httpError("The Copilot account changed during Antigravity continuation",409);
            if(continued.begin(converted.chat,claim,{atDispatch:true,requestId:currentRequestContext()?.requestId}))counts.gateway_tool_idless_batches++;
            dispatchStarted=true;
          }
          if(reconnectKey)handoff.dispatched();
          counts.copilot_generation++;
          abort.setTimeout(requestCopilotTimeoutMs??upstreamTimeoutMs,"upstream_timeout");
          markRequestObservation({reasoning_effort_sent:reasoningEffort});
        },agent?bindingIds:undefined)};
      phase="upstream";
      abort.signal.throwIfAborted();
      if(continued?.begin&&!ownsCopilotTurn())throw httpError("The Copilot account changed during Antigravity continuation",409);
      if(reconnectKey&&!handoff.start(gateway.launch,reconnectKey,{...reconnectIdentity,turn:continued?.turn}))
        throw antigravityReconnectBusy(reconnect.find(gateway.launch,reconnectKey)?.requestId??reconnect.predecessor(gateway.launch,reconnectIdentity)?.requestId);
      if(!continued?.begin&&claim?.())counts.gateway_tool_idless_batches++;
      const upstream=compacting&&compaction?await compaction.run({body:session.body,protocol:"chat",scope:JSON.stringify(["gemini","github",compactionProfile()]),source:"github",client:"gemini",
        inputLimit:target.maxTokens,outputAllowance:session.body.max_completion_tokens||session.body.max_tokens||0,native:chatCompletions,options:callOptions,
        summarize:compactionSummarizer(session.body,"chat",client.chatCompletions,{requireChatDone:true}),onActivity:()=>abort.setTimeout(streamIdleTimeoutMs,"compaction_idle_timeout")}):await chatCompletions(session.body,callOptions);
      copilotResponseHeaders=upstream.headers;
      releaseInput();
      markUpstreamHeaders(upstream.status);
      if(reconnectKey)abort.clearTimeout();
      if(!upstream.ok)await cancelSourceResponse(upstream).catch(()=>{});
      const sourceRejected=isAntigravitySourceRejection(upstream.status);
      if(continued){
        try{
          if(sourceRejected)continued.rejected?.(upstream.status,rejectionRetryAt(upstream));
          else if(reconnectKey&&stream&&!upstream.ok)continued.headersReceived?.();
        }catch(error){
          await cancelSourceResponse(upstream).catch(()=>{});
          throw error;
        }
      }
      // Successful JSON has no downstream headers to deliver yet. Read the
      // bounded body while its flight stays attachable, then deliver once.
      const handoffAtHeaders=reconnectKey&&(stream||!upstream.ok);
      if(handoffAtHeaders&&!await handoff.deliver(abort.signal,upstream.ok)){
        await cancelSourceResponse(upstream).catch(()=>{});
        if(upstream.ok)continued?.headersReceived?.({replyNotDelivered:true});
        throw httpError("The Antigravity reply delivery window ended",499);
      }
      if(handoffAtHeaders&&(sourceProfile?.("github")!==gatewayProfile||!ownsCopilotTurn())){
        await cancelSourceResponse(upstream).catch(()=>{});
        throw httpError("The Copilot account changed during Antigravity continuation",409);
      }
      if(reconnectKey&&stream&&upstream.ok)try{continued?.headersReceived?.();}catch(error){
        await cancelSourceResponse(upstream).catch(()=>{});
        throw error;
      }
      applicationEvidence?.accept(req,"antigravity","inference");
      if(!upstream.ok){
        const status=upstream.status,headers=upstreamRejectionHeaders(status,upstream.headers);
        markResponseErrorOrigin("upstream_http");
        abort.signal.throwIfAborted();counts.failed++;outcome="failed";recordTerminal(outcome,{origin:"upstream_http"});
        const code=continued?.recoveryCode?.();
        sendUpstreamError(res,{status,headers},JSON.stringify({error:"Copilot generation was refused (HTTP "+status+")"+(code?". CCDX recovery "+code:"")}));
        try{continued?.rejectionDelivered?.();}catch{/* The recorded refusal remains available to a retry. */}
        return;
      }
      abort.setTimeout(stream?copilotStreamIdleMs:upstreamTimeoutMs,stream?"stream_idle_timeout":"upstream_timeout");
      if(reconnectKey)recordDeliveryLoss=()=>continued?.deliveryLost?.();
      if(!stream){
        const data=JSON.parse(await readBoundedResponseText(upstream,{maxBytes:MAX_REPLY,signal:abort.signal,label:"Copilot response"}));
        const usage=mergeChatUsage(null,data.usage);captureUsage(data,usage);
        const result=chatToAntigravity(data,converted.originalNames,usage);
        const restored=session.restoreValue(result);
        const choice=data.choices[0];
        const parts=restored.candidates[0].content.parts;
        const calls=parts.flatMap(part=>part.functionCall?[part.functionCall]:[]);
        const opaque=choice.finish_reason==="tool_calls"&&calls.length&&Array.isArray(choice.message.tool_calls)
          ?{value:choice.message.reasoning_opaque,ids:choice.message.tool_calls.map(call=>call.id),model:target.model}:undefined;
        if(reconnectKey&&!await handoff.deliver(abort.signal))throw httpError("The Antigravity reply delivery window ended",499);
        const first=finishContinuation(calls,opaque,gateway&&!chatGateway&&hasRepeatedToolName(calls));
        if(first){
          restored.candidates[0].content.parts=parts.filter(part=>!part.functionCall||part.functionCall.id===first.id);
        }
        outcome=result.candidates[0].finishReason==="STOP"?"completed":"incomplete";recordTerminal(outcome,geminiTerminalDetails(result.candidates[0].finishReason,{hasToolCalls:calls.length>0,origin:"chat_completion"}));
        if(checkpoint?.pending&&outcome==="completed")parts.push({text:savePendingCheckpoint()});
        markToolActivity(restored,"gemini");
        const chatReply=chatGateway&&session.restoreValue(data);
        if(chatReply&&choice.finish_reason==="stop"&&compacting&&typeof chatReply.choices[0].message.content==="string")
          chatReply.choices[0].message.content+=saveChatCheckpoint(chatReply.choices[0].message.content)+(checkpoint?.pending?savePendingCheckpoint():"");
        if(chatReply&&calls.length)chatReply.choices[0].message.tool_calls=nativeChatReply(chatReply.id,target.id,calls,null).choices[0].delta.tool_calls
          .map(({index,...call})=>call);
        const response=JSON.stringify(chatGateway?{...chatReply,model:target.id}:generationReply(restored));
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
      const refusal=session.count&&chatGateway?createPrivacyTextFragments(session):null;
      const reasoningFragments=session.count&&chatGateway?new Map():null;
      const reasoningRestorer=field=>{
        let restorer=reasoningFragments.get(field);
        if(!restorer){restorer=createPrivacyTextFragments(session);reasoningFragments.set(field,restorer);}
        return restorer;
      };
      const headers={"Content-Type":"text/event-stream","Cache-Control":"no-cache"};
      interruptedGatewayStream=Boolean(gateway);
      res.writeHead(200,headers);
      if(reconnectKey)handoff.saveHeaders(200,headers);
      res.flushHeaders();
      markAntigravityProgress("downstream_headers");
      keepalive=createSseKeepalive({res,signal:abort.signal,intervalMs:keepaliveIntervalMs,frame:"\n\n"});
      phase="upstream_event";
      let deliveredContent=false, receivedBytes=false, outputStarted=false, sawStreamToolCall=false;
      const startOutput=async()=>{
        if(!await handoff.deliver(abort.signal))return false;
        outputStarted=true;
        return true;
      };
      const emit=async chunk=>{
        const candidate=chunk.response?.candidates?.[0];
        const wire="data: "+JSON.stringify(gateway?chunk.response:chunk)+"\n\n";
        if(reconnectKey&&!outputStarted){
          if(!carriesGeminiState(candidate)){
            await writeInformationalFrame(handoff,wire,keepalive,abort.signal);
            return true;
          }
          if(!await startOutput())return false;
        }
        keepalive.activity();
        const writing=writeOrDrain(res,wire,{signal:abort.signal});
        const written=await writing;
        if(written&&candidate?.finishReason)deliveredStreamOutput=true;
        if(written&&!deliveredContent&&candidate?.content?.parts?.some(part=>part.functionCall||!part.thought&&part.text)){
          deliveredContent=true;deliveredChatContent=true;deliveredStreamOutput=true;markFirstOutput("delta");markAntigravityProgress("downstream_first_content");
        }
        return written;
      };
      const gatewayToolChunks=[];
      const chatFrames=[];
      let gatewayTerminal,chatFinish,chatId,summaryText="";
      for await(const chunk of chatStreamToAntigravity(upstream,converted.originalNames,{
        toolsAllowed,
        onChunk:()=>{
          if(!receivedBytes){receivedBytes=true;markAntigravityProgress("upstream_first_bytes");}
          markUpstreamActivity();
        },onProgress:()=>abort.setTimeout(copilotStreamIdleMs,"stream_idle_timeout"),
        ...(chatGateway?{onFinish:value=>{chatFinish=value;},onFrame:value=>{
          chatId ||= typeof value.id==="string"?value.id:undefined;
          if(usageEvent&&value.usage&&value.choices?.length===0)return;
          const choice=value.choices?.[0];
          const delta=choice?.delta;
          const hasText=Boolean((typeof delta?.content==="string"?delta.content:Array.isArray(delta?.content)&&delta.content.length)
            ||delta?.refusal||delta?.reasoning_content||delta?.reasoning_text||delta?.reasoning);
          if(delta?.tool_calls?.length&&!hasText)return;
          if(value.choices?.length===0&&!value.usage)return;
          if(choice&&!hasText&&!value.usage&&!choice.finish_reason&&!delta?.role)return;
          if(hasText||value.usage||chatFrames.length<16)chatFrames.push(value);
        }}:{}),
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
          if(part.functionCall){
            sawStreamToolCall=true;
            if(!gateway&&!continued)markFirstOutput("delta");
            if(!chatGateway){
              const tail=text.finish();
              if(tail&&!await emit({response:{candidates:[{index:0,content:{role:"model",parts:[{text:tail}]}}]}}))throw httpError("Antigravity client disconnected",499);
            }
            Object.assign(part,session.restoreToolValue(part));
            if((scope||continued||gateway)&&(!emittedCalls||emittedCalls.length<=256))(emittedCalls||=[]).push(part.functionCall);
          }
          else if(!chatGateway&&typeof part.text==="string"&&!part.thought){
            part.text=text.push(part.text);
            if(part.text)markFirstOutput("delta");
          }
        }
        if(chatGateway){
          for(const frame of chatFrames.splice(0)){
            keepalive.activity();
            const restored=restoreChatGatewayFrame(frame,{text,refusal,reasoningFragments,reasoningRestorer,session});
            if(compacting&&summaryText.length<1024*1024){
              const deltaContent=restored.choices?.[0]?.delta?.content;
              if(typeof deltaContent==="string")summaryText+=deltaContent;
              else if(Array.isArray(deltaContent))for(const part of deltaContent)if(part?.type==="text"&&typeof part.text==="string")summaryText+=part.text;
            }
            const hasContent=restored.choices?.some(({delta})=>{
              const content=delta?.content;
              return delta?.refusal||(Array.isArray(content)
                ?content.some(part=>part?.type==="text"?Boolean(part.text):Boolean(part))
                :Boolean(content));
            });
            const wire="data: "+JSON.stringify({...restored,model:target.id})+"\n\n";
            if(reconnectKey&&!outputStarted){
              if(!hasContent){await writeInformationalFrame(handoff,wire,keepalive,abort.signal);continue}
              if(!await startOutput())throw httpError("Antigravity client disconnected",499);
            }
            if(!await writeOrDrain(res,wire,{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
            if(hasContent){deliveredChatContent=true;deliveredStreamOutput=true;markFirstOutput("delta");}
          }
          if(candidate?.finishReason){
            if(reconnectKey&&!outputStarted&&!await startOutput())throw httpError("Antigravity client disconnected",499);
            const calls=emittedCalls||[];
            finishContinuation(calls,opaque,false);
            outcome=candidate.finishReason==="STOP"?"completed":"incomplete";
            if(commitBinding)await confirmBinding(copilotStreamIdleMs);
            const id=chatId??"chatcmpl-"+randomUUID();
            let tail=text.finish();
            if(chatFinish==="stop"&&compacting)tail+=saveChatCheckpoint(summaryText+tail)+(checkpoint?.pending?savePendingCheckpoint():"");
            const refusalTail=refusal?.finish();
            const reasoningTails=reasoningFragments?[...reasoningFragments].map(([field,restorer])=>[field,restorer.finish()]).filter(([,value])=>value):[];
            if(tail||refusalTail||reasoningTails.length){
              const frame=nativeChatReply(id,target.id,[],null);
              if(tail)frame.choices[0].delta.content=tail;
              if(refusalTail)frame.choices[0].delta.refusal=refusalTail;
              for(const [field,value] of reasoningTails)frame.choices[0].delta[field]=value;
              if(!await writeOrDrain(res,"data: "+JSON.stringify(frame)+"\n\n",{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
              if(tail||refusalTail){deliveredChatContent=true;deliveredStreamOutput=true;markFirstOutput("delta");}
            }
            if(calls.length){
              markToolActivity({candidates:[{content:{parts:calls.map(functionCall=>({functionCall}))}}]},"gemini");
              markFirstOutput("delta");
              if(!await writeOrDrain(res,"data: "+JSON.stringify(nativeChatReply(id,target.id,calls,null))+"\n\n",{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
              deliveredStreamOutput=true;
            }
            const terminal=nativeChatReply(id,target.id,[],chatFinish);
            const usage=usageEvent?.usage?"data: "+JSON.stringify({...terminal,choices:[],usage:usageEvent.usage})+"\n\n":"";
            if(!await writeOrDrain(res,"data: "+JSON.stringify(terminal)+"\n\n"+usage+"data: [DONE]\n\n",{signal:abort.signal}))throw httpError("Antigravity client disconnected",499);
            deliveredStreamOutput=true;
            recordTerminal(outcome,geminiTerminalDetails(candidate.finishReason,{hasToolCalls:calls.length>0,origin:"chat_completion"}));
          }
          continue;
        }
        if((gateway||continued)&&candidate?.content?.parts?.some(part=>part.functionCall)){gatewayToolChunks.push(chunk);continue}
        if(candidate?.finishReason){
          const tail=text.finish();
          if(tail&&!await emit({response:{candidates:[{index:0,content:{role:"model",parts:[{text:tail}]}}]}}))throw httpError("Antigravity client disconnected",499);
          if(gatewayToolChunks.length){gatewayTerminal=chunk;continue}
          if(reconnectKey&&!outputStarted&&!await startOutput())throw httpError("Antigravity client disconnected",499);
          finishContinuation([],undefined,false);
          if(checkpoint?.pending&&candidate.finishReason==="STOP"
            &&!await emit({response:{candidates:[{index:0,content:{role:"model",parts:[{text:savePendingCheckpoint()}]}}]}}))
            throw httpError("Antigravity client disconnected",499);
          outcome=candidate.finishReason==="STOP"?"completed":"incomplete";
        }
        if(candidate?.finishReason&&commitBinding)await confirmBinding(copilotStreamIdleMs);
        markToolActivity(chunk,"gemini");
        if(!await emit(chunk))throw httpError("Antigravity client disconnected",499);
        if(candidate?.finishReason)recordTerminal(outcome,geminiTerminalDetails(candidate.finishReason,{hasToolCalls:sawStreamToolCall,origin:"chat_completion"}));
      }
      if(gatewayTerminal){
        // A detached flight may finish while the new listener is still
        // waiting for its App. Bind the recipient before staging its tools.
        if(reconnectKey&&!outputStarted&&!await startOutput())throw httpError("Antigravity client disconnected",499);
        // An unscoped turn that sent no reply can still report why no tools
        // were issued. After text delivery, a clean EOF can look like success.
        if(continuation&&!batchScope&&!deliveredContent)interruptedGatewayStream=false;
        const serial=Boolean(gateway)&&hasRepeatedToolName(emittedCalls);
        finishContinuation(emittedCalls,opaque,serial);
        if(serial)gatewayToolChunks.length=1;
        const terminal=gatewayTerminal.response.candidates[0].finishReason;
        outcome=terminal==="STOP"?"completed":"incomplete";
        if(!continued&&scope&&outcome==="completed"&&!abort.signal.aborted)opaqueReasoning.remember(scope,emittedCalls,opaque);
        if(commitBinding)await confirmBinding(copilotStreamIdleMs);
        markFirstOutput("delta");
        for(const chunk of [...gatewayToolChunks,gatewayTerminal]){
          markToolActivity(chunk,"gemini");
          if(!await emit(chunk))throw httpError("Antigravity client disconnected",499);
        }
        recordTerminal(outcome,geminiTerminalDetails(terminal,{hasToolCalls:true,origin:"chat_completion"}));
      }else if(!continued&&scope&&emittedCalls&&outcome==="completed"&&!abort.signal.aborted)opaqueReasoning.remember(scope,emittedCalls,opaque);
      res.end();
    }catch(error){
      keepalive?.stop();
      if(upstreamProvenNotSent(error)){
        try{continued?.notSent?.();}catch{/* Retain the prior replay fence if storage is unavailable. */}
      }
      if(error.code==="ccdx_antigravity_upstream_finish_error"&&!deliveredChatContent&&!abort.signal.aborted){
        try{continued?.generationFailed?.();}catch{/* Leave the outcome unknown if the ledger cannot be updated. */}
      }
      if(error.reconnectRequestId)markRequestObservation({reconnect_request_id:error.reconnectRequestId});
      if(handoff){
        handoff.clearSavedHeaders();
        await handoff.deliver(abort.signal);
      }
      const zeroOutputTimeout=!deliveredStreamOutput&&error.code!=="ccdx_antigravity_upstream_finish_error"
        &&["stream_idle_timeout","upstream_timeout"].includes(abort.reason);
      if(recordDeliveryLoss&&(error.statusCode===499||["client_closed","client_aborted"].includes(abort.reason)||zeroOutputTimeout)){
        try{recordDeliveryLoss();}catch{/* Preserve the original transport error and the prior replay fence. */}
      }
      if(abort.reason)error=Object.assign(httpError(error.message,abortErrorStatusCode(abort.reason)),{code:abort.reason});
      else if(phase==="admission")error=Object.assign(httpError(error.message,error.statusCode||503),{code:"ccdx_request_admission_unavailable"});
      counts.failed++;
      const cancelled=abort.signal.aborted&&["client_closed","client_aborted"].includes(abort.reason);
      if(cancelled)markRequestObservation({delivery_cancelled:1});
      if(!cancelled||!["completed","incomplete"].includes(outcome))outcome=cancelled?"cancelled":"failed";
      const origin=outcome==="cancelled"?"client_disconnect":currentRequestContext()?.errorOrigin||(abort.reason||phase==="admission"?"transport":["privacy","source_admission","upstream_http","upstream_event"].includes(error.origin)?error.origin:error.statusCode<500?"client_validation":phase==="upstream_event"?"upstream_event":"transport");
      markResponseErrorOrigin(origin);recordTerminal(outcome,{origin});
      const sourceHeaders=origin==="upstream_event"?copilotResponseHeaders:undefined;
      if((res.headersSent||sourceHeaders)&&outcome==="failed")currentRequestContext()?.onHttpError?.({
        code:error.code||(origin==="upstream_event"?"ccdx_antigravity_stream_failed":undefined),origin,model_error:interruptedGatewayStream||origin==="upstream_event"||Boolean(abort.reason),
        ...(sourceHeaders?{headers:sourceHeaders}:{}),
      });
      const waitingToolRecovery=recoverableToolErrors.has(error.code)?continued?.waitingRecoveryCode:null;
      if(waitingToolRecovery||error.code==="ccdx_antigravity_continuation_outcome_unknown"&&continued?.waitingRecoveryCode)
        try{continued?.markToolRecoveryNeeded?.();}catch{/* Keep existing waiting turn if storage is unavailable. */}
      const recoveryCode=continued?.recoveryCode?.()||waitingToolRecovery;
      if(recoveryCode)error.message+=". CCDX recovery "+recoveryCode+": run ccdx app antigravity recover --id "+recoveryCode+", then send a new message in the original conversation.";
      if(res.headersSent&&!res.writableEnded&&!res.destroyed){
        // The standalone App can treat a normally ended HTTP 200 response
        // as success even when its last SSE event reports a failure.
        if(interruptedGatewayStream&&outcome==="failed")failedStreamResponse=handoff?.recipient??physicalResponse;
        else res.end("data: "+JSON.stringify({error:{code:error.statusCode||502,message:error.message}})+"\n\n");
      }
      else{
        detachedStatusCode=error.statusCode||502;
        const noRetry=error.noRetry===true||typeof error.code==="string"&&(terminalContinuationErrors.has(error.code)||error.code.startsWith("ccdx_compaction_"));
        sendJsonError(res,error,detachedStatusCode,{noRetry});
      }
    }finally{
      const detached=Boolean(handoff&&!handoff.recipient);
      try{continued?.end?.()}catch{/* A durable sent marker still prevents another dispatch. */}
      keepalive?.stop();
      releaseInput();releaseControl?.();session?.release();abort.cleanup();handoff?.close();active--;
      // Make the transport failure visible only after settling the replay fence.
      failedStreamResponse?.destroy();
      if(usageEvent){
        const record=buildResponsesUsageRecord({surface:"antigravity",mode:usageMode,model:usageModel,
          response:{id:usageEvent.id,model:usageEvent.model||usageModel,usage:normalizeChatUsage(usageEvent.usage,{cacheIncluded:usageProvider!=="github"})},
          event:{copilot_usage:usageEvent.copilot_usage}});
        if(record){
          markRequestObservation({input_tokens:record.usage?.input_tokens,cached_input_tokens:record.usage?.cached_input_tokens,output_tokens:record.usage?.output_tokens});
          const context=currentRequestContext();
          recordUsageFn({...record,provider:usageProvider,client:"gemini",request_id:context?.requestId,requested_model:context?.requestedModel,
            outcome:outcome||"unknown",...(outcome!=="completed"||abort.signal.aborted?{partial:true}:{})});
        }
      }
      if(detached){
        currentRequestContext()?.finishDetachedResponse?.({
          statusCode:outcome==="cancelled"?0:detachedStatusCode,
          aborted:outcome==="cancelled",
        });
      }
    }
  };
  handler.replaceGatewayLaunch=(previous,next)=>{
    toolBatches.replaceLaunch(previous,next);reconnect.replaceLaunch(previous,next);
  };
  handler.continuation=continuation;
  handler.snapshot=(config)=>{
    const queue=acquireControl.diagnostics();
    return {enabled:enabled(config),observed:observedAt!==null,observed_at:observedAt===null?null:new Date(observedAt).toISOString(),catalog_models:catalogModels,catalog_omitted:catalogOmitted,catalog_group_count:catalogGroupCount,
      catalog_default_supported:catalogDefaultSupported,catalog_default_model:catalogDefaultModel,active,...counts,
      short_control_queue:{active:queue.activeRequests,waiting:queue.queued,queued_total:queue.queuedTotal,rejected:queue.rejected,timed_out:queue.timedOut,wait_ms_max:queue.waitMsMax}};
  };
  return handler;
}
