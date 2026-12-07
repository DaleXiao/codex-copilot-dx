(() => {
  const el=id=>document.getElementById(id),language=globalThis.ccdxLanguage;
  let busy=false,state=null,draft=null,defaultDraft,timeoutDraft,streamIdleTimeoutDraft,nativeDraft,notice=null,pendingAction=null;
  let sharedApplication=null,sharedPending=false,savedTimer,showSaved=false;
  let reading, renderedSources, renderedCatalog, modelRows=[], lastFieldFocus;
  let recoveryKey;
  const words=(id,key)=>language.set(el(id),key);
  const clear=id=>{el(id).removeAttribute('data-i18n');el(id).removeAttribute('data-i18n-args');el(id).textContent='';el(id).title=''};
  const controls=['gemini-enabled','gemini-open','gemini-save','gemini-cancel','gemini-sync','gemini-use-app-default'];
  const savedCatalog=()=>state?.pending_catalog||state;
  const selected=()=>state?.models.filter(model=>state.pending_catalog
    ? state.pending_catalog.selected_models===null||state.pending_catalog.selected_models.includes(model.id) : model.selected!==false).map(model=>model.id)||[];
  const savedDefault=()=>savedCatalog()?.default_model??null;
  const savedNative=()=>savedCatalog()?.native_source??null;
  const currentDefault=()=>{
    const preferred=defaultDraft===undefined?savedDefault():defaultDraft;
    return draft===null||draft.includes(preferred)?preferred:null;
  };
  const modelsDirty=()=>currentDefault()!==savedDefault()||draft!==null&&JSON.stringify([...draft].sort())!==JSON.stringify(selected().sort());
  const savedTimeout=()=>String(state?.copilot_timeout_seconds??'');
  const timeoutDirty=()=>!state?.copilot_timeout?.locked&&timeoutDraft!==undefined&&timeoutDraft!==savedTimeout();
  const savedStreamIdleTimeout=()=>String(state?.copilot_stream_idle_timeout_seconds??'');
  const streamIdleTimeoutDirty=()=>!state?.copilot_stream_idle_timeout?.locked&&streamIdleTimeoutDraft!==undefined&&streamIdleTimeoutDraft!==savedStreamIdleTimeout();
  const nativeDirty=()=>nativeDraft!==undefined&&nativeDraft!==savedNative();
  const dirty=()=>modelsDirty()||timeoutDirty()||streamIdleTimeoutDirty()||nativeDirty();
  const syncSaveControls=()=>{
    el('gemini-save').disabled=busy||sharedPending||!dirty();
    el('gemini-cancel').disabled=busy||sharedPending||!dirty();
    el('gemini-sync').disabled=busy||sharedPending||dirty()||!state.pending_catalog;
    el('gemini-draft-state').hidden=dirty()||!state.pending_catalog&&!showSaved;
    if(!el('gemini-draft-state').hidden)words('gemini-draft-state',state.pending_catalog?'gemini_sync_pending':'cap_saved');
  };
  const count=value=>!value?'—':value>=1000000?`${Number((value/1000000).toFixed(2))}M`:value>=1000?`${Number((value/1000).toFixed(1))}K`:String(value);
  const groupedModels=()=>{
    if(Array.isArray(state.model_groups))return state.model_groups;
    const groups=new Map();
    for(const variant of state.models){
      const name=variant.name.split(' · Copilot')[0],id=variant.model||name;
      if(!groups.has(id))groups.set(id,{id,name,context_window:variant.context_window,efforts:[]});
      groups.get(id).efforts.push({id:variant.id,effort:variant.effort,selected:variant.selected});
    }
    return [...groups.values()];
  };
  function renderRecovery(){
    const now=Date.now();
    const rows=(state.recoveries||[]).filter(row=>row.state!=='tool'||row.interrupted!==false||now-(row.waiting_since??row.at)>=90_000), unavailable=state.continuation_unavailable===true;
    el('gemini-recovery').hidden=!rows.length&&!unavailable;
    const ready=rows.some(row=>row.state==='ready'), note=el('gemini-recovery-note');
    note.hidden=!rows.length&&!unavailable;
    if(!note.hidden)words('gemini-recovery-note',unavailable?'gemini_recovery_storage':ready?'gemini_recovery_ready':'gemini_recovery_help');
    const key=JSON.stringify([rows,document.documentElement.lang,busy,sharedPending]);
    if(key!==recoveryKey){
      recoveryKey=key;
      el('gemini-recovery-list').replaceChildren(...rows.map(row=>{
        const line=document.createElement('div'), label=document.createElement('span');
        line.className='connection-row';
        const status=language.format(row.state==='ready'?'gemini_recovery_ready':row.state==='tool'?(row.interrupted===false?'gemini_recovery_tool_waiting':'gemini_recovery_tool'):'gemini_recovery_upstream');
        label.textContent=[status,row.id.slice(0,8),new Date(row.at).toLocaleString(document.documentElement.lang)].join(' · ');
        line.append(label);
        if(row.state!=='ready'){
          const button=document.createElement('button');button.type='button';
          language.set(button,'gemini_recovery_continue');button.disabled=busy||sharedPending;
          button.addEventListener('click',async()=>{
            const updated=await load('recover',{recovery_id:row.id,confirmed:true});
            if(location.hash==='#gemini'&&updated?.recoveries?.some(entry=>entry.id===row.id&&entry.state==='ready'))note.focus();
          });
          line.append(button);
        }
        return line;
      }));
    }
  }
  function render(){
    for(const id of controls)el(id).disabled=busy||sharedPending||!state;
    if(!state)return;
    renderRecovery();
    if(sharedApplication&&(sharedApplication.inspection||0)>=(state.application?.inspection||0))state.app={...state.app,status:sharedApplication.status,version:sharedApplication.version||state.app.version};
    if(!busy)el('gemini-enabled').checked=state.enabled;
    const timeout=el('gemini-copilot-timeout'),limit=state.copilot_timeout;
    timeout.disabled=busy||sharedPending||!limit||limit.locked;
    el('gemini-timeout-lock').hidden=limit?.locked!==true;
    if(limit){
      const value=limit.locked?String(limit.effective_ms/1000):timeoutDraft??savedTimeout();
      if(timeout.value!==value)timeout.value=value;
      timeout.placeholder=language.format('gemini_timeout_default',{seconds:limit.default_ms/1000});
    }
    const streamIdle=el('gemini-copilot-stream-idle-timeout'),streamIdleLimit=state.copilot_stream_idle_timeout;
    streamIdle.disabled=busy||sharedPending||!streamIdleLimit||streamIdleLimit.locked;
    el('gemini-stream-idle-timeout-lock').hidden=streamIdleLimit?.locked!==true;
    if(streamIdleLimit){
      const value=streamIdleLimit.locked?String(streamIdleLimit.effective_ms/1000):streamIdleTimeoutDraft??savedStreamIdleTimeout();
      if(streamIdle.value!==value)streamIdle.value=value;
      streamIdle.placeholder=language.format('gemini_timeout_default',{seconds:streamIdleLimit.default_ms/1000});
    }
    const native=el('gemini-native-source'), sources=state.native_sources||[];
    el('gemini-native-source-field').hidden=!sources.length&&!savedNative();
    native.disabled=busy||sharedPending;
    const options=[{id:'',name:language.format('gemini_native_source_none')},...sources];
    if(savedNative()&&!sources.some(source=>source.id===savedNative()))options.push({id:savedNative(),name:language.format('unknown'),disabled:true});
    const sourcesKey=JSON.stringify(options);
    if(sourcesKey!==renderedSources){
      native.replaceChildren(...options.map(source=>{const option=document.createElement('option');option.value=source.id;option.textContent=source.name;option.disabled=source.disabled===true;return option}));
      renderedSources=sourcesKey;
    }
    native.value=nativeDraft===undefined?savedNative()??'':nativeDraft??'';
    syncSaveControls();
    const saving=busy&&(pendingAction==='models'||pendingAction==='save-models');
    words('gemini-save',saving?'api_saving':'api_save');if(saving)el('gemini-save').setAttribute('aria-busy','true');else el('gemini-save').removeAttribute('aria-busy');
    el('gemini-use-app-default').hidden=currentDefault()===null;
    el('gemini-default-note').hidden=!!state.pending_catalog||!state.default_model_unavailable||currentDefault()!==savedDefault();
    if(!el('gemini-default-note').hidden)words('gemini-default-note','gemini_default_unavailable');
    const gatewayMode=['gateway','gateway_chat'].includes(state.application?.launch_mode)||(!state.application?.launch_mode&&state.enterprise_gateway_running);
    const omitted=(gatewayMode?state.gateway_models_omitted:state.google_models_omitted)||0;
    el('gemini-gateway-limit').hidden=!omitted;
    if(omitted)el('gemini-gateway-limit').textContent=language.format(gatewayMode?'gemini_gateway_limit':'gemini_catalog_omitted',{count:omitted});
    const fallback=!globalThis.ccdxApplicationControls;
    const sourceDisabled=state.enabled&&state.source_enabled===false;
    el('gemini-route-state').hidden=!sourceDisabled;
    if(sourceDisabled)words('gemini-route-state','gemini_source_disabled');
    el('gemini-version').textContent=state.app.version||'—';
    el('gemini-app-state').hidden=!fallback;
    if(fallback)words('gemini-app-state',state.app.status==='running'?'gemini_running':state.app.status==='stopped'?'gemini_stopped':state.app.status==='starting'?'gemini_starting':'gemini_unavailable');
    const hint=fallback&&state.app.status==='running'&&(!state.enabled||state.models_reload_required===true);
    el('gemini-reopen').hidden=!hint;if(hint)words('gemini-reopen',state.enabled?'gemini_reopen':'gemini_pause_reopen');
    el('gemini-open').hidden=!fallback;
    el('gemini-open').disabled=busy||sharedPending||state.app.status!=='stopped';
    renderModels();
    for(const id of ['active','failed','copilot','total'])el('gemini-'+id).textContent=state.activity?.[id]??'—';
    if(notice)words('gemini-note',notice);
  }
  function renderModels(){
    const list=el('gemini-models'),focused=list.contains(document.activeElement)?document.activeElement:null;
    const groups=groupedModels(), catalogKey=JSON.stringify([document.documentElement.lang,groups.map(model=>
      [model.id,model.name,model.context_window,model.efforts.map(item=>[item.id,item.effort])])]);
    if(catalogKey!==renderedCatalog){
      const oldFocus=focused||(lastFieldFocus&&list.contains(lastFieldFocus)?lastFieldFocus:null);
      modelRows=groups.map(model=>{
        const ids=model.efforts.map(item=>item.id);
        const row=document.createElement('tr'),name=document.createElement('td'),label=document.createElement('label'),input=document.createElement('input');
        input.type='checkbox';input.value=model.id;input.setAttribute('aria-label',model.name);
        input.addEventListener('change',()=>{
          const saved=ids.filter(id=>selected().includes(id)),checked=input.checked;
          const values=checked&&saved.length?saved:ids,next=new Set(draft||selected());
          for(const id of values)if(checked)next.add(id);else next.delete(id);
          draft=[...next];
          notice=null;clear('gemini-note');render();
        });
        label.append(input,document.createTextNode(model.name));name.append(label);row.append(name);
        for(const [key,value]of [['source','GitHub Copilot'],['cap_context',count(model.context_window)]]){
          const cell=document.createElement('td');cell.textContent=value;cell.dataset.label=language.format(key);row.append(cell);
        }
        const efforts=document.createElement('td');efforts.dataset.label=language.format('cap_reasoning');
        efforts.textContent=model.efforts.map(item=>item.effort||'—').join(' / ');
        const preferred=document.createElement('td'),button=document.createElement('button');preferred.dataset.label=language.format('gemini_new_chat_default');
        button.type='button';button.value=model.id;
        button.addEventListener('click',()=>{
          if(button.getAttribute('aria-pressed')==='true')return;
          const chosen=new Set(draft||selected()),saved=ids.filter(id=>selected().includes(id));
          const visible=model.efforts.filter(item=>chosen.has(item.id));
          const available=visible.length?visible:saved.length?model.efforts.filter(item=>saved.includes(item.id)):model.efforts;
          if(!visible.length){for(const item of available)chosen.add(item.id);draft=[...chosen];}
          defaultDraft=(available.find(item=>item.effort==='medium')||available[0])?.id??null;
          notice=null;clear('gemini-note');render();
        });
        preferred.append(button);row.append(efforts,preferred);return {row,model,ids,input,button};
      });
      list.replaceChildren(...modelRows.map(({row})=>row));
      if(!modelRows.length){const row=document.createElement('tr'),cell=document.createElement('td');cell.colSpan=5;language.set(cell,'gemini_no_models');row.append(cell);list.append(row);}
      if(oldFocus){
        lastFieldFocus=[...list.querySelectorAll(oldFocus.tagName.toLowerCase())].find(control=>control.value===oldFocus.value);
      }
      renderedCatalog=catalogKey;
    }
    const chosen=new Set(draft||selected()),disabled=busy||sharedPending;
    for(const {model,ids,input,button} of modelRows){
      const isDefault=ids.includes(currentDefault())&&chosen.has(currentDefault());
      input.checked=ids.some(id=>chosen.has(id));input.disabled=button.disabled=disabled;
      const title=isDefault?'cap_default':'cap_set_default';language.set(button,title);
      button.setAttribute('aria-pressed',String(isDefault));button.setAttribute('aria-label',language.format('model_action_label',{name:model.name,action:language.format(title)}));
    }
    if(focused&&!focused.isConnected)lastFieldFocus?.focus({preventScroll:true});
  }
  async function load(action,extra={},report=true){
    if(busy&&!reading){if(!report)throw Error('Antigravity settings are busy');return}
    const write=Boolean(action&&action!=='summary');
    if(!write&&reading&&(reading.action===action||action==='summary'))return;
    reading?.controller.abort();
    const controller=new AbortController();
    reading=write?null:{action,controller};
    if(write||!state){busy=true;pendingAction=action;render();}
    try{
      const response=await fetch('/_ccdx/ui/gemini'+(action==='summary'?'?scope=summary':''),{method:write?'POST':'GET',headers:{'X-CCDX-Dashboard':'1',...(write?{'Content-Type':'application/json'}:{})},cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),...(write?{body:JSON.stringify({action,...(action==='enable'?{accept_background_copilot:true}:{}),...extra})}:{})});
      const value=await response.json();if(!response.ok)throw Error(value.error||'Antigravity setup failed');
      if(controller.signal.aborted)return;
      state=value;if(action==='models'||action==='save-models'){
        draft=null;defaultDraft=undefined;timeoutDraft=undefined;streamIdleTimeoutDraft=undefined;nativeDraft=undefined;showSaved=true;clearTimeout(savedTimer);savedTimer=setTimeout(()=>{showSaved=false;render()},2200);
      }
      globalThis.ccdxGeminiStatus=state;
      if(action&&action!=='summary'){
        const status=state.last_operation?.status;notice=action==='sync-models'?'gemini_sync_done':status==='needs_app_relaunch'?'gemini_reopen':status==='opened'?'gemini_opened':status==='route_conflict'?'gemini_conflict':null;
        clear('gemini-note');
      }
      return state;
    }catch(error){if(!controller.signal.aborted){if(!report)throw error;notice=action==='recover'?'gemini_recovery_failed':action==='sync-models'?'gemini_sync_failed':'gemini_operation_failed';words('gemini-note',notice);el('gemini-note').title=error.message;}}
    finally{
      if(!controller.signal.aborted){
        if(reading?.controller===controller)reading=null;
        busy=false;pendingAction=null;render();
        window.dispatchEvent(new CustomEvent('ccdx-gemini-state',{detail:{application:state?.application,launchPreference:state?.launch_preference,needsCatalogReload:(state?.enabled===true&&state.source_enabled!==false||Boolean(state?.native_source))&&state.models_reload_required===true&&state.default_model_unavailable!==true}}));
      }
    }
  }
  globalThis.ccdxAntigravity={get state(){return state},get pending(){return busy},refreshStatus:()=>load('summary'),checkApplication:()=>load(),setEnabled:enabled=>load(enabled?'enable':'disable',{},false)};
  el('gemini-enabled').addEventListener('change',event=>void load(event.target.checked?'enable':'disable'));
  el('gemini-model-form').addEventListener('submit',event=>{
    event.preventDefault();if(!dirty())return;
    const preferred=currentDefault();
    void load(modelsDirty()||nativeDirty()?'save-models':'models',{...(modelsDirty()?{models:draft||selected(),...(preferred!==savedDefault()?{default_model:preferred}:{})}:{}),
      ...(timeoutDirty()?{copilot_timeout_seconds:timeoutDraft===''?null:Number(timeoutDraft)}:{}),
      ...(streamIdleTimeoutDirty()?{copilot_stream_idle_timeout_seconds:streamIdleTimeoutDraft===''?null:Number(streamIdleTimeoutDraft)}:{}),
      ...(nativeDirty()?{native_source:nativeDraft}:{})});
  });
  el('gemini-sync').addEventListener('click',()=>{if(!dirty()&&state?.pending_catalog)void load('sync-models')});
  el('gemini-copilot-timeout').addEventListener('input',event=>{timeoutDraft=event.target.value;notice=null;clear('gemini-note');syncSaveControls()});
  el('gemini-copilot-stream-idle-timeout').addEventListener('input',event=>{streamIdleTimeoutDraft=event.target.value;notice=null;clear('gemini-note');syncSaveControls()});
  el('gemini-native-source').addEventListener('change',event=>{nativeDraft=event.target.value||null;notice=null;clear('gemini-note');syncSaveControls()});
  el('gemini-cancel').addEventListener('click',()=>{draft=null;defaultDraft=undefined;timeoutDraft=undefined;streamIdleTimeoutDraft=undefined;nativeDraft=undefined;notice=null;clear('gemini-note');render()});
  el('gemini-use-app-default').addEventListener('click',()=>{defaultDraft=null;render();el('gemini-save').focus();});
  el('gemini-open').addEventListener('click',()=>{if(globalThis.ccdxApplicationControls)globalThis.ccdxApplicationControls.open('antigravity');else void load('open')});
  window.addEventListener('ccdx:application-state',event=>{if(event.detail?.id==='antigravity'){sharedApplication=event.detail.application;sharedPending=event.detail.pending;render()}});
  window.addEventListener('ccdx:github-catalog-refreshed',()=>void load('summary'));
  el('refresh').addEventListener('click',()=>{if(['#gemini','#models'].includes(location.hash))void load(location.hash==='#models'?'summary':undefined)});
  el('gemini-model-form').addEventListener('focusin',event=>{lastFieldFocus=event.target});
  window.addEventListener('hashchange',()=>{
    if(location.hash==='#gemini'){
      if(document.activeElement===el('main-content')&&lastFieldFocus?.isConnected)lastFieldFocus.focus({preventScroll:true});
      void load();
    }else if(location.hash==='#models')void load('summary');
  });
  new MutationObserver(render).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});
  void load(location.hash==='#gemini'?undefined:'summary');
})();
