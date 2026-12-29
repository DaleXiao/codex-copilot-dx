import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createHash} from "node:crypto";
import {createAntigravityHandler} from "./antigravity-handler.mjs";
import {createAntigravityContinuationStore} from "./antigravity-continuation-store.mjs";
import {nativeImageRequest, checkedImage, IMAGE_MAX_BYTES} from "./native-images.mjs";
import {imageModelCatalog, imageModelSelection} from "./image-models.mjs";
import {cancelSourceResponse} from "./source-response.mjs";
import {createCopilotWeb} from "./copilot-web.mjs";
import {hasManagedAntigravityGateway,inspectGeminiApp,planGeminiAppLaunch} from "./gemini-app.mjs";
import {launchWindowsAntigravity} from "./windows-antigravity-app.mjs";
import {readUserSettings,userSettingsPath} from "./user-settings.mjs";
import {accessError,createAccessSettingsReader} from "./access-settings.mjs";
import {readClientGatewayKeys} from "./client-gateway-keys.mjs";
import {createConversationSourceGuard} from "./conversation-source-guard.mjs";
import {readSavedGithubToken,readGithubTokenMetadata} from "./auth-credentials.mjs";
import {githubTokenFingerprint} from "./github-identity.mjs";
import {atomicWriteFileIfChangedSync} from "./atomic-file.mjs";
import {withFileLockSync} from "./lock.mjs";
import {httpError} from "./http-errors.mjs";
import {boundedDiagnosticText} from "./diagnostic-text.mjs";
import {sendJsonError, readBoundedResponseText} from "./http-transport.mjs";
import {markResponseErrorOrigin,markResponseTerminal} from "./stream-performance.mjs";
import {ANTIGRAVITY_GATEWAY_PREFIX,antigravityGatewayRoute,startAntigravityGateway,validateAntigravityGatewayHandoff} from "./antigravity-gateway.mjs";
import {createAntigravityBindings, validModel} from "./antigravity-bindings.mjs";
import {antigravityCascadeId} from "./antigravity-tool-batches.mjs";
import {antigravityCatalogKeys, readAntigravityCatalogChoices, writeAntigravityCatalogChoice,
  sameAntigravityCatalogChoice, createAntigravityCatalogIdentifiers, antigravityCatalogIdentifiersPath,
  inspectAntigravityCatalogIdentifiers} from "./antigravity-catalog-state.mjs";
import {parseTimerMs,RUNTIME_DEFAULTS} from "./runtime-config.mjs";
import {compactionWindowLimits, effectiveInputTokenLimit} from "./model-capabilities.mjs";
import {antigravityCopilotModels,antigravityGroupingClient,groupAntigravityModels,planAntigravityGatewayMenu,ANTIGRAVITY_MODEL_PREFIX,ANTIGRAVITY_NATIVE_PREFIX} from "./antigravity-models.mjs";

const execute=promisify(execFile),key="gemini_antigravity_enabled";

export function createAntigravityImages({ client, models, privacy } = {}) {
  return async (request, { signal } = {}) => {
    const parts = (request?.contents || []).flatMap(item => item.parts || []);
    const text = [];
    const images = [];
    for (const part of parts) {
      if (typeof part.text === "string") text.push(part.text);
      else if (part.inlineData && /^image\//.test(part.inlineData.mimeType || "")) {
        images.push({ image_url: "data:" + part.inlineData.mimeType + ";base64," + part.inlineData.data });
      } else {
        throw httpError("Unsupported Antigravity image input", 400);
      }
    }
    const available = imageModelCatalog(models());
    const selected = imageModelSelection(available).selected_model;
    if (!selected) throw httpError("No Copilot image model is available", 503);
    const operation = images.length ? "edits" : "generations";
    if (images.length && !available.find(model => model.id === selected)?.editing) {
      throw httpError("The Copilot image model does not support editing", 400);
    }
    const body = await nativeImageRequest(
      { model: selected, prompt: text.join("\n"), ...(images.length ? { images } : {}), n: 1 },
      operation,
      selected,
    );
    const session = privacy?.prepareSession
      ? await privacy.prepareSession({ input: body.prompt }, { protocol: "responses", client: "gemini", signal })
      : null;
    try {
      const response = await client.images(
        operation,
        { ...body, prompt: session?.body.input || body.prompt },
        { signal, sourceBodyManaged: true },
      );
      if (!response.ok) {
        await cancelSourceResponse(response).catch(() => {});
        throw httpError("Copilot image generation was refused (HTTP " + response.status + ")", response.status);
      }
      const value = JSON.parse(await readBoundedResponseText(response, { maxBytes: 48 * 1024 * 1024, signal, label: "Copilot image" }));
      if (!Array.isArray(value.data) || value.data.length !== 1) throw httpError("Invalid Copilot image response", 502);
      const data = value.data[0].b64_json;
      const mimeType = await checkedImage(data, IMAGE_MAX_BYTES);
      return { candidates: [{ index: 0, content: { role: "model", parts: [{ inlineData: { mimeType, data } }] }, finishReason: "STOP" }] };
    } finally {
      session?.release();
    }
  };
}
const { models:modelKey, defaultModel:defaultKey, pending:pendingKey, seed:seedKey }=antigravityCatalogKeys;
const initialDefaultModel=ANTIGRAVITY_MODEL_PREFIX+"gemini-4-carbon-high";
const timeoutKey="gemini_antigravity_copilot_timeout_seconds";
const streamIdleTimeoutKey="gemini_antigravity_copilot_stream_idle_timeout_seconds";
const launchModeKey="gemini_antigravity_launch_mode";
const validLaunchMode=value=>["google","gateway","gateway_chat"].includes(value);
const validTimeout=value=>Number.isSafeInteger(value)&&value>=1&&value<=600;
const validAlias=id=>typeof id==="string"&&/^ccdx-copilot-[a-z0-9._-]{1,140}$/.test(id);
const gatewayNativeAlias=row=>ANTIGRAVITY_NATIVE_PREFIX+createHash("sha256").update(JSON.stringify([row.source,row.model])).digest("hex").slice(0,32);

