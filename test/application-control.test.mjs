import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createApplicationControl } from "../src/application-control.mjs";
import { createApplicationEvidence } from "../src/application-evidence.mjs";
import { applicationConnections, processFamily } from "../src/application-process.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { userSettingsPath } from "../src/user-settings.mjs";
import { createAntigravityRuntime } from "../src/antigravity-runtime.mjs";

const running = { status: "running", app: "/Applications/Claude.app", target: "/Applications/Claude.app", identity: "com.anthropic.claudefordesktop", pid: 10, started: "2026-11-17T00:00:00.000Z" };
function fixture() {
  let now = Date.parse("2026-11-17T00:01:00Z"), app = { ...running }, revision = "first", inspections = 0;
  const calls = [];
  const controller = createApplicationControl({ now: () => now, platform: "darwin", env: {},
    inspect: async () => { inspections++;return { apps: { claude_app: { ...app } }, processes: [{ pid: 10, parent: 1 }, { pid: 11, parent: 10 }] }; },
    configuration: () => ({ state: "configured", revision }),
    connections: async () => [{ pid: 11, port: 2026, peerPort: 10000 }],
    control: async (_info, action) => { calls.push(action);if (action === "quit") app.status = "stopped";return "sent"; },
    exec: async (command, args) => { calls.push([command, args]);return { stdout: "" }; },
    providerRuntime: { prepareApplication: async id => calls.push("prepare:" + id) },
    wait: async ms => { now += ms; },
  });
  return { controller, calls, app, advance(ms) { now += ms; }, revision(value) { revision = value; }, inspections: () => inspections };
}
function request(evidence, app = "claude_app", status = 200, scope = "catalog") {
  const req = { socket: { remotePort: 10000, localPort: 2026 } }, res = new EventEmitter();res.statusCode = status;
  evidence.notice(req, res, app, scope);res.emit("finish");
}

test("a live socket alone stays pending; accepted protocol evidence binds the current process", async () => {
  const f = fixture();assert.equal((await f.controller.check("claude_app")).connection, "pending");
  request(f.controller.evidence, "claude_app", 401);assert.equal((await f.controller.check("claude_app")).connection, "pending");
  request(f.controller.evidence);assert.equal((await f.controller.check("claude_app")).connection, "observed");
  assert.equal(f.calls.length, 0);assert.equal(f.inspections(), 1, "A short shared inventory cache avoids repeated process scans");
  f.app.pid = 20;f.app.started = "2026-11-17T00:01:01.000Z";f.advance(4000);
  assert.equal((await f.controller.check("claude_app", true)).connection, "pending", "Old evidence cannot confirm a new process");
});

test("running open only focuses; read-only checks never activate or overwrite configuration", async () => {
  const f = fixture();await f.controller.action({ id: "claude_app", operation: "check" });
  assert.deepEqual(f.calls, []);assert.equal((await f.controller.action({ id: "claude_app", operation: "open" })).status, "focused");
  assert.deepEqual(f.calls, ["focus"]);
  f.revision("changed");await f.controller.check("claude_app", true);
  assert.equal((await f.controller.action({ id: "claude_app", operation: "open" })).status, "needs_app_relaunch");
  assert.deepEqual(f.calls, ["focus"]);await assert.rejects(f.controller.action({ id: "claude_app", operation: "restart" }), /Confirm/);
  assert.deepEqual(f.calls, ["focus"]);
});

test("confirmed reopen is graceful, prepares owned configuration, and does not launch twice", async () => {
  const f = fixture();const result = await f.controller.action({ id: "claude_app", operation: "restart", confirmed: true });
  assert.equal(result.status, "opened");assert.equal(result.app.connection, "pending");
  assert.equal(f.calls[0], "quit");assert.equal(f.calls[1], "prepare:claude_app");
  assert.deepEqual(f.calls[2], ["/usr/bin/open", ["-a", "/Applications/Claude.app"]]);
  assert.equal((await f.controller.action({ id: "claude_app", operation: "open" })).status, "opening");
  assert.equal(f.calls.length, 3);
});

