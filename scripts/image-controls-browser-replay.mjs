// Real browser controls against a local, synthetic GHC catalog and image backend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { parse } from "smol-toml";
import { createProviderRuntime } from "../src/provider-runtime.mjs";
import { createServiceControl } from "../src/service-control.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import { authProfilePaths } from "../src/auth-profile.mjs";
import { readAccessSettings } from "../src/access-settings.mjs";
const args = new Map();for (let i=2;i<process.argv.length;i+=2) args.set(process.argv[i],process.argv[i+1]);
const module = await import(args.get("--playwright")), browsers = module.default || module, loopbackFetch = fetch;
process.env.CCDX_DISABLE_USAGE = "1";globalThis.fetch = async () => { throw Error("Cloud requests are forbidden"); };
const report = [];
for (const engine of (args.get("--engines") || "chromium,webkit").split(",")) {
  const browser = await browsers[engine].launch({ headless: true });
  try { for (const language of ["en", "zh"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-image-controls-")), env = { CCDX_M365: "0" };
    const token = authProfilePaths("codex", { home: root }).tokenPath;fs.mkdirSync(path.dirname(token), { recursive: true });fs.writeFileSync(token, "synthetic-only");
    const config = path.join(root, ".codex/config.toml");fs.mkdirSync(path.dirname(config), { recursive: true });fs.writeFileSync(config, 'model = "gpt-conversation"\n');
    const image = id => ({ id, name: id === "render-one" ? "Render One" : "Render Two", model_picker_enabled: false, capabilities: { type: "image" }, supported_endpoints: ["/v1/images/generations", "/v1/images/edits"] });
    const chat = { id: "gpt-conversation", name: "Conversation", model_picker_enabled: true, capabilities: { type: "chat" }, supported_endpoints: ["/responses"] };
    const registry = { models: { data: [chat, image("render-one"), image("render-two")] } };
    let handler, dispatches = 0, selectedRequest;
    const server = http.createServer((req,res)=>handler(req,res));await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const base = `http://127.0.0.1:${server.address().port}`, client = { runtimeStatus: () => ({}), images: async (_op,body) => { dispatches++;selectedRequest=body.model;return Response.json({ error: { message: "synthetic quota" } }, { status: 429 }); } };
    const runtime = createProviderRuntime({ home: root, env, platform: "linux", corePort: server.address().port, githubClient: client, githubRegistry: registry,
      refreshGithubCatalog: async()=>registry.models, inspectDesktop: async()=>false, secretStore: { get: async()=>null,close(){} },restoreClaude:()=>({preserved:0}) });
    const dockCalls = [];
    let dockState = { supported: true, saved: false, state: "disabled", tool_registration: "unconfirmed" };
    let preserveExternalOnDisable = false;
    const imageDock = {
      snapshot: () => ({ ...dockState }),
      async action(op) {
        dockCalls.push(op);
        if (op === "enable" || op === "repair") dockState = { supported: true, saved: true, state: "pending_reopen", tool_registration: "unconfirmed" };
        else if (op === "disable") {
          dockState = { supported: true, saved: false, state: "disabled", tool_registration: "unconfirmed" };
          return { ...dockState, external_value_preserved: preserveExternalOnDisable };
        }
        return { ...dockState };
      },
    };
    const controls = createServiceControl({ home:root,env,providerRuntime:runtime,imageDock });
    handler=createAdapterHandler({ codexClient:client,providerRuntime:runtime,dashboardOptions:{home:root,env,serviceControl:controls,authStatusFn:()=>({profiles:{codex:{configured:true,valid:true}}}),updateStatusFn:async()=>({status:"unavailable"})} });
    const context=await browser.newContext({viewport:{width:language==="zh"?360:1280,height:1000}});
    await context.addInitScript(language=>{localStorage.setItem("ccdx.dashboard.language",language);localStorage.setItem("ccdx.dashboard.autoRefresh","off");},language);
    const page=await context.newPage(),errors=[];page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(10000);
    const open=async selector=>page.locator(selector).evaluate(node=>{for(let p=node;p;p=p.parentElement)if(p.tagName==="DETAILS")p.open=true;});
    const post=predicate=>page.waitForResponse(r=>r.request().method()==="POST" && predicate(r));
    try {
      await page.goto(base+"/#codex");await page.locator('#image-models input[value="render-one"]:checked').waitFor({state:"attached"});await open("#image-models");
      assert.equal(await page.locator("#setting-image_enabled").isChecked(),true);assert.equal(await page.locator("#image-setup-form").count(),0);
      assert.equal(await page.locator('#image-models input[type="radio"]').count(),2);
      await open("#connection-bindings");
      const conversation = page.locator('#connection-bindings input[name="binding-model"][value*="gpt-conversation"]');await conversation.uncheck();await conversation.check();
      await page.route("**/_ccdx/ui/settings", route => route.request().method() === "POST" && JSON.parse(route.request().postData()).action === "image"
        ? route.fulfill({ status:409, contentType:"application/json", body:JSON.stringify({error:"Image model save refused"}) }) : route.continue());
      await page.locator('#image-models input[value="render-two"]').click();
      await page.waitForFunction(()=>document.getElementById("effect-image_enabled").textContent.includes("Image model save refused") && document.querySelector('#image-models input[value="render-one"]').checked);
      assert.equal(runtime.imageModels().selected_model,"render-one");await page.unroute("**/_ccdx/ui/settings");
      let reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator('#image-models input[value="render-two"]').check();assert.equal((await reply).status(),200);
      assert.equal(readAccessSettings({home:root,env}).clients.codex.image_model,"render-two");
      await page.locator('#connection-bindings input[name="binding-image-model"][value="render-two"]:checked').waitFor({state:"attached"});await open("#connection-bindings");
      assert.equal(await page.locator('#connection-bindings input[name="binding-model"][value*="render-"]').count(),0);
      const before=runtime.connections().clients.find(c=>c.id==="codex");
      await page.locator('#connection-bindings input[name="binding-image-model"][value="render-one"]').check();
      reply=post(r=>r.url().includes("/_ccdx/ui/connections"));await page.locator('#connection-client-form button[type="submit"]').click();assert.equal((await reply).status(),200);
      const after=runtime.connections().clients.find(c=>c.id==="codex");
      for(const key of ["enabled","source","deployments","default_model","history_isolation"])assert.deepEqual(after[key],before[key],key);
      assert.equal(readAccessSettings({home:root,env}).clients.codex.image_model,"render-one");
      assert.equal(parse(fs.readFileSync(config,"utf8")).model,"gpt-conversation");assert.equal(parse(fs.readFileSync(config,"utf8")).image_model,undefined);
      await page.locator('#image-models input[value="render-one"]:checked').waitFor({state:"attached"});
      reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator("#setting-image_enabled").uncheck();assert.equal((await reply).status(),200);
      await page.waitForFunction(()=>!document.getElementById("setting-image_enabled").hasAttribute("aria-busy"));
      await page.reload();await open("#image-models");await page.locator('#image-models input[value="render-one"]:checked').waitFor({state:"attached"});assert.equal(await page.locator("#setting-image_enabled").isChecked(),false);
      reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator("#setting-image_enabled").check();assert.equal((await reply).status(),200);
      const body={model:"gpt-image-2",prompt:"A circle"};let response=await loopbackFetch(base+"/v1/images/generations",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});assert.equal(response.status,429);assert.equal(selectedRequest,"render-one");
      await page.locator('[data-route="models"]').click();await page.locator("#model-provider-github").click();await page.locator("#source-models-tab").click();await page.locator("#live-models-body tr").filter({hasText:"Render Two"}).waitFor();
      assert.match(await page.locator("#live-models-body").innerText(),/Render One/);
      registry.models={data:[chat,image("render-two")]};
      await page.locator('[data-route="codex"]').click();await page.locator("#refresh").click();await page.locator("#image-model-note").waitFor({state:"visible"});
      response=await loopbackFetch(base+"/v1/images/generations",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});assert.equal(response.status,503);assert.equal(dispatches,1);
      assert.equal(readAccessSettings({home:root,env}).clients.codex.image_model,"render-one");
      await open("#image-dock-controls");
      await page.locator("#image-dock-controls").waitFor({state:"visible"});
      assert.equal(await page.locator("#image-dock-enabled").isChecked(),false);
      assert.equal(await page.locator("#image-dock-repair").isDisabled(),true);
      await page.locator("#image-dock-enabled").click();
      await page.locator("#action-confirm[open]").waitFor({state:"visible"});
      await page.locator("#action-confirm-cancel").click();
      await page.waitForFunction(()=>!document.getElementById("action-confirm").open && !document.getElementById("image-dock-enabled").checked);
      assert.equal(dockCalls.length,0);
      reply=post(r=>r.url().includes("/_ccdx/ui/settings"));
      await page.locator("#image-dock-enabled").click();
      await page.locator("#action-confirm[open]").waitFor({state:"visible"});
      await page.locator("#action-confirm-apply").click();
      assert.equal((await reply).status(),200);
      await page.waitForFunction(()=>!document.getElementById("image-dock-enabled").hasAttribute("aria-busy") && document.getElementById("image-dock-enabled").checked && !document.getElementById("image-dock-repair").disabled);
      // A CCDX-launched host alone does not mark Dock as connected.
      await controls.action({ action:"image", operation:"report", evidence:{ id:"22222222-2222-2222-2222-222222222222", pid:process.pid, event:"connected", source:"ccdx_launch" } });
      reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator("#image-dock-check").click();assert.equal((await reply).status(),200);
      await page.waitForFunction(()=>!document.getElementById("image-dock-check").hasAttribute("aria-busy") && !document.getElementById("image-dock-repair").disabled && !/connected|已连接/i.test(document.getElementById("image-dock-status").textContent));
      // Dock error renders in #image-dock-note and persists across settings refresh without overwriting #image-dock-status.
      await page.route("**/_ccdx/ui/settings", route => route.request().method() === "POST" && JSON.parse(route.request().postData()).operation === "dock-status"
        ? route.fulfill({ status:409, contentType:"application/json", body:JSON.stringify({error:"Custom CODEX_CLI_PATH preserved"}) }) : route.continue());
      await page.locator("#image-dock-check").click();
      await page.waitForFunction(()=>!document.getElementById("image-dock-note").hidden && document.getElementById("image-dock-note").textContent.includes("Custom CODEX_CLI_PATH preserved") && !document.getElementById("image-dock-status").textContent.includes("Custom CODEX_CLI_PATH preserved"));
      await page.unroute("**/_ccdx/ui/settings");
      await page.locator("#refresh").click();
      await page.waitForFunction(()=>!document.getElementById("image-dock-note").hidden && document.getElementById("image-dock-note").textContent.includes("Custom CODEX_CLI_PATH preserved"));
      // A session-sourced host updates #image-dock-status to connected, repair clears #image-dock-note,
      // and controls stay disabled until post-save status refresh completes.
      await controls.action({ action:"image", operation:"report", evidence:{ id:"11111111-1111-1111-1111-111111111111", pid:process.pid, event:"connected", source:"session" } });
      let releaseStatus, markStatusIntercepted;
      const statusPaused = new Promise(resolve => { releaseStatus = resolve; });
      const statusInterceptedPromise = new Promise(resolve => { markStatusIntercepted = resolve; });
      let statusIntercepted = false;
      await page.route("**/_ccdx/status*", async route => {
        if (!statusIntercepted) {
          statusIntercepted = true;
          markStatusIntercepted();
          await statusPaused;
        }
        await route.continue();
      });
      try {
        reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator("#image-dock-repair").click();assert.equal((await reply).status(),200);
        await statusInterceptedPromise;
        await page.waitForFunction(()=>document.getElementById("image-dock-note").hidden && /connected|已连接/i.test(document.getElementById("image-dock-status").textContent));
        assert.equal(await page.locator("#image-dock-enabled").isDisabled(),true);
        assert.equal(await page.locator("#image-dock-repair").isDisabled(),true);
      } finally {
        releaseStatus?.();
      }
      await page.waitForFunction(()=>!document.getElementById("image-dock-repair").hasAttribute("aria-busy") && !document.getElementById("image-dock-enabled").disabled);
      await page.unroute("**/_ccdx/status*");
      // Disabling when an external CODEX_CLI_PATH was preserved surfaces a localized notice in #image-dock-note.
      preserveExternalOnDisable = true;
      reply=post(r=>r.url().includes("/_ccdx/ui/settings"));await page.locator("#image-dock-enabled").click();assert.equal((await reply).status(),200);
      await page.waitForFunction(()=>!document.getElementById("image-dock-enabled").hasAttribute("aria-busy") && !document.getElementById("image-dock-enabled").checked && document.getElementById("image-dock-repair").disabled && !document.getElementById("image-dock-note").hidden && document.getElementById("image-dock-note").textContent.includes("CODEX_CLI_PATH"));
      assert.deepEqual(dockCalls,["enable","status","repair","disable"]);
      assert.deepEqual(errors,[]);report.push({engine,language,defaultOn:true,multipleSingleChoice:true,sourceCatalog:true,codexModelConfig:true,selectionPersisted:true,conversationUnchanged:true,staleModelFailsClosed:true,failedSaveRestored:true,dockControls:true,cloudCalls:0});
    } finally { await context.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));handler.cleanup();await runtime.close();fs.rmSync(root,{recursive:true,force:true}); }
  } } finally { await browser.close(); }
}
console.log(JSON.stringify({cases:report}));
