import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import http from "node:http";
import { companyPredictionPac, startWindowsPredictionNetwork } from "../src/windows-prediction-network.mjs";
import { startWindowsHttpNetwork } from "../src/windows-http-network.mjs";

const pac = "function FindProxyForURL(url,host){if(host==='intranet')return 'DIRECT';return 'PROXY company.test:8080; PROXY backup.test:8080';}";
function fixture(t, { ready = pac, respond = true } = {}) {
  const child = new EventEmitter(), received = [], uploads = new Map();let call;
  child.stdout = new PassThrough();child.stderr = new PassThrough();child.killed = false;
  child.kill = () => { child.killed = true; };
  const emit = event => child.stdout.write(JSON.stringify(event) + "\n");
  child.stdin = new Writable({ write(bytes, _encoding, next) {
    const event = JSON.parse(bytes.toString());received.push(event);
    if (!event.op) queueMicrotask(() => emit({ type: "ready", pac: ready === null ? null : Buffer.from(ready).toString("base64") }));
    else if (event.op === "request") uploads.set(event.id, []);
    else if (event.op === "upload") { uploads.get(event.id).push(Buffer.from(event.body, "base64"));queueMicrotask(() => emit({ id: event.id, type: "upload_ack" })); }
    else if (event.op === "upload_end" && respond) queueMicrotask(() => {
      emit({ id: event.id, type: "headers", headers: "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nSet-Cookie: a=b\r\nSet-Cookie: c=d\r\n\r\n" });
      emit({ id: event.id, type: "data", body: Buffer.from("fixture reply").toString("base64") });
    });
    else if (event.op === "ack") queueMicrotask(() => emit({ id: event.id, type: "end" }));
    next();
  } });
  const spawnImpl = (command, args, options) => { call = { command, args, options };return child; };
  t.after(() => { child.stdin.destroy();child.stdout.destroy();child.stderr.destroy(); });
  return { child, emit, received, uploads, spawnImpl, get call() { return call; } };
}

test("company PAC preserves direct/proxy/backup decisions and routes only the two HTTPS hosts", () => {
  const route = runInNewContext(companyPredictionPac(pac, 12345) + "\nFindProxyForURL;", { Date: { now: () => 0 } });
  assert.equal(route("https://chatgpt.com/x", "chatgpt.com"), "PROXY 127.0.0.1:12345; PROXY ccdx-0.localhost:12345; PROXY company.test:8080; PROXY backup.test:8080");
  assert.equal(route("https://ab.chatgpt.com/x", "ab.chatgpt.com").startsWith("PROXY 127.0.0.1:12345; PROXY ccdx-0.localhost:12345;"), true);
  for (const [url, host] of [["https://copilot.test/x", "copilot.test"], ["http://chatgpt.com/x", "chatgpt.com"], ["wss://chatgpt.com/x", "chatgpt.com"]]) {
    assert.equal(route(url, host), "PROXY company.test:8080; PROXY backup.test:8080");
  }
  assert.equal(route("https://intranet/x", "intranet"), "DIRECT");
  assert.throws(() => companyPredictionPac("{broken", 1), /proxy_pac_invalid/);
  assert.throws(() => companyPredictionPac(pac, 0), /proxy_pac_invalid/);
  // Syntax validation must not execute downloaded code in Node.
  assert.doesNotThrow(() => companyPredictionPac("throw new Error('do not run');function FindProxyForURL(){return 'DIRECT';}", 1));
});