test("unknown, multiple and stopped focus states never create another process", async () => {
  for (const status of ["unknown", "multiple", "not_installed", "unsupported"]) {
    const f = fixture();f.app.status = status;
    assert.equal((await f.controller.action({ id: "claude_app", operation: "open" })).status, status);assert.deepEqual(f.calls, []);
  }
  const f = fixture();f.app.status = "stopped";assert.equal((await f.controller.action({ id: "claude_app", operation: "focus" })).status, "app_not_running");
  assert.deepEqual(f.calls, []);
});

test("WebUI offers macOS Codex open when the process inventory cannot locate the updated bundle", async () => {
  for (const inventory of ["missing", "unreadable"]) {
    let opens = 0, at = 1000;
    const controller = createApplicationControl({
      platform: "darwin", now: () => at,
      inspect: async () => {
        if (inventory === "unreadable") throw Error("process inventory unavailable");
        return { apps: { codex: { status: "not_installed" } }, processes: [] };
      },
      configuration: () => ({ state: "configured", revision: "v1" }),
      openCodexApp: async () => { opens++;return { status: "opened_with_pending", prediction_pending: true, image_pending: true }; },
      exec: () => assert.fail("Codex should use its shared opening path"),
    });
    assert.equal(controller.snapshot().codex.can_open, true);
    assert.equal((await controller.check("codex")).can_open, true);
    assert.equal((await controller.action({ id: "codex", operation: "focus" })).status, inventory === "missing" ? "not_installed" : "unknown");
    const result = await controller.action({ id: "codex", operation: "open" });
    assert.equal(result.status, "opened");
    assert.equal(result.prediction_pending, true);
    assert.equal(result.image_pending, true);
    assert.equal(result.app.status, "starting");
    assert.equal(result.app.can_open, undefined);
    assert.equal(opens, 1);
    assert.equal((await controller.action({ id: "codex", operation: "open" })).status, "opening");
    assert.equal(opens, 1);
    at += 10001;
    assert.equal((await controller.check("codex", true)).can_open, true);
  }
});

test("configuration changes and old protocol events cannot refresh adoption; missing metadata stays pending", () => {
  let now = Date.parse("2026-11-17T00:01:00Z");const evidence = createApplicationEvidence({ now: () => now });
  request(evidence);const sockets = [{ port: 2026, peerPort: 10000 }];
  assert.equal(evidence.inspect("claude_app", running, sockets, "v1").state, "observed");
  now += 10;assert.equal(evidence.inspect("claude_app", running, sockets, "v2", now).state, "pending");
  request(evidence);assert.equal(evidence.inspect("claude_app", running, sockets, "v2", now).state, "observed");
  now += 300001;assert.equal(evidence.inspect("claude_app", running, sockets, "v2").state, "pending");
  assert.equal(evidence.inspect("claude_app", {}, sockets, "v2").state, "pending");
  const json = JSON.stringify(evidence);assert.doesNotMatch(json, /authorization|prompt|api.key/);
});

test("OS connection lookup is scoped to the current family and numeric endpoints only", async () => {
  assert.deepEqual(processFamily([{ pid: 1, parent: 0 }, { pid: 2, parent: 1 }, { pid: 3, parent: 4 }], 1).map(row => row.pid), [1, 2]);
  const calls = [];
  const sockets = await applicationConnections([10, 11], 2026, { platform: "darwin", exec: async (command, args) => {
    calls.push([command, args]);return { stdout: "p11\nn127.0.0.1:10000->127.0.0.1:2026\np99\nn127.0.0.1:20000->127.0.0.1:2026\nn203.0.113.1:100->127.0.0.1:2026\n" };
  } });
  assert.deepEqual(sockets, [{ pid: 11, peerPort: 10000, port: 2026 }]);
  assert.ok(calls[0][1].includes("10,11"));assert.ok(calls[0][1].includes("-nP"));
});