export function createAntigravityRuntime({client,models=()=>[],refreshModels,privacy,home=os.homedir(),env=process.env,platform=process.platform,inspect=inspectGeminiApp,
  exec=execute,launchWindows=launchWindowsAntigravity,searchFn,imageFn,guardSource,googleFetch,acquireRequest,applicationControl,readToken=()=>readSavedGithubToken(home),
  upstreamTimeoutMs=180000,copilotTimeoutMs,streamIdleTimeoutMs,streamIdleTimeoutConfigured=false,nativeSources=()=>[],getSource=()=>null,handleGatewayRequest,startGateway=startAntigravityGateway,...timeouts}={}) {
  const options={home,env},guard=createConversationSourceGuard(options),access=createAccessSettingsReader(options);
  const continuationStore=createAntigravityContinuationStore(options);
  const catalogIdentifiers=createAntigravityCatalogIdentifiers(options);
  const web=searchFn?null:createCopilotWeb({client,readToken});
  let app={status:"unknown"},route=null,lastOperation=null,gateway,gatewayRevision,gatewayDiscoversCatalog=false,stagedGateway=null;
  const bindings=createAntigravityBindings(options,guard);
  const settingsFile=userSettingsPath(options);
  let settingsVersion, settingsSnapshot;
  const identifiersFile=antigravityCatalogIdentifiersPath(options);
  let identifiersVersion, identifiersSnapshot;
  const catalogSlots=()=>{
    let version=null;
    try {
      const stat=fs.statSync(identifiersFile,{bigint:true});
      if(stat.isFile())version=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
    } catch (error) {
      if(error.code!=="ENOENT")version=undefined;
    }
    if(version!==undefined&&identifiersVersion===version&&identifiersSnapshot)return identifiersSnapshot;
    const state=inspectAntigravityCatalogIdentifiers(options);
    identifiersVersion=version;identifiersSnapshot=state;
    return state;
  };
  const settings=()=>{
    let version;
    try {
      const stat=fs.statSync(settingsFile,{bigint:true});
      if(stat.isFile())version=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
    } catch { /* The strict reader still decides whether the current file is usable. */ }
    if(version!==undefined&&settingsVersion===version)return settingsSnapshot;
    const saved=readUserSettings({...options,strict:true});
    if(saved[key]!==undefined&&typeof saved[key]!=="boolean")throw httpError("Invalid Gemini integration setting",409);
    const {active,staged,prior}=readAntigravityCatalogChoices(saved);
    const snapshot={configured:Object.hasOwn(saved,key),enabled:saved[key]===true,...active,pending_catalog:staged,catalog_seed:prior,
      copilot_timeout_seconds:validTimeout(saved[timeoutKey])?saved[timeoutKey]:null,
      copilot_stream_idle_timeout_seconds:validTimeout(saved[streamIdleTimeoutKey])?saved[streamIdleTimeoutKey]:null,
      launch_preference:validLaunchMode(saved[launchModeKey])?saved[launchModeKey]:null};
    settingsVersion=version;settingsSnapshot=snapshot;
    return snapshot;
  };
  const defaultCopilotTimeoutMs=parseTimerMs(env.CCDX_UPSTREAM_TIMEOUT_MS,180000);
  const effectiveCopilotTimeoutMs=saved=>copilotTimeoutMs??(saved.copilot_timeout_seconds===null?defaultCopilotTimeoutMs:saved.copilot_timeout_seconds*1000);
  const envStreamIdleTimeoutMs=parseTimerMs(env.CCDX_STREAM_IDLE_TIMEOUT_MS,0)||undefined;
  const effectiveStreamIdleConfigured=streamIdleTimeoutConfigured===true||envStreamIdleTimeoutMs!==undefined;
  const lockedCopilotStreamIdleTimeoutMs=effectiveStreamIdleConfigured?(streamIdleTimeoutMs??envStreamIdleTimeoutMs??RUNTIME_DEFAULTS.streamIdleTimeoutMs):undefined;
  const defaultCopilotStreamIdleTimeoutMs=300000;
  const effectiveCopilotStreamIdleTimeoutMs=saved=>lockedCopilotStreamIdleTimeoutMs??(saved.copilot_stream_idle_timeout_seconds===null?defaultCopilotStreamIdleTimeoutMs:saved.copilot_stream_idle_timeout_seconds*1000);
  const available=(saved=settings())=>saved.enabled&&access().providers.github?models():[];
  const nativeModels=(sourceId=settings().native_source)=>{
    if(!sourceId)return [];
    const source=nativeSources().find(item=>item.id===sourceId);
    if(!source)return [];
    return source.models.slice(0,40).map(model=>{
      const values=model.capability?.values;
      return {id:ANTIGRAVITY_NATIVE_PREFIX+source.id+"-"+model.id,model:model.id,source:source.id,
        displayName:`${model.display_name||model.id} (${source.name})`,maxTokens:effectiveInputTokenLimit(values)??undefined,
        ...compactionWindowLimits(values),
        maxOutputTokens:values?.max_output_tokens,supportsImages:values?.input_modalities?.includes("image")===true};
    });
  };
  function gatewayModels(saved=settings(),protocol=gateway?.protocol){
    const variants=antigravityCopilotModels(available(saved)).filter(row=>saved.selected_models===null||saved.selected_models.includes(row.id));
    if(protocol==="openai")return variants;
    return [...variants,...nativeModels(saved.native_source).map(row=>({...row,id:gatewayNativeAlias(row)}))];
  }
  const gatewayCatalog=(saved=settings(),limit,protocol=gateway?.protocol)=>
    planAntigravityGatewayMenu(gatewayModels(saved,protocol),saved.default_model,limit??(gatewayDiscoversCatalog||protocol==="openai"?32:Infinity));
  const catalogRevision=rows=>JSON.stringify(rows.map(row=>[row.id,row.displayName,row.maxTokens,row.maxOutputTokens,row.supportsImages,row.effort]));
  async function prepareGateway(verified,protocol="genai"){
    const discovery=protocol==="genai"&&antigravityGroupingClient(verified?.version);
    const {menu}=gatewayCatalog(settings(),discovery||protocol==="openai"?32:Infinity,protocol);
    if(!menu.length)throw httpError(protocol==="openai"?"Select an available Copilot model before opening the Chat gateway":"Select an available Copilot or custom Gemini model before opening the gateway",409);
    readClientGatewayKeys(options);
    const listener=await startGateway({handle:handleGatewayRequest||handle,models:discovery?undefined:menu.map(row=>row.id),...(protocol==="openai"?{protocol}:{})});
    if(gateway){
      handler.replaceGatewayLaunch(gateway,listener);
      gateway.close();
    }
    gateway=listener;
    gatewayDiscoversCatalog=discovery;
    gatewayRevision=discovery?null:catalogRevision(menu);
    return gateway;
  }
  function saveLaunchPreference(mode){
    const file=userSettingsPath(options);
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    withFileLockSync(file+".lock",()=>{
      const saved=readUserSettings({...options,strict:true});
      if(saved[launchModeKey]===mode)return;
      saved[launchModeKey]=mode;
      atomicWriteFileIfChangedSync(file,JSON.stringify(saved,null,2)+"\n",{mode:0o600});
    });
  }
  const profileFor=source=>source==="github"?"codex:"+githubTokenFingerprint(readToken()||"")
    :source==="google"?"google:gemini-native":getSource(source)?.profileId?.("gemini");
  let verifiedGithubProfiles;
  function githubProfiles(){
    const token=readToken(), fingerprint=githubTokenFingerprint(token||""), transport="codex:"+fingerprint;
    if(verifiedGithubProfiles?.transport===transport)return verifiedGithubProfiles;
    const identity=token&&readGithubTokenMetadata(home,token);
    const account=identity?.id?"github-account:"+identity.id:null;
    const credential=token?"github-credential:"+fingerprint:null;
    const profiles={transport,account,credential,continuation:account||credential};
    if(account)verifiedGithubProfiles=profiles;
    return profiles;
  }
  function continuationIdentity(){
    const {account,credential,continuation:owner}=githubProfiles();
    return {owner,previousOwner:account?credential:null};
  }
  function resolveBinding(body){
    const {account,transport}=githubProfiles();
    return bindings.resolve(body,account?[account,transport]:[]);
  }
  function isCopilotOwner(owner){
    const {account,transport}=githubProfiles();
    return owner===bindings.hashProfile(account||transport)||account&&owner===bindings.hashProfile(transport);
  }
  async function sourceConflictMessage(body){
    const binding=await resolveBinding(body);
    if(!binding)return null;
    const newChat="To use a different source, start a new Antigravity conversation.";
    const model=binding.pinned;
    if(isCopilotOwner(binding.owner)){
      const saved=settings(), availableModels=antigravityCopilotModels(available(saved));
      const original=availableModels.find(row=>row.id===model);
      const label=original?boundedDiagnosticText(original.displayName,{maxChars:120,fallback:original.id}):null;
      if(label&&saved.selected_models!==null&&!saved.selected_models.includes(model))
        return `This conversation uses ${label}. In CCDX WebUI → Antigravity, select that model, save and click Sync settings. Then select it in the original conversation. ${newChat}`;
      if(label)return `This conversation uses ${label}. Select that Copilot model in the original Antigravity conversation and send a new message. ${newChat}`;
      return `This conversation uses GitHub Copilot. Select its original Copilot model in Antigravity if available. ${newChat}`;
    }
    if(binding.owner===bindings.hashProfile(profileFor("google"))){
      return `This conversation uses Google Gemini${model?` (${model})`:""}. Select the original Google model in Antigravity and send a new message. ${newChat}`;
    }
    const selected=settings().native_source, profile=selected&&profileFor(selected);
    if(profile&&binding.owner===bindings.hashProfile(profile)){
      const original=nativeModels(selected).find(row=>row.id===model);
      if(original){
        const label=boundedDiagnosticText(original.displayName,{maxChars:120,fallback:original.id});
        return `This conversation uses ${label}. Select the original model and source in Antigravity and send a new message. ${newChat}`;
      }
    }
    return null;
  }
  const sourceGuard=guardSource||(async(body,source,signal,gatewayIds,check)=>{
    const id=antigravityCascadeId(body.request?.labels);
    if(!gatewayIds?.length&&(typeof id!=="string"||!id||id.length>160))throw httpError("Antigravity request has no stable conversation identifier",400);
    const github=source==="github"?githubProfiles():null;
    const profile=github?.transport||profileFor(source);
    if(!profile)throw httpError("Antigravity source is unavailable",503);
    if(check?.expectedProfile&&profile!==check.expectedProfile)throw accessError("ccdx_conversation_source_changed",409);
    try {
      const owner=github?.account||profile,salt=readClientGatewayKeys({...options,create:false}).codex,previous=github?.account?profile:undefined;
      if(gatewayIds?.length)await guard.antigravity(owner,gatewayIds,salt,signal,previous,{...check,
        linkedProfiles:github?.account?()=>continuationStore.linkedCredentials(owner).map(credential=>
          "codex:"+credential.slice("github-credential:".length)):undefined});
      else await guard("gemini",owner,{messages:[]},{session_id:id},salt,undefined,signal,previous);
    }
    catch(error){
      if(error.code==="ccdx_conversation_source_changed"){
        const message=await sourceConflictMessage(body).catch(()=>null);
        signal?.throwIfAborted();
        if(message)error.message=error.jsonBody.error.message=message;
      }
      throw error;
    }
    return profile;
  });
  const handler=createAntigravityHandler({client,models:available,selectedModels:(saved=settings())=>saved.selected_models,
    defaultModel:(saved=settings())=>saved.default_model,enabled:(saved=settings())=>saved.configured||saved.native_source!==null,
    requestSettings:settings,privacy,shareGemini4Reasoning:env.CCDX_ANTIGRAVITY_GEMINI4_REASONING_REUSE==="1",zeroDeliveryRetries:env.CCDX_ANTIGRAVITY_ZERO_DELIVERY_RETRIES,searchFn:searchFn||web.search,continuationStore,continuationIdentity,
    bindGatewaySource:guardSource?undefined:sourceGuard,
    withCatalogIdentifiers(merge,signal){
      const saved=settings();
      if(!saved.native_source&&(!saved.enabled||saved.selected_models?.length===0))return merge(new Map());
      return catalogIdentifiers(merge,signal);
    },
    groupCapable(userAgent){
      const advertised=typeof userAgent==="string"?/\bantigravity\/hub\/(\d+(?:\.\d+){2,3})(?=\s|$|[;)])/i.exec(userAgent)?.[1]:null;
      return antigravityGroupingClient(advertised??applicationControl?.snapshot().antigravity?.version??app.version);
    },
    nativeModels:(saved=settings())=>nativeModels(saved.native_source),
    resolveNativeModel(id,saved=settings()){
      const model=nativeModels(saved.native_source).find(entry=>entry.id===id);if(!model)return null;
      const source=getSource(model.source);return source?.client?.gemini?{...model,transport:source}:null;
    },
    imageFn:imageFn||createAntigravityImages({client,models:available,privacy}),guardSource:sourceGuard,sourceProfile:profileFor,compactionProfile:()=>githubTokenFingerprint(readToken()||""),
    prepareConversationBinding(body,source,profile,startedAt){
      if(source==="github"){
        const github=githubProfiles();
        if(profile&&profile!==github.transport)return;
        return bindings.prepare(body,github.account||github.transport,startedAt);
      }
      return bindings.prepare(body,profile||profileFor(source),startedAt);
    },
    async resolveCopilotConversationModel(body){
      const binding=await resolveBinding(body);
      return binding&&isCopilotOwner(binding.owner)?binding.pinned:null;
    },
    async resolveCompactionSource(body,saved=settings()){
      const binding=await resolveBinding(body);
      if(!binding)return null;
      const {owner,pinned}=binding;
      if(owner===bindings.hashProfile(profileFor("google"))){
        const model=pinned||body.model;
        if(!validModel(model)||model.startsWith(ANTIGRAVITY_MODEL_PREFIX)||model.startsWith(ANTIGRAVITY_NATIVE_PREFIX))throw httpError("The conversation belongs to another model source",409);
        return{source:"google",model};
      }
      if(isCopilotOwner(owner)){
        const model=pinned||(validAlias(body.model)?body.model:null);
        if(!model)throw httpError("CCDX could not verify the original Copilot model for this Antigravity conversation",409);
        return {source:"github",model};
      }
      const selected=saved.native_source, profile=selected&&profileFor(selected);
      const model=profile&&owner===bindings.hashProfile(profile)&&nativeModels(selected).find(entry=>entry.id===(pinned||body.model));
      if(model)return{source:selected,model:model.id};
      throw httpError("The conversation belongs to another model source",409);
    },fetchGoogle:googleFetch,acquireRequest,upstreamTimeoutMs,...(streamIdleTimeoutMs!==undefined?{streamIdleTimeoutMs}:envStreamIdleTimeoutMs!==undefined?{streamIdleTimeoutMs:envStreamIdleTimeoutMs}:{}),
    streamIdleTimeoutConfigured:effectiveStreamIdleConfigured,...timeouts,
    antigravityPayloadOptions:{env,home,...timeouts.antigravityPayloadOptions},generationSettings(saved){
      return { selection:saved.selected_models, copilotTimeoutMs:effectiveCopilotTimeoutMs(saved),
        copilotStreamIdleTimeoutMs:effectiveCopilotStreamIdleTimeoutMs(saved),
        preferred:saved.default_model };
    }});
  function rejectGateway(res,message,status){
    const origin=status<500?"client_validation":"transport";
    markResponseErrorOrigin(origin);markResponseTerminal("failed",{origin});
    return sendJsonError(res,httpError(message,status),status);
  }
  function handle(req,res){
    const pathname=new URL(req.url,"http://localhost").pathname;
    if(!pathname.startsWith(ANTIGRAVITY_GATEWAY_PREFIX+"/"))return handler(req,res);
    if(!gateway?.owns(req))return rejectGateway(res,"Antigravity gateway authentication is required",403);
    const wire=antigravityGatewayRoute(pathname);
    if(!wire)return rejectGateway(res,"Unknown Antigravity gateway endpoint",404);
    const chat=wire.method.startsWith("chat-");
    if(chat!==(gateway.protocol==="openai")&&wire.method!=="metrics")return rejectGateway(res,"This Antigravity gateway uses a different protocol",404);
    if((wire.method==="catalog"||wire.method==="chat-catalog")&&req.method==="GET"){
      const {menu:entries}=gatewayCatalog();
      if(chat){
        const data=entries.map(row=>({id:row.id,name:row.displayName,object:"model",owned_by:"github-copilot"}));
        gateway.observe?.("catalog");res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});
        res.end(JSON.stringify({object:"list",data}));return;
      }
      const models=entries.map(row=>({name:"models/"+row.id,displayName:row.displayName.replace(/ \(Xhigh\)$/," (XHigh)"),inputTokenLimit:row.maxTokens,
        outputTokenLimit:row.maxOutputTokens,supportedGenerationMethods:["generateContent","streamGenerateContent",
          ...(row.source?["countTokens"]:[])]}));
      if(gatewayDiscoversCatalog)gatewayRevision=catalogRevision(entries);
      gateway.observe?.("catalog");
      res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify({models}));return;
    }
    if(wire.method==="metrics"&&req.method==="POST"){
      req.resume();res.writeHead(200,{"Content-Type":"application/json"});res.end("{}");return;
    }
    if((!wire.model&&wire.method!=="chat-completions")||req.method!=="POST")return rejectGateway(res,"Unsupported Antigravity gateway method",405);
    if(wire.model?.startsWith(ANTIGRAVITY_NATIVE_PREFIX)){
      const native=nativeModels().find(row=>gatewayNativeAlias(row)===wire.model);
      if(!native)return rejectGateway(res,"The selected Antigravity gateway model is unavailable",503);
      wire.model=native.id;
    }
    const listener=gateway;
    if(wire.method!=="countTokens")res.once("finish",()=>{if(res.statusCode>=200&&res.statusCode<300)listener.observe?.("inference");});
    return handler(req,res,{...wire,launch:listener});
  }
  function recoveryOwners(saved, sourceEnabled, includeNative=true){
    const copilot=saved.enabled&&sourceEnabled?continuationIdentity():null;
    const native=includeNative&&saved.native_source&&profileFor(saved.native_source);
    return [...new Set([copilot?.owner,copilot?.previousOwner,native].filter(Boolean))];
  }
  function snapshot({ includeStaleCount = false } = {}){
    const {catalog_seed,...config}=settings(),sourceEnabled=access().providers.github,activity=handler.snapshot(config);
    const sources=nativeSources(), selectedNative=sources.find(item=>item.id===config.native_source);
    const catalog=models();
    const listed=antigravityCopilotModels(catalog).map(({id,model,displayName,effort,contextWindow})=>({id,model,name:displayName,effort,context_window:contextWindow,default:id===config.default_model,selected:config.selected_models===null||config.selected_models.includes(id)}));
    const groups=groupAntigravityModels(listed,catalog);
    const expected=[...(config.enabled&&sourceEnabled?listed.filter(model=>model.selected).map(model=>model.id):[]),...nativeModels(config.native_source).map(model=>model.id)].sort();
    const omitted=new Set(activity.catalog_omitted);
    const published=expected.filter(id=>!omitted.has(id));
    const desiredDefault=published.includes(config.default_model)?config.default_model:null;
    const googleReload=config.enabled&&sourceEnabled||config.native_source?(activity.catalog_models===null?null:JSON.stringify([...activity.catalog_models].sort())!==JSON.stringify(published)
      ||activity.catalog_default_supported===true&&activity.catalog_default_model!==desiredDefault):false;
    const defaultUnavailable=config.default_model!==null&&(!desiredDefault||activity.catalog_default_supported===false);
    const current=applicationControl?.snapshot().antigravity;
    const gatewayActive=gateway?.active()===true;
    const gatewayMenu=gatewayActive?gatewayCatalog(config):null;
    const gatewayReload=gatewayMenu?(gatewayRevision===null?null:gatewayRevision!==catalogRevision(gatewayMenu.menu)):false;
    const gatewayMode=["gateway","gateway_chat"].includes(current?.launch_mode)||(!current?.launch_mode&&gatewayActive);
    const reload=gatewayMode?gatewayReload:googleReload;
    const visibleApp=current?{status:current.status,version:current.version||null,pids:current.pid?[current.pid]:[]}:app;
    let recoveries=[],staleRecoveries=0,continuationUnavailable=false;
    if(gatewayActive||config.enabled&&sourceEnabled)try{
      const owners=recoveryOwners(config,sourceEnabled,gatewayActive);
      const perOwner=owners.map(owner=>({owner,rows:handler.continuation.recoveryRows(owner)}));
      recoveries=perOwner.flatMap(({rows})=>rows).sort((a,b)=>(b.at||0)-(a.at||0)).slice(0,20);
      let truncated=false;
      for(const {owner,rows} of perOwner){
        if(rows.length>=20){
          if(includeStaleCount&&typeof handler.continuation.countStaleRecoveries==="function"){
            staleRecoveries+=handler.continuation.countStaleRecoveries(owner);
          }else{
            truncated=true;
          }
        }else{
          staleRecoveries+=rows.filter(row=>row.stale===true).length;
        }
      }
      if(truncated)staleRecoveries=null;
    }catch{continuationUnavailable=true;}
    const gatewaySources=[...(config.enabled&&sourceEnabled?["GitHub Copilot"]:[]),...(selectedNative?[selectedNative.name]:[])];
    const visibleLastOperation=lastOperation?.app&&current&&(current.inspection||0)>(lastOperation.app.inspection||0)
      ?{...lastOperation,app:current}:lastOperation;
    const slots=catalogSlots();
    const googleOmitted=expected.length-published.length;
    return {source:"gemini_antigravity",...config,recoveries,stale_recoveries:staleRecoveries,continuation_unavailable:continuationUnavailable,native_sources:sources.map(({id,name})=>({id,name})),
      copilot_timeout:{effective_ms:effectiveCopilotTimeoutMs(config),default_ms:defaultCopilotTimeoutMs,locked:copilotTimeoutMs!==undefined},
      copilot_stream_idle_timeout:{effective_ms:effectiveCopilotStreamIdleTimeoutMs(config),default_ms:defaultCopilotStreamIdleTimeoutMs,locked:lockedCopilotStreamIdleTimeoutMs!==undefined},
      source_enabled:sourceEnabled,default_model_unavailable:defaultUnavailable,models_reload_required:reload,app:visibleApp,application:current||null,route_observed:activity.observed,
      enterprise_gateway_running:gatewayActive,gateway_models_omitted:gatewayMenu?.omitted||0,google_models_omitted:googleOmitted,
      catalog_slots:{used:slots.count,capacity:slots.capacity,valid:slots.valid,warning:slots.warning||googleOmitted>0},
      catalog_reload:{google:googleReload,gateway:gatewayReload},
      model_source:gatewayMode?(gatewaySources.length?gatewaySources.join(" + "):"Local gateway"):["Google",...gatewaySources].join(" + "),
      background_source:gatewayMode?(config.enabled&&sourceEnabled?"GitHub Copilot":selectedNative?.name||"Local gateway"):"GitHub Copilot",
      ordinary_chat_source:gatewayMode?(gatewaySources.length?`${gatewaySources.join(" + ")} (local gateway)`:"Local gateway"):"Google (unchanged)",
      compaction_source:"Observed conversation source; existing background policy when unassigned",
      models:listed,model_groups:groups,activity,last_operation:visibleLastOperation};
  }
  async function action(input={},baseUrl){
    if(input&&Object.keys(input).some(name=>!["action","accept_background_copilot","models","default_model","copilot_timeout_seconds","copilot_stream_idle_timeout_seconds","native_source","launch_mode","wire_protocol","confirmed","expected_pid","expected_started","recovery_id","include_stale_count"].includes(name)))throw httpError("Invalid Gemini operation",400);
    const operation=input.action||"status";
    const includeStaleCount=input.include_stale_count===true;
    if(input.include_stale_count!==undefined&&(typeof input.include_stale_count!=="boolean"||operation!=="summary"&&operation!=="status"))throw httpError("Invalid Gemini operation",400);
    const protocol=input.wire_protocol;
    if(protocol!==undefined&&(operation!=="gateway-open"||!["genai","openai"].includes(protocol)))throw httpError("Choose genai or openai when opening the Antigravity gateway",400);
    const timeout=input.copilot_timeout_seconds;
    const streamIdleTimeout=input.copilot_stream_idle_timeout_seconds;
    const nativeSource=input.native_source;
    if(!["status","summary","refresh","models","save-models","sync-models","enable","disable","open","preview","standalone-open","gateway-open","web-open","web-restart","recover","dismiss-recovery","dismiss-stale-recoveries"].includes(operation))throw httpError("Unknown Gemini operation",400);
    if(input.recovery_id!==undefined&&operation!=="recover"&&operation!=="dismiss-recovery")throw httpError("Recovery requires the recover or dismiss-recovery operation",400);
    if(operation==="recover"||operation==="dismiss-recovery"){
      if(input.confirmed!==true||typeof input.recovery_id!=="string"||!(/^[a-f0-9]{64}$/.test(input.recovery_id)))throw httpError("Provide one full recovery ID and confirm recovery",400);
      const owners=recoveryOwners(settings(),access().providers.github,gateway?.active()===true);
      if(!owners.length)throw httpError("Antigravity recovery is unavailable",409);
      for(const [index,owner] of owners.entries()){
        try{
          if(operation==="dismiss-recovery")handler.continuation.dismiss(owner,input.recovery_id);
          else handler.continuation.arm(owner,input.recovery_id);
          break;
        }
        catch(error){if(error.code!=="ccdx_antigravity_continuation_recovery_expired"||index===owners.length-1)throw error;}
      }
      lastOperation={action:operation,status:operation==="dismiss-recovery"?"recovery_dismissed":"recovery_ready",at:new Date().toISOString()};
      return snapshot();
    }
    if(operation==="dismiss-stale-recoveries"){
      if(input.confirmed!==true)throw httpError("Confirm dismissing stale Antigravity recoveries",400);
      const owners=recoveryOwners(settings(),access().providers.github,gateway?.active()===true);
      if(!owners.length)throw httpError("Antigravity recovery is unavailable",409);
      let dismissed=0;
      for(const owner of owners){
        dismissed+=handler.continuation.dismissStale(owner).dismissed;
      }
      lastOperation={action:operation,status:dismissed>0?"stale_recoveries_dismissed":"no_stale_recoveries",dismissed,at:new Date().toISOString()};
      return snapshot({includeStaleCount:true});
    }
    const changingModels=operation==="models"||operation==="save-models";
    if((input.models!==undefined||input.default_model!==undefined)&&!changingModels)throw httpError("Models require a model settings operation",400);
    if(nativeSource!==undefined&&(!changingModels||nativeSource!==null&&!nativeSources().some(source=>source.id===nativeSource)))throw httpError("Choose an available Gemini source",400);
    if(timeout!==undefined){
      if(!changingModels||timeout!==null&&!validTimeout(timeout))throw httpError("Choose a Copilot timeout from 1 to 600 seconds, or use the default",400);
      if(copilotTimeoutMs!==undefined)throw httpError("Copilot timeout is controlled by the startup environment",409);
    }
    if(streamIdleTimeout!==undefined){
      if(!changingModels||streamIdleTimeout!==null&&!validTimeout(streamIdleTimeout))throw httpError("Choose a Copilot stream idle timeout from 1 to 600 seconds, or use the default",400);
      if(lockedCopilotStreamIdleTimeoutMs!==undefined)throw httpError("Copilot stream idle timeout is controlled by the startup environment",409);
    }
    if(operation==="web-open"||operation==="web-restart"){
      const mode=input.launch_mode;
      if(mode!==undefined&&!validLaunchMode(mode))throw httpError("Choose a valid Antigravity launch mode",400);
      if(!applicationControl?.openAntigravityFromWeb)throw httpError("Antigravity launch is unavailable",503);
      const result=await applicationControl.openAntigravityFromWeb({operation:operation==="web-open"?"open":"restart",confirmed:input.confirmed,
        expected_pid:input.expected_pid,expected_started:input.expected_started},
      {mode,preference:settings().launch_preference,
        available:value=>gatewayModels(settings(),value==="gateway_chat"?"openai":"genai").length>0,
        prepare:(verified,value)=>prepareGateway(verified,value==="gateway_chat"?"openai":"genai")});
      if(result.status==="opened"&&mode)saveLaunchPreference(mode);
      lastOperation={action:operation,...result,at:new Date().toISOString()};
      return snapshot();
    }
    if(operation==="gateway-open"||operation==="standalone-open"){
      if(!applicationControl?.openStandaloneAntigravity)throw httpError("Standalone Antigravity launch is unavailable",503);
      const result=await applicationControl.openStandaloneAntigravity(operation==="gateway-open"?verified=>prepareGateway(verified,protocol):undefined);
      lastOperation={action:operation,...result,at:new Date().toISOString()};
      return snapshot();
    }
    if(operation==="refresh"){
      if(!refreshModels)throw httpError("Antigravity model refresh is unavailable in this service",503);
      await refreshModels();lastOperation={action:operation,status:"models_refreshed",at:new Date().toISOString()};
    }
    if(changingModels||operation==="sync-models"){
      const ids=input.models;
      if(ids!==undefined||changingModels&&timeout===undefined&&streamIdleTimeout===undefined&&nativeSource===undefined||input.default_model!==undefined){
        const known=new Set(antigravityCopilotModels(models()).map(model=>model.id));
        if(!Array.isArray(ids)||ids.length>100||new Set(ids).size!==ids.length||ids.some(id=>!known.has(id)))throw httpError("Choose available Antigravity models",400);
      }
      const file=userSettingsPath(options);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      if(input.default_model!==undefined&&input.default_model!==null&&(!validAlias(input.default_model)||!ids.includes(input.default_model)))throw httpError("Choose a selected Antigravity model as the default",400);
      withFileLockSync(file+".lock",()=>{
        const saved=readUserSettings({...options,strict:true});
        const {active,staged}=readAntigravityCatalogChoices(saved);
        if(operation==="sync-models"&&staged){
          const known=new Set(antigravityCopilotModels(models()).map(model=>model.id));
          if(staged.selected_models?.some(id=>!known.has(id))||staged.native_source&&!nativeSources().some(source=>source.id===staged.native_source))
            throw httpError("A saved Antigravity model or source is no longer available. Review the selection and save it again before syncing.",409);
          if(fs.existsSync(antigravityCatalogIdentifiersPath(options)))delete saved[seedKey];
          else saved[seedKey]??=active;
          writeAntigravityCatalogChoice(saved,staged);
        }
        if(ids!==undefined||nativeSource!==undefined){
          const choice={...(operation==="save-models"&&staged?staged:active)};
          if(ids!==undefined){
            choice.selected_models=ids;
            if(input.default_model!==undefined)choice.default_model=input.default_model;
            else if(choice.default_model&&!ids.includes(choice.default_model))choice.default_model=null;
          }
          if(nativeSource!==undefined)choice.native_source=nativeSource;
          if(operation==="save-models"&&!sameAntigravityCatalogChoice(choice,active))saved[pendingKey]=choice;
          else writeAntigravityCatalogChoice(saved,choice);
        }
        if(timeout===null)delete saved[timeoutKey];
        else if(timeout!==undefined)saved[timeoutKey]=timeout;
        if(streamIdleTimeout===null)delete saved[streamIdleTimeoutKey];
        else if(streamIdleTimeout!==undefined)saved[streamIdleTimeoutKey]=streamIdleTimeout;
        atomicWriteFileIfChangedSync(file,JSON.stringify(saved,null,2)+"\n",{mode:0o600});
      });
      lastOperation={action:operation,status:operation==="sync-models"?"models_synced":"models_saved",at:new Date().toISOString()};
    }
    if(operation==="summary"||operation==="models"&&input.models===undefined&&nativeSource===undefined)return snapshot({includeStaleCount});
    if(["enable","disable"].includes(operation)){
      if(operation==="enable"&&input.accept_background_copilot!==true)throw httpError("Antigravity background requests use GitHub Copilot; accept this scope before enabling",400);
      if(operation==="enable")readClientGatewayKeys(options);
      const file=userSettingsPath(options);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      withFileLockSync(file+".lock",()=>{
        const saved=readUserSettings({...options,strict:true});
        if(operation==="enable"&&![key,modelKey,defaultKey].some(name=>Object.hasOwn(saved,name))
          &&access().providers.github&&antigravityCopilotModels(models()).some(model=>model.id===initialDefaultModel))
          saved[defaultKey]=initialDefaultModel;
        saved[key]=operation==="enable";
        atomicWriteFileIfChangedSync(file,JSON.stringify(saved,null,2)+"\n",{mode:0o600});
      });
      lastOperation=null;
    }
    if(applicationControl){
      if(operation==="open"){
        const result=await applicationControl.action({id:"antigravity",operation:"open"});lastOperation={action:operation,status:result.status,at:new Date().toISOString()};
      }else if(operation==="preview"){
        const plan=await applicationControl.previewAntigravity();lastOperation={action:operation,status:plan.status,...(plan.status==="prepared"?{plan:{command:plan.command,args:plan.args}}:{}),at:new Date().toISOString()};
      }else await applicationControl.check("antigravity",true);
      return snapshot({includeStaleCount});
    }
    app=await inspect({home,env,platform,exec});route=baseUrl+"/antigravity";
    if(["open","preview"].includes(operation)){
      const config=settings();
      const cloudCodeUrl=config.enabled||config.native_source?route:undefined;
      const plan=planGeminiAppLaunch(app,{cloudCodeUrl,env,home,platform,
        managedGateway:cloudCodeUrl!==undefined&&await hasManagedAntigravityGateway({platform,env})});
      lastOperation={action:operation,status:plan.status,at:new Date().toISOString()};
      if(operation==="open"&&plan.status==="prepared"){
        if(platform==="win32")await launchWindows(plan);
        else await exec(plan.command,plan.args,{encoding:"utf8",timeout:5000,maxBuffer:4096});
        lastOperation.status="opened";app={...app,status:"starting"};
      }
      if(operation==="preview"&&plan.status==="prepared")lastOperation.plan={command:plan.command,args:plan.args};
    }
    return snapshot({includeStaleCount});
  }
  function exportGatewayState(){
    if(!gateway?.active?.())return null;
    const listener=gateway.exportHandoff?.();
    if(!listener)return null;
    return {
      listener,
      discoversCatalog:gatewayDiscoversCatalog===true,
      revision:typeof gatewayRevision==="string"?gatewayRevision:null,
      launch:applicationControl?.exportAntigravityLaunch?.()||null,
    };
  }
  function importGatewayState(state){
    if(!state){stagedGateway=null;return;}
    validateAntigravityGatewayHandoff(state.listener);
    stagedGateway={
      listener:state.listener,
      discoversCatalog:state.discoversCatalog===true,
      revision:typeof state.revision==="string"?state.revision:null,
      launch:state.launch&&typeof state.launch==="object"?{
        app:typeof state.launch.app==="string"?state.launch.app:null,
        mode:typeof state.launch.mode==="string"?state.launch.mode:null,
        pid:Number.isSafeInteger(state.launch.pid)&&state.launch.pid>0?state.launch.pid:null,
      }:null,
    };
  }
  async function releaseGateway(){
    if(gateway)await gateway.suspend?.();
  }
  async function resumeGateway(){
    if(gateway)await gateway.resume?.();
  }
  async function promoteGateway(){
    if(!stagedGateway)return false;
    const pending=stagedGateway;
    stagedGateway=null;
    const listener=await startGateway({
      handle:handleGatewayRequest||handle,
      protocol:pending.listener.protocol,
      models:pending.listener.models,
      restore:pending.listener,
      ownsDirectory:false,
    });
    if(gateway){
      handler.replaceGatewayLaunch(gateway,listener);
      gateway.close();
    }
    gateway=listener;
    gatewayDiscoversCatalog=pending.discoversCatalog;
    gatewayRevision=pending.revision;
    if(pending.launch&&applicationControl?.restoreAntigravityLaunch){
      applicationControl.restoreAntigravityLaunch({...pending.launch,gateway:listener});
    }
    return true;
  }
  function commitGateway(){
    gateway?.commitOwnership?.();
  }
  return {handle,snapshot,action,enterpriseGatewayRunning:()=>gateway?.active()===true,
    busy:()=>handler.busy()||gateway?.busy?.()===true,
    gatewayBusy:()=>gateway?.handoffBusy?.()===true||handler.busy(),
    exportGatewayState,importGatewayState,releaseGateway,resumeGateway,promoteGateway,commitGateway,
    close(){stagedGateway=null;gateway?.close();continuationStore.close();web?.close()}};
}