test("persistent worker streams uploads and replies, preserves cookies, and closes owned process", async t => {
  const f = fixture(t);
  const env = Object.freeze({ SYSTEMROOT: "D:\\Windows", PSMODULEPATH: "C:\\Program Files\\PowerShell\\7\\Modules;C:\\custom", CODEX_HOME: "unchanged" });
  const network = await startWindowsPredictionNetwork({ settings: { autoDetect: true }, spawnImpl: f.spawnImpl, env });
  assert.equal(network.healthy(), true);
  t.after(() => network.close());
  assert.equal(f.call.command, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(f.call.options.env.PSModulePath, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules;" + env.PSMODULEPATH);
  assert.deepEqual(Object.keys(f.call.options.env).filter(key => key.toLowerCase() === "psmodulepath"), ["PSModulePath"]);
  assert.equal(f.call.options.shell, false);assert.equal(f.call.options.windowsHide, true);
  assert.equal(f.call.args.includes("-ExecutionPolicy"), false);
  assert.equal(env.CODEX_HOME, "unchanged");
  const body = Buffer.alloc(2*1024*1024, 42);let response;
  const result = new Promise((resolve, reject) => {
    const req = network.requestImpl({ hostname: "chatgpt.com", path: "/backend-api/fixture", method: "POST", headers: { "content-length": body.length, authorization: "test-only" } }, res => {
      response = res;const chunks = [];res.on("data", chunk => chunks.push(chunk));res.on("error", reject);res.on("end", () => resolve(Buffer.concat(chunks).toString()));
    });req.on("error", reject);req.end(body);
  });
  assert.equal(await result, "fixture reply");
  assert.deepEqual(response.headers["set-cookie"], ["a=b", "c=d"]);
  assert.deepEqual(Buffer.concat(f.uploads.get(1)), body);
  assert.ok(f.received.filter(event => event.op === "upload").every(event => Buffer.from(event.body, "base64").length <= 65536));
  network.close();assert.equal(f.child.killed, true);
  assert.equal(network.healthy(), false);
});

test("M365 WinHTTP worker accepts only its inference origin and cannot send credentials to prediction hosts", async t => {
  const f = fixture(t, { ready: null });
  const network = await startWindowsHttpNetwork({ target: "m365", settings: {}, spawnImpl: f.spawnImpl, timeoutMs: 120000 });
  t.after(() => network.close());assert.equal(f.received[0].target, "m365");assert.equal(f.received[0].timeoutMs, 120000);
  for (const [hostname, pathname] of [["chatgpt.com", "/backend-api/test"], ["loki.delve.office.com", "/other"]]) {
    const req = network.requestImpl({ hostname, path: pathname, headers: { authorization: "synthetic_secret" } }, () => assert.fail());
    const rejected = once(req, "error");req.end();assert.match((await rejected)[0].message, /proxy_target_invalid/);
  }
  assert.equal(f.received.some(event => event.op === "request"), false);
  const result = new Promise((resolve, reject) => {
    const req = network.requestImpl({ hostname: "loki.delve.office.com", path: "/api/v1/llmapi/models", headers: {} }, res => {
      const chunks = [];res.on("data", chunk => chunks.push(chunk));res.on("end", () => resolve(Buffer.concat(chunks).toString()));res.on("error", reject);
    });req.on("error", reject);req.end();
  });assert.equal(await result, "fixture reply");
});

test("cancelling native worker initialization terminates the owned process", async t => {
  const f = fixture(t);f.child.stdin = new Writable({ write(_bytes, _encoding, next) { next(); } });
  const controller = new AbortController();
  const pending = startWindowsHttpNetwork({ target: "m365", settings: {}, spawnImpl: f.spawnImpl, signal: controller.signal });
  controller.abort();await assert.rejects(pending, /proxy_worker_cancelled/);assert.equal(f.child.killed, true);
});

test("custom API worker accepts only a catalog cursor on its pinned origin", async t => {
  const f = fixture(t, { ready: null }), network = await startWindowsHttpNetwork({ target: "api", apiTargets: ["https://api.test/v1/models", "https://api.test/v1/messages"], spawnImpl: f.spawnImpl });
  t.after(() => network.close());
  for (const path of ["/v1/models?after_id=a&key=x", "/v1/messages?after_id=a", "/v1/models?after_id=.."] ) {
    const req = network.requestImpl({ hostname: "api.test", path, method: "GET" }, () => assert.fail());const failed = once(req, "error");req.end();assert.match((await failed)[0].message, /proxy_target_invalid/);
  }
  const result = new Promise((resolve, reject) => {
    const req = network.requestImpl({ hostname: "api.test", path: "/v1/models?after_id=vendor%2Fmodel", method: "GET" }, res => { res.resume();res.on("end", resolve);res.on("error", reject); });req.on("error", reject);req.end();
  });await result;
  assert.equal(f.received.find(event => event.op === "request").url, "https://api.test/v1/models?after_id=vendor%2Fmodel");
});

test("worker failures, invalid targets and detection timeouts are bounded and redacted", async t => {
  const f = fixture(t, { respond: false });
  const network = await startWindowsPredictionNetwork({ settings: { pac: "https://company.test/proxy.pac" }, spawnImpl: f.spawnImpl, timeoutMs: 100 });
  t.after(() => network.close());
  const invalid = network.requestImpl({ hostname: "outside.test", path: "/" }, () => assert.fail("must not connect"));
  const rejected = once(invalid, "error");invalid.end();assert.match((await rejected)[0].message, /proxy_target_invalid/);
  const req = network.requestImpl({ hostname: "chatgpt.com", path: "/", headers: {} }, () => {});
  const timedOut = once(req, "error");req.end();assert.match((await timedOut)[0].message, /proxy_request_timeout/);
  assert.ok(f.received.some(event => event.op === "cancel"));
  const missing = fixture(t);missing.child.stdin = new Writable({ write(_bytes, _encoding, next) { next(); } });
  await assert.rejects(startWindowsPredictionNetwork({ settings: {}, spawnImpl: missing.spawnImpl, timeoutMs: 10 }), /proxy_wpad_timeout/);
  assert.equal(missing.child.killed, true);
});

test("native source uses Windows automatic routing and keeps credentials, TLS and cookie boundaries", () => {
  const source = readFileSync(new URL("../src/windows-prediction-network.cs", import.meta.url), "utf8");
  assert.match(source, /WinHttpOpen\([^;]+"CCDX native prediction",4,null,null,0\)/);
  assert.match(source, /WinHttpDetectAutoProxyConfigUrl\(3/);
  assert.match(source, /uint disable=3/);
  assert.match(source, /uint protocols=0x800/);
  assert.match(source, /active.Count>=32/);
  assert.doesNotMatch(source, /WinHttpSetCredentials|WinHttpSetDefaultProxyConfiguration|File\.Write|Console\.Error|SECURITY_FLAG_IGNORE/);
});

test("Windows HTTP worker separates startup and request timeouts, handles req.setTimeout, response events, frame errors and disables upgrades", async t => {
  const f = fixture(t, { respond: false, ready: null });
  const network = await startWindowsHttpNetwork({ target: "api", apiTargets: ["https://api.test/v1/messages"], spawnImpl: f.spawnImpl, timeoutMs: 2_000, requestTimeoutMs: 5_000 });
  t.after(() => network.close());
  assert.equal(network.requestImpl.supportsUpgrade, false);
  assert.equal(f.received[0].timeoutMs, 5_000);
  // req.setTimeout emits timeout and runs its callback.
  const timedReq = network.requestImpl({ hostname: "api.test", path: "/v1/messages", method: "POST", headers: {} });
  const timedOut = new Promise(resolve => timedReq.setTimeout(20, resolve));
  timedReq.on("error", () => {});
  timedReq.end();
  await timedOut;
  timedReq.destroy();
  // Without a callback, response event fires; an exception thrown inside req.frame fails only that request.
  const okReq = network.requestImpl({ hostname: "api.test", path: "/v1/messages", method: "POST", headers: {} });
  const responsePromise = once(okReq, "response");
  okReq.end();
  await new Promise(resolve => setImmediate(resolve));
  const okId = f.received.filter(event => event.op === "request").at(-1).id;
  f.child.stdout.write(JSON.stringify({ id: okId, type: "headers", headers: "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n" }) + "\n");
  f.child.stdout.write(JSON.stringify({ id: okId, type: "data", body: Buffer.from("ok").toString("base64") }) + "\n");
  f.child.stdout.write(JSON.stringify({ id: okId, type: "end" }) + "\n");
  const [res] = await responsePromise;
  let body = "";for await (const chunk of res) body += chunk;
  assert.equal(body, "ok");
  const badReq = network.requestImpl({ hostname: "api.test", path: "/v1/messages", method: "POST", headers: {} }, () => { throw new Error("callback boom"); });
  const badErr = once(badReq, "error");
  badReq.end();
  await new Promise(resolve => setImmediate(resolve));
  const badId = f.received.filter(event => event.op === "request").at(-1).id;
  f.child.stdout.write(JSON.stringify({ id: badId, type: "headers", headers: "HTTP/1.1 200 OK\r\n\r\n" }) + "\n");
  assert.match((await badErr)[0].message, /callback boom/);
  assert.equal(network.healthy(), true);
});

test("Windows real worker compiles and opens a native session without changing routes", { skip: process.platform !== "win32" }, async t => {
  const network = await startWindowsPredictionNetwork({ settings: { autoDetect: false, pac: "" } });
  t.after(() => network.close());assert.equal(network.script, null);
});

test("Windows native PAC fetch reads the original script and rejects missing files", { skip: process.platform !== "win32" }, async t => {
  const server = http.createServer((req, res) => {
    if (req.url !== "/company.pac") { res.writeHead(404);res.end();return; }
    res.writeHead(200, { "Content-Type": "application/x-ns-proxy-autoconfig" });res.end(pac);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const network = await startWindowsPredictionNetwork({ settings: { pac: `${address}/company.pac`, autoDetect: false } });
  t.after(() => network.close());assert.equal(network.script, pac);
  await assert.rejects(startWindowsPredictionNetwork({ settings: { pac: `${address}/missing.pac`, autoDetect: false } }), /winhttp_pac_http_error/);
});