test("legacy and header Antigravity opens share one verified home-folder launch", async t => {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"ccdx-shared-app-"));t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const env={},file=userSettingsPath({home,env});await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,JSON.stringify({gemini_antigravity_enabled:true}));
  const app=path.join(home,"Applications/Gemini.app"),calls=[];
  const controller=createApplicationControl({home,env,platform:"darwin",connections:async()=>[],configuration:()=>({state:"configured",revision:"same"}),
    inspect:async()=>({apps:{antigravity:{status:"stopped",app,target:app}},processes:[]}),
    inspectGemini:async input=>{calls.push(["verify",input.app]);return{status:"stopped",app:input.app,pids:[]}},
    exec:async(command,args)=>{calls.push([command,args]);return{stdout:""}}});
  const legacy=createAntigravityRuntime({home,env,applicationControl:controller,client:{},models:()=>[]});t.after(()=>legacy.close());
  const results=await Promise.all([controller.action({id:"antigravity",operation:"open"}),legacy.action({action:"open"},"http://127.0.0.1:2026")]);
  assert.equal(results[0].status,"opened");assert.equal(calls.filter(([kind])=>kind==="verify").length,1);assert.equal(calls.filter(([kind])=>kind==="/usr/bin/open").length,1);
  assert.deepEqual(calls[1],["/usr/bin/open",["-a",app,"--env","CLOUD_CODE_URL=http://127.0.0.1:2026/antigravity"]]);
  assert.equal(legacy.snapshot().app.status,"starting");assert.equal(controller.snapshot().antigravity.status,"starting");assert.equal(controller.busy(),false);
});

test("Windows Antigravity shares verified launch between CLI and dashboard control", async t => {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"ccdx-verified-windows-app-"));t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const env={},file=userSettingsPath({home,env});await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,JSON.stringify({gemini_antigravity_enabled:true}));
  const app=String.raw`C:\Users\fixture\AppData\Local\Programs\Antigravity\Antigravity.exe`,calls=[];
  const controller=createApplicationControl({home,env,platform:"win32",
    inspect:async()=>({apps:{antigravity:{status:"stopped",app,target:app}},processes:[]}),
    configuration:()=>({state:"configured",revision:"fixture"}),
    inspectGemini:async input=>{calls.push({verified:input.app});return {status:"stopped",app,pids:[]};},
    launchWindowsGemini:async plan=>calls.push(plan)});
  const legacy=createAntigravityRuntime({home,env,platform:"win32",applicationControl:controller,client:{},models:()=>[]});t.after(()=>legacy.close());
  const [opened,next]=await Promise.all([legacy.action({action:"open"},"http://127.0.0.1:2026"),controller.action({id:"antigravity",operation:"open"})]);
  assert.equal(opened.last_operation.status,"opened");
  assert.equal(next.status,"opening");
  assert.deepEqual(calls,[{verified:app},{status:"prepared",command:app,args:[],environment:{CLOUD_CODE_URL:"http://127.0.0.1:2026/antigravity"}}]);
});

test("an active Antigravity administrator gateway stops a CCDX launch before opening or quitting the app", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-managed-antigravity-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = {}, file = userSettingsPath({ home, env });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{"gemini_antigravity_enabled":true}');
  const app = { status: "stopped", app: "/Applications/Antigravity.app", pid: 10 };
  const controller = createApplicationControl({ home, env, platform: "darwin",
    inspect: async () => ({ apps: { antigravity: { ...app } }, processes: [] }),
    configuration: () => ({ state: "configured", revision: "test" }),
    managedGeminiGateway: async () => true,
    inspectGemini: async () => assert.fail("did not need to verify executable"),
    exec: async () => assert.fail("did not launch"),
    control: async () => assert.fail("did not quit"),
  });
  assert.equal((await controller.previewAntigravity()).status, "route_conflict");
  assert.equal((await controller.action({ id: "antigravity", operation: "open" })).status, "route_conflict");
  assert.equal((await controller.openStandaloneAntigravity(()=>assert.fail("did not prepare a second gateway"))).status, "route_conflict");
  app.status = "running";
  assert.equal((await controller.action({ id: "antigravity", operation: "restart", confirmed: true })).status, "route_conflict");
});

test("WebUI opens the standalone gateway from an explicit choice and observes only that launch",async()=>{
  const path=process.platform==="win32"?"C:\\Antigravity\\Antigravity.exe":"/Applications/Antigravity.app";
  const app={status:"stopped",app:path,pid:81};
  const calls=[];let observed=null, processExited=false;
  const controller=createApplicationControl({platform:process.platform,env:{},
    inspect:async()=>({apps:{antigravity:{...app}},processes:[]}),
    inspectGemini:async()=>({...app,wsl:false,pids:app.status==="running"?[app.pid]:[]}),
    configuration:()=>({state:"native",revision:"fixture"}),connections:async()=>[],
    managedGeminiGateway:async()=>false,
    control:async(_app,action)=>{calls.push(action);return"sent";},
    launchGatewayApp:async()=>{calls.push("gateway");app.status="running";return 81;},
    signalProcess(pid, signal) {
      assert.equal(pid, 81);assert.equal(signal, 0);
      if (processExited) throw Object.assign(new Error("process exited"), { code: "ESRCH" });
    },
  });
  const launch={available:()=>true,prepare:async()=>({observation:()=>observed})};
  assert.equal((await controller.openAntigravityFromWeb({operation:"open"},launch)).status,"launch_choice_required");
  assert.equal((await controller.openAntigravityFromWeb({operation:"open"},{...launch,mode:"gateway",available:()=>false})).status,"gateway_models_required");
  assert.deepEqual(calls,[]);
  assert.equal((await controller.openAntigravityFromWeb({operation:"open"},{...launch,mode:"gateway"})).mode,"gateway");
  assert.equal(controller.antigravityGatewayInUse(), true);
  assert.equal((await controller.check("antigravity",true)).connection,"pending");
  observed={scope:"catalog",at:new Date().toISOString()};
  const state=await controller.check("antigravity",true);
  assert.equal(state.launch_mode,"gateway");assert.equal(state.scope,"catalog");assert.equal(state.connection,"observed");
  assert.equal((await controller.openAntigravityFromWeb({operation:"open"},{...launch,preference:"google"})).status,"focused");
  assert.deepEqual(calls,["gateway","focus"]);
  app.pid=82;
  assert.equal((await controller.check("antigravity",true)).launch_mode,undefined);
  processExited=true;
  assert.equal(controller.antigravityGatewayInUse(), false);
});

test("a saved gateway preference still opens standalone when Gemini is the default macOS bundle",async()=>{
  const gemini="/Applications/Gemini.app",standalone="/Applications/Antigravity.app";
  const controller=createApplicationControl({platform:"darwin",env:{},
    inspect:async()=>({apps:{antigravity:{status:"stopped",app:gemini}},processes:[]}),
    configuration:()=>({state:"native",revision:"fixture"}),
    managedGeminiGateway:async()=>false,
    inspectGemini:async({standalone:target})=>{assert.equal(target,true);return{status:"stopped",app:standalone};},
    launchGatewayApp:async(verified)=>{assert.equal(verified.app,standalone);return 81;},
  });
  const result=await controller.openAntigravityFromWeb({operation:"open"},
    {preference:"gateway",available:()=>true,prepare:async()=>({})});
  assert.equal(result.mode,"gateway");
});

test("Windows executable launch spawns detached without shell and unrefs the child",async()=>{
  const { EventEmitter } = await import("node:events");
  const spawns = [], execs = [];
  let unrefCalled = 0;
  const controller = createApplicationControl({
    platform: "win32", env: {},
    inspect: async () => ({ apps: { claude_app: { status: "stopped", target: "C:\\Program Files\\Claude\\Claude.exe" } }, processes: [] }),
    configuration: () => ({ state: "configured", revision: "fixture" }),
    connections: async () => [],
    exec: async (...args) => { execs.push(args); return { stdout: "" }; },
    spawnApp: (target, args, options) => {
      spawns.push({ target, args, options });
      const child = new EventEmitter();
      child.unref = () => { unrefCalled += 1; };
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  const result = await controller.action({ id: "claude_app", operation: "open" });
  assert.equal(result.status, "opened");
  assert.equal(execs.length, 0);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].target, "C:\\Program Files\\Claude\\Claude.exe");
  assert.deepEqual(spawns[0].args, []);
  assert.equal(spawns[0].options.detached, true);
  assert.equal(spawns[0].options.stdio, "ignore");
  assert.equal(spawns[0].options.shell, false);
  assert.equal(unrefCalled, 1);
});
