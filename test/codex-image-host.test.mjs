import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { addImageHostTool, createImageHostBridge, imageHostBaseUrl, runCodexImageHost } from "../src/codex-image-host.mjs";
import { prepareImageHostLaunch, inspectImageHostLauncher, imageHostLauncherPath } from "../src/codex-image-host-launch.mjs";
import { createClientIntegration } from "../src/client-integration.mjs";
import { controlImage } from "../src/image-control.mjs";
import { createAdapterHandler } from "../src/adapter.mjs";
import {
  ccuiAssetReceiptKey,
  ccuiAssetReceiptsDirectory,
  ccuiThreadHash,
  createCcuiAssetStore,
} from "../src/ccui/assets.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1sAAAAASUVORK5CYII=", "base64");
test("host registration preserves existing native tools and rejects namespace collisions", () => {
  const other = { type: "function", name: "keep_me", description: "", inputSchema: {} };
  const input = { dynamicTools: [other], model: "gpt-6.1-sol" };
  const output = addImageHostTool(input);
  assert.equal(output.dynamicTools[0], other);assert.equal(input.dynamicTools.length, 1);
  assert.equal(output.dynamicTools[1].name, "ccdx_images");
  assert.throws(() => addImageHostTool({ dynamicTools: [{ name: "ccdx_images" }] }), /already configured/);
  assert.equal(imageHostBaseUrl("http://127.0.0.1:1/v1"), "http://127.0.0.1:1/v1");
  for (const url of ["https://example.com/v1", "http://user:key@127.0.0.1/v1", "http://127.0.0.1/v1?key=x"]) assert.throws(() => imageHostBaseUrl(url));
});

async function fixture(t, imageFetch) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-host-test-"));t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");await fs.mkdir(workspace);
  const events = new EventEmitter(), calls = [];
  const bridge = createImageHostBridge({ baseUrl: "http://127.0.0.1:1/v1", codexHome: path.join(root, "profile"), imageEnabled: async () => true,
    sendToCodex: value => events.emit("response", value), fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      return imageFetch ? imageFetch(url, options) : Response.json({ data: [{ b64_json: png.toString("base64") }] }, { headers: { "X-CCDX-Image-Model": "gpt-image-2.5-flare" } });
    } });
  await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
  await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
  bridge.codex({ id: 2, result: { thread: { id: "thread-a", cwd: workspace } } });
  async function run(args, id = 3) {
    const waiting = once(events, "response");
    assert.equal(bridge.codex({ id, method: "item/tool/call", params: { namespace: "ccdx_images", tool: "imagegen", threadId: "thread-a", arguments: args } }), true);
    return (await waiting)[0].result;
  }
  t.after(() => bridge.close());return { root, workspace, bridge, calls, run };
}

test("native host generates and edits saved images without rewriting authentication", async t => {
  const f = await fixture(t);const auth = path.join(f.root, "auth.json");await fs.writeFile(auth, "existing authentication sentinel");
  const generated = await f.run({ mode: "generate", prompt: "Blue robot" });
  assert.equal(generated.success, true);assert.equal(generated.contentItems[0].type, "inputImage");
  const saved = JSON.parse(generated.contentItems[1].text).savedPath;
  assert.deepEqual(await fs.readFile(saved), png);
  const edited = await f.run({ mode: "edit", prompt: "Red robot" }, 4);assert.equal(edited.success, true);
  assert.equal(JSON.parse(f.calls[1].body).images[0].image_url, generated.contentItems[0].imageUrl);
  assert.notEqual(JSON.parse(edited.contentItems[1].text).savedPath, saved);
  assert.deepEqual(await fs.readFile(saved), png);assert.equal(await fs.readFile(auth, "utf8"), "existing authentication sentinel");
  const login = { id: 5, method: "account/login/start", params: { type: "chatgpt", token: "sensitive sentinel" } };
  assert.equal(await f.bridge.client(login), login);assert.equal(f.bridge.codex({ id: 9, method: "item/tool/call", params: { namespace: "codex_app", tool: "keep" } }), false);
});

test("reference inputs fail before backend dispatch and user attachments remain usable", async t => {
  const f = await fixture(t);const outside = path.join(f.root, "outside.png");await fs.writeFile(outside, png);
  assert.equal((await f.run({ mode: "edit", prompt: "Edit", referenced_image_paths: [outside] })).success, false);assert.equal(f.calls.length, 0);
  await f.bridge.client({ method: "turn/start", params: { threadId: "thread-a", input: [{ type: "localImage", path: outside }] } });
  assert.equal((await f.run({ mode: "edit", prompt: "Edit" }, 4)).success, true);
  assert.equal(f.calls.length, 1);
});

test("turn interruption cancels only the active host operation", async t => {
  const f = await fixture(t, async (_url, options) => { await new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })); });
  const waiting = f.run({ mode: "generate", prompt: "Robot" });
  await f.bridge.client({ method: "turn/interrupt", params: { threadId: "thread-a" } });
  assert.equal((await waiting).success, false);
});

test("launch files contain only executable paths and keep custom Codex routes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-launch-test-"));t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, "ChatGPT.app"), codex = path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  await fs.mkdir(path.dirname(codex), { recursive: true });await fs.writeFile(codex, "fixture");
  const executable = path.join(app, "Contents/MacOS/CodexDesktop");
  const options = { env: {}, home: root, platform: "darwin", discoverApp: async () => ({ app, executable }), exec: async () => ({ stdout: "codex-cli 0.166.0-alpha.6" }), node: "/node path/node", entry: "/project path/host.mjs" };
  const launch = await prepareImageHostLaunch(options);const source = await fs.readFile(launch.env.CODEX_CLI_PATH, "utf8");
  assert.equal(launch.executable, executable);
  assert.match(source, /'\/node path\/node'/);assert.match(source, /http:\/\/127\.0\.0\.1:2026\/v1/);assert.doesNotMatch(source, /auth\.json|token|ephemeral/);
  await assert.rejects(() => prepareImageHostLaunch({ ...options, env: { CODEX_CLI_PATH: "/user/custom-codex" } }), /custom Codex/);
  assert.equal((await prepareImageHostLaunch({ ...options, env: { CCDX_AUTO_LAUNCH: "0" } })).env.CODEX_CLI_PATH, launch.env.CODEX_CLI_PATH, "Explicit preparation is independent of automatic App launch");
});

test("the supervised launcher survives deleting a worker snapshot or the optional host entry", async t => {
  if (process.platform !== "darwin") return t.skip("macOS App wrapper");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-stable-launch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, "ChatGPT.app");
  const codex = path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  const entry = path.join(root, "installed/bin/codex-image-host.mjs");
  const worker = path.join(root, "runtime/current-old");
  await Promise.all([path.dirname(codex), path.dirname(entry), worker].map(folder => fs.mkdir(folder,{recursive:true})));
  await fs.writeFile(codex, '#!/bin/sh\nprintf "native:%s\\n" "$1"\n', {mode:0o700});
  await fs.writeFile(entry, 'console.log("stable:"+process.argv.at(-1));\n');
  const env = { CCDX_SUPERVISED_SERVICE:"1", CCDX_SUPERVISED_IMAGE_HOST_ENTRY:entry };
  const launch = await prepareImageHostLaunch({env,home:root,discoverApp:async()=>({app}),
    exec:async()=>({stdout:"codex-cli 0.166.0"})});
  await fs.rm(worker,{recursive:true});
  assert.equal(execFileSync(launch.env.CODEX_CLI_PATH,["fixture"],{encoding:"utf8"}).trim(),"stable:fixture");
  await fs.rm(entry);
  assert.equal(execFileSync(launch.env.CODEX_CLI_PATH,["fixture"],{encoding:"utf8"}).trim(),"native:fixture");
});

test("stdio pass-through preserves credential frames and stops reading when Codex exits", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-stdio-test-"));t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = path.join(root, "echo.mjs");await fs.writeFile(script, 'process.stdin.pipe(process.stdout);process.stdin.on("end",()=>process.exit(0));');
  const input = new PassThrough(), output = new PassThrough(), error = new PassThrough();let text = "";
  output.on("data", value => { text += value; });
  const running = runCodexImageHost({ codex: process.execPath, argv: [script, "app-server", "--stdio"], baseUrl: "http://127.0.0.1:1/v1", env: { ...process.env, CODEX_HOME: root }, input, output, error });
  const frame = ' {"id":1,"method":"account/login/start","params":{"token":"sensitive sentinel"}}\n';input.end(frame);
  assert.equal(await running, 0);assert.equal(text, frame);assert.equal(input.listenerCount("data"), 0);
});

test("the real host entry reads the protected image setting and fails closed", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-setting-test-"));t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = path.join(root, "echo.mjs");await fs.writeFile(script, 'process.stdin.pipe(process.stdout);process.stdin.on("end",()=>process.exit(0));');
  let state = true, reads = 0;
  const handler = createAdapterHandler({ env: {}, dashboardOptions: { home: root, env: {}, serviceControl: { snapshot() {
    reads++;if (state === "error") throw new Error("settings unavailable");return { features: { image: { enabled: state } } };
  } } } });
  const server = http.createServer(handler);await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections();await new Promise(resolve => server.close(resolve));handler.cleanup(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const existing = { type: "function", name: "existing_tool", description: "", inputSchema: {} };
  for (const [setting, experimental, registered] of [[true, true, true], [false, true, false], ["error", true, false], [true, false, false]]) {
    state = setting;const before = reads, input = new PassThrough(), output = new PassThrough(), error = new PassThrough();let text = "";
    output.on("data", chunk => { text += chunk; });
    const running = runCodexImageHost({ codex: process.execPath, argv: [script, "app-server", "--stdio"], baseUrl, env: { ...process.env, CODEX_HOME: root }, input, output, error });
    input.end([JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: experimental } } }),
      JSON.stringify({ id: 2, method: "thread/start", params: { cwd: root, dynamicTools: [existing] } })].join("\n") + "\n");
    assert.equal(await running, 0);
    const forwarded = text.trim().split("\n").map(line => JSON.parse(line)).find(frame => frame.id === 2);
    assert.deepEqual(forwarded.params.dynamicTools.map(tool => tool.name), registered ? ["existing_tool", "ccdx_images"] : ["existing_tool"]);
    assert.equal(reads - before, experimental ? 1 : 0);
  }
});

test("host evidence follows accepted initialization and thread registration, not a prepared request", async () => {
  const events = [];
  const bridge = createImageHostBridge({ baseUrl: "http://127.0.0.1:1/v1", codexHome: "/unused", imageEnabled: async () => true, onEvent: event => events.push(event) });
  await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
  assert.equal(events.length, 0);bridge.codex({ id: 1, result: { userAgent: "fixture" } });assert.equal(events[0].event, "connected");
  await bridge.client({ id: 2, method: "thread/start", params: { cwd: "/tmp" } });assert.equal(events.length, 1);
  bridge.codex({ id: 2, error: { code: -1 } });assert.equal(events.length, 1);
  await bridge.client({ id: 3, method: "thread/start", params: { cwd: "/tmp" } });
  bridge.codex({ id: 3, result: { thread: { id: "private-chat-id", cwd: "/tmp" } } });
  assert.equal(events[1].event, "registered");assert.match(events[1].thread, /^[a-f0-9]{32}$/);assert.doesNotMatch(JSON.stringify(events), /private-chat-id/);
  bridge.close();assert.equal(events.at(-1).event, "closed");
});

function fakeHost() {
  const child = new EventEmitter();child.stdin = new PassThrough();child.stdout = new PassThrough();child.stderr = new PassThrough();
  child.kill = () => { child.stdout.end();child.stderr.end();queueMicrotask(() => child.emit('close', null, 'SIGTERM'));return true; };
  return child;
}

test('host drains stdout after exit and preserves a final frame without a newline', async () => {
  const child = fakeHost(), input = new PassThrough(), output = new PassThrough();let text = '';
  output.on('data', value => { text += value; });
  const pending = runCodexImageHost({ codex: '/fixture', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output, error: new PassThrough(), spawnImpl: () => child });
  child.stdout.write('{"method":"first"}\n');child.emit('exit', 0, null);
  child.stdout.end('{"method":"last"}');child.stderr.end();child.emit('close', 0, null);
  assert.equal(await pending, 0);assert.equal(text, '{"method":"first"}\n{"method":"last"}');
  assert.equal(input.listenerCount('readable'), 0);
});

test('slow client output pauses forwarding and destination close ends the host', async () => {
  const { Writable } = await import('node:stream');
  const child = fakeHost(), input = new PassThrough();let accepted = 0;
  const output = new Writable({ highWaterMark: 16, write(_chunk, _encoding, _callback) { accepted++; } });
  const pending = runCodexImageHost({ codex: '/fixture', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output, error: new PassThrough(), spawnImpl: () => child });
  child.stdout.write(Array.from({ length: 256 }, () => JSON.stringify({ method: 'notification', data: 'a'.repeat(4096) }) + '\n').join(''));
  await new Promise(setImmediate);assert.equal(accepted, 1);assert.ok(output.writableLength < 8192);
  const rejected = assert.rejects(pending, /destination closed/);output.destroy();await rejected;
});

test('slow child input bounds the client processing queue and resumes after drain', async () => {
  const { Writable } = await import('node:stream');
  const child = fakeHost(), input = new PassThrough(), output = new PassThrough();let release, accepted = 0, blocked = true;
  child.stdin = new Writable({ highWaterMark: 16, write(_chunk, _encoding, callback) { accepted++;if (blocked) release = callback;else callback(); } });
  const pending = runCodexImageHost({ codex: '/fixture', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output, error: new PassThrough(), spawnImpl: () => child });
  input.end(Array.from({ length: 256 }, () => JSON.stringify({ method: 'pass', data: 'a'.repeat(4096) }) + '\n').join(''));
  await new Promise(setImmediate);assert.equal(accepted, 1);assert.ok(child.stdin.writableLength < 8192);
  blocked = false;release();await new Promise(resolve => child.stdin.once('finish', resolve));
  assert.equal(accepted, 256);child.stdout.end();child.stderr.end();child.emit('close', 0, null);assert.equal(await pending, 0);
});

test('a missing native binary rejects without leaving active host readers', async () => {
  const input = new PassThrough();
  await assert.rejects(runCodexImageHost({ codex: '/ccdx-missing-fixture-binary', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output: new PassThrough(), error: new PassThrough() }));
  assert.equal(input.listenerCount('readable'), 0);
});

test('stdout drain resumes in order across UTF-8 fragments and exit', async () => {
  const { Writable } = await import('node:stream');
  const child = fakeHost(), input = new PassThrough();let release, blocked = true, text = '';
  const output = new Writable({ highWaterMark: 16, write(chunk, _encoding, callback) { text += chunk;if (blocked) release = callback;else callback(); } });
  const pending = runCodexImageHost({ codex: '/fixture', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output, error: new PassThrough(), spawnImpl: () => child });
  const frame = Buffer.from('{"method":"note","text":"中文😀"}\n{"method":"tail"}');
  child.stdout.write(frame.subarray(0, 27));child.stdout.end(frame.subarray(27));
  child.emit('exit', 0, null);child.stderr.end();child.emit('close', 0, null);
  await new Promise(setImmediate);assert.equal(text.includes('tail'), false);blocked = false;release();
  assert.equal(await pending, 0);assert.equal(text, frame.toString());
});

test('closed child stdin does not discard remaining stdout during shutdown', async () => {
  const { Writable } = await import('node:stream');
  const child = fakeHost(), input = new PassThrough(), output = new PassThrough();let text = '';
  output.on('data', chunk => { text += chunk; });
  child.stdin = new Writable({ highWaterMark: 1, write(_chunk, _encoding, _callback) {} });
  const pending = runCodexImageHost({ codex: '/fixture', argv: ['app-server'], baseUrl: 'http://127.0.0.1:1/v1', input, output, error: new PassThrough(), spawnImpl: () => child });
  input.write('{"method":"request"}\n');await new Promise(setImmediate);child.stdin.destroy();
  child.stdout.end('{"method":"final"}');child.stderr.end();child.emit('close', 0, null);
  assert.equal(await pending, 0);assert.equal(text, '{"method":"final"}');
});

test("image host bridge bounds pending requests, idle threads, generated history, and clears state on close", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-bounds-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");
  await fs.mkdir(workspace);
  const responses = [], releaseFetch = Promise.withResolvers(), fetchStarted = Promise.withResolvers();
  const bridge = createImageHostBridge({
    baseUrl: "http://127.0.0.1:1/v1",
    codexHome: path.join(root, "profile"),
    imageEnabled: async () => true,
    sendToCodex: msg => responses.push(msg),
    fetchImpl: async () => {
      fetchStarted.resolve();
      await releaseFetch.promise;
      return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    },
  });
  t.after(() => { releaseFetch.resolve(); bridge.close(); });

  await bridge.client({ id: "init-0", method: "initialize", params: { capabilities: { experimentalApi: true } } });
  // Push >256 unmatched requests so oldest ("init-0") is evicted while the newest remains tracked.
  for (let i = 1; i <= 260; i++) await bridge.client({ id: `req-${i}`, method: "thread/start", params: { cwd: workspace } });
  // Register a busy thread ("t-busy") and start an in-flight tool call on it.
  await bridge.client({ id: "busy-start", method: "thread/start", params: { cwd: workspace } });
  bridge.codex({ id: "busy-start", result: { thread: { id: "t-busy", cwd: workspace } } });
  assert.equal(bridge.codex({ id: "call-busy", method: "item/tool/call", params: { namespace: "ccdx_images", tool: "imagegen", threadId: "t-busy", arguments: { mode: "generate", prompt: "busy" } } }), true);
  await fetchStarted.promise;

  // Register 70 more threads (> MAX_THREADS = 64); idle oldest ("t-1") is evicted, busy thread ("t-busy") is retained.
  for (let i = 1; i <= 70; i++) {
    await bridge.client({ id: `treq-${i}`, method: "thread/start", params: { cwd: workspace } });
    bridge.codex({ id: `treq-${i}`, result: { thread: { id: `t-${i}`, cwd: workspace } } });
  }
  // Evicted idle thread "t-1" cannot resolve relative local paths; retained "t-70" can.
  const imgFile = path.join(workspace, "a.png");
  await fs.writeFile(imgFile, png);
  // Bounded generated history (>64) keeps latest path inside t-70.
  for (let i = 0; i < 70; i++) {
    bridge.codex({ method: "item/completed", params: { threadId: "t-70", item: { type: "imageGeneration", savedPath: path.join(root, `g-${i}.png`) } } });
  }
  releaseFetch.resolve();
  while (responses.length < 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses[0].result.success, true);

  // Evicted t-1 fails edit with unknown thread context; busy thread t-busy still has context and can edit its generated image.
  const before = responses.length;
  bridge.codex({ id: "call-evicted", method: "item/tool/call", params: { namespace: "ccdx_images", tool: "imagegen", threadId: "t-1", arguments: { mode: "edit", prompt: "x" } } });
  while (responses.length === before) await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses.at(-1).result.success, false);

  const beforeBusy = responses.length;
  bridge.codex({ id: "call-busy-2", method: "item/tool/call", params: { namespace: "ccdx_images", tool: "imagegen", threadId: "t-busy", arguments: { mode: "edit", prompt: "again" } } });
  while (responses.length === beforeBusy) await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses.at(-1).result.success, true);

  // close() clears retained thread contexts too.
  bridge.close();
  const afterClose = responses.length;
  bridge.codex({ id: "call-after-close", method: "item/tool/call", params: { namespace: "ccdx_images", tool: "imagegen", threadId: "t-70", arguments: { mode: "edit", prompt: "gone" } } });
  while (responses.length === afterClose) await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses.at(-1).result.success, false);
});

test("settings probe cancels non-OK response bodies cleanly before reporting image generation disabled", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-host-probe-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let cancelled = 0;
  const bridge = createImageHostBridge({
    baseUrl: "http://127.0.0.1:1/v1",
    codexHome: path.join(root, "profile"),
    sendToCodex() {},
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      body: { cancel: async () => { cancelled++; throw new Error("cancel failed"); } },
    }),
  });
  t.after(() => bridge.close());
  await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
  const forwarded = await bridge.client({ id: 2, method: "thread/start", params: { cwd: root } });
  assert.equal(forwarded.params.dynamicTools, undefined);
  assert.equal(cancelled, 1);
});

test("inspectImageHostLauncher classifies ready, stale, transient snapshot, custom, and invalid wrappers", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-inspect-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(root, "cfg") };
  const app = path.join(root, "O'App.app");
  const codex = path.join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  const stableEntry = path.join(root, "stable/bin/codex-image-host.mjs");
  const snapDir = path.join(root, ".local/share/codex-copilot-dx/runtime/current-684f2b");
  const snapEntry = path.join(snapDir, "codex-copilot-dx/bin/codex-image-host.mjs");
  for (const file of [codex, stableEntry, snapEntry]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "fixture");
  }

  assert.equal(inspectImageHostLauncher({ home: root, env, platform: "linux" }).status, "not_applicable");
  assert.equal(inspectImageHostLauncher({ home: root, env, platform: "darwin" }).status, "missing");

  const launch = await prepareImageHostLaunch({
    home: root, env, platform: "darwin", node: process.execPath, entry: stableEntry,
    discoverApp: async () => ({ app }), exec: async () => ({ stdout: "codex-cli 0.166.0" }),
  });
  const ready = inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry });
  assert.equal(ready.status, "ready");
  assert.equal(ready.valid, true);
  assert.equal(ready.host_check, true);
  assert.equal(ready.entry, stableEntry);
  assert.equal(ready.codex, codex);

  // Legacy 4-line owned wrapper remains recognized with host_check: false
  const q = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const legacyWrapper = "#!/bin/sh\n# CCDX native image host\n"
    + `if [ -f ${q(stableEntry)} ]; then\n`
    + `  exec ${q(process.execPath)} ${q(stableEntry)} '--codex' ${q(codex)} '--base-url' 'http://127.0.0.1:2026/v1' '--' "$@"\n`
    + `fi\n`
    + `exec ${q(codex)} "$@"\n`;
  await fs.writeFile(launch.env.CODEX_CLI_PATH, legacyWrapper, { mode: 0o700 });
  const legacyInspected = inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry });
  assert.equal(legacyInspected.status, "ready");
  assert.equal(legacyInspected.valid, true);
  assert.equal(legacyInspected.host_check, false);
  assert.equal(legacyInspected.codex, codex);
  // Restore current wrapper for subsequent assertions
  await prepareImageHostLaunch({
    home: root, env, platform: "darwin", node: process.execPath, entry: stableEntry,
    discoverApp: async () => ({ app }), exec: async () => ({ stdout: "codex-cli 0.166.0" }),
  });

  // Port mismatch -> stale_base_url
  assert.equal(inspectImageHostLauncher({ home: root, env, platform: "darwin", port: 9999, entry: stableEntry }).status, "stale_base_url");

  // Wrapper pinned to transient runtime snapshot -> stale_entry + runtime_snapshot recorded
  await prepareImageHostLaunch({
    home: root, env, platform: "darwin", node: process.execPath, entry: snapEntry,
    discoverApp: async () => ({ app }), exec: async () => ({ stdout: "codex-cli 0.166.0" }),
  });
  const transient = inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry });
  assert.equal(transient.status, "stale_entry");
  assert.equal(transient.valid, false);
  assert.equal(transient.runtime_snapshot, path.resolve(snapDir));

  // Missing entry -> stale_entry
  await fs.rm(snapEntry);
  assert.equal(inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry }).status, "stale_entry");

  // Invalid CCDX wrapper body -> invalid
  await fs.writeFile(launch.env.CODEX_CLI_PATH, "#!/bin/sh\n# CCDX native image host\nbroken\n");
  assert.equal(inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry }).status, "invalid");

  // Custom wrapper -> custom
  await fs.writeFile(launch.env.CODEX_CLI_PATH, "#!/bin/sh\nexec /custom/codex \"$@\"\n");
  const custom = inspectImageHostLauncher({ home: root, env, platform: "darwin", entry: stableEntry });
  assert.equal(custom.status, "custom");
  assert.equal(custom.owned, false);

  // controlImage("check") exposes launcher diagnostics alongside launcher_present
  const checked = await controlImage("check", {
    home: root, env, platform: "darwin",
    connection: async () => ({ state: "verified" }),
    readSummary: () => ({ enabled: true, configured: true }),
    inspectLauncher: () => ({ exists: true, owned: true, valid: false, status: "stale_entry" }),
    inspect: async () => ({ status: "stopped" }),
  });
  assert.equal(checked.launcher_present, true);
  assert.equal(checked.launcher.status, "stale_entry");

  // createClientIntegration.refreshImageHostLauncher refreshes stale owned wrappers regardless of auto-launch
  let prepareCalls = 0;
  const integration = createClientIntegration({
    port: 2026, host: "127.0.0.1",
    inspectImageLauncher: () => ({ applicable: true, exists: true, owned: true, valid: false, status: "stale_entry" }),
    prepareImageLauncher: async () => { prepareCalls++; return { env: { CODEX_CLI_PATH: imageHostLauncherPath({ home: root, env }) } }; },
  });
  await integration.refreshImageHostLauncher({ home: root, env, platform: "darwin" });
  assert.equal(prepareCalls, 1);

  let skippedCalls = 0;
  const cleanIntegration = createClientIntegration({
    port: 2026, host: "127.0.0.1",
    inspectImageLauncher: () => ({ applicable: true, exists: true, owned: true, valid: true, status: "ready" }),
    prepareImageLauncher: async () => { skippedCalls++; return null; },
  });
  await cleanIntegration.refreshImageHostLauncher({ home: root, env, platform: "darwin" });
  assert.equal(skippedCalls, 0);
});

test("host retries undelivered connected report when CCDX starts after Codex and stops once delivered", async () => {
  const child = fakeHost(), input = new PassThrough(), output = new PassThrough();
  const attempts = [];
  const delivered = Promise.withResolvers();
  // Production retry timer stays unreferenced; keep this in-memory test event loop
  // alive with a bounded referenced timeout until delivery or timeout.
  let guard;
  const deliveredWithin = Promise.race([
    delivered.promise,
    new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("Timed out waiting for connected retry")), 5000); }),
  ]).finally(() => clearTimeout(guard));
  const pending = runCodexImageHost({
    codex: "/fixture",
    argv: ["app-server", "--stdio"],
    baseUrl: "http://127.0.0.1:2026/v1",
    input,
    output,
    error: new PassThrough(),
    spawnImpl: () => child,
    reportRetryDelaysMs: [15, 15],
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      attempts.push(payload.evidence.event);
      if (payload.evidence.event === "connected" && attempts.length < 3) {
        throw new Error("ECONNREFUSED");
      }
      if (payload.evidence.event === "connected") delivered.resolve();
      return Response.json({ ok: true });
    },
  });
  input.write(JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } }) + "\n");
  await new Promise(setImmediate);
  child.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fixture" } }) + "\n");
  await deliveredWithin;
  // Wait longer than another retry interval to prove retries stopped after delivery.
  await new Promise(resolve => setTimeout(resolve, 60));
  const connectedCount = attempts.filter(event => event === "connected").length;
  assert.equal(connectedCount, 3);
  input.end();
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 0, null);
  assert.equal(await pending, 0);
});

test("host stops retrying after bounded delays and re-reports connected after a cold CCDX restart", async () => {
  const child = fakeHost(), input = new PassThrough(), output = new PassThrough();
  const connectedPosts = [];
  let ccdxOnline = false;
  let knownHosts = [];
  const reconnected = Promise.withResolvers();
  let guard;
  const reconnectedWithin = () => Promise.race([
    reconnected.promise,
    new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("Timed out waiting for cold-restart reconnect")), 5000); }),
  ]).finally(() => clearTimeout(guard));
  const pending = runCodexImageHost({
    codex: "/fixture",
    argv: ["app-server", "--stdio"],
    baseUrl: "http://127.0.0.1:2026/v1",
    input,
    output,
    error: new PassThrough(),
    spawnImpl: () => child,
    reportRetryDelaysMs: [10, 10],
    fetchImpl: async (url, options = {}) => {
      if ((options.method || "GET") === "GET" && String(url).endsWith("/_ccdx/ui/settings")) {
        return Response.json({
          features: {
            image: {
              enabled: true,
              runtime: { connected: knownHosts.length > 0, hosts: knownHosts },
            },
          },
        });
      }
      const payload = JSON.parse(options.body);
      if (payload.evidence.event === "connected") {
        connectedPosts.push(payload.evidence.id);
        if (!ccdxOnline) throw new Error("ECONNREFUSED");
        knownHosts = [{ id: payload.evidence.id, pid: payload.evidence.pid, connected: true }];
        reconnected.resolve();
      }
      return Response.json({ ok: true });
    },
  });
  input.write(JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } }) + "\n");
  await new Promise(setImmediate);
  child.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fixture" } }) + "\n");
  // Wait well past 10 + 10 ms to verify retries stop after 1 initial + 2 retries = 3 attempts.
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(connectedPosts.length, 3);

  // CCDX restarts cold with empty runtime.hosts; next thread/start settings probe triggers a fresh connected report.
  ccdxOnline = true;
  knownHosts = [];
  input.write(JSON.stringify({ id: 2, method: "thread/start", params: { cwd: "/tmp" } }) + "\n");
  await reconnectedWithin();
  assert.equal(connectedPosts.length, 4);

  // A subsequent thread/start sees this hostId already in runtime.hosts and does not spam connected reports.
  input.write(JSON.stringify({ id: 3, method: "thread/start", params: { cwd: "/tmp" } }) + "\n");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(connectedPosts.length, 4);

  input.end();
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 0, null);
  assert.equal(await pending, 0);
});

test("runCodexImageHost reports host source, strips CCDX_IMAGE_HOST_SOURCE from child env, and re-reports after cold restart while idle", async () => {
  for (const [envValue, expectedSource] of [[undefined, "session"], ["ccdx_launch", "ccdx_launch"]]) {
    const child = fakeHost();
    const input = new PassThrough(), output = new PassThrough();
    let spawnedEnv = null;
    const reports = [];
    let knownHosts = [];
    let settingsProbes = 0;
    const reconnected = Promise.withResolvers();
    let guard;
    const pending = runCodexImageHost({
      codex: "/fake/codex",
      argv: ["app-server"],
      baseUrl: "http://127.0.0.1:2026/v1",
      env: envValue ? { CCDX_IMAGE_HOST_SOURCE: envValue } : {},
      input,
      output,
      error: new PassThrough(),
      spawnImpl: (_cmd, _args, opts) => { spawnedEnv = opts.env; return child; },
      reportRetryDelaysMs: [10],
      keepaliveIntervalMs: 30,
      fetchImpl: async (url, options = {}) => {
        if ((options.method || "GET") === "GET" && String(url).endsWith("/_ccdx/ui/settings")) {
          settingsProbes++;
          return Response.json({
            features: {
              image: {
                enabled: true,
                runtime: { connected: knownHosts.length > 0, hosts: knownHosts },
              },
            },
          });
        }
        const payload = JSON.parse(options.body);
        reports.push(payload.evidence);
        if (payload.evidence.event === "connected") {
          knownHosts = [{ id: payload.evidence.id, pid: payload.evidence.pid, connected: true, source: payload.evidence.source }];
          if (reports.filter(entry => entry.event === "connected").length >= 2) reconnected.resolve();
        }
        return Response.json({ ok: true });
      },
    });
    input.write(JSON.stringify({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } }) + "\n");
    await new Promise(setImmediate);
    child.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fixture" } }) + "\n");
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal("CCDX_IMAGE_HOST_SOURCE" in spawnedEnv, false);
    assert.equal(reports.filter(entry => entry.event === "connected").length, 1);
    assert.equal(reports[0].source, expectedSource);

    // Simulate a cold CCDX restart (runtime.hosts wiped) with ZERO chat/thread activity.
    knownHosts = [];
    await Promise.race([
      reconnected.promise,
      new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("timed out waiting for idle keepalive reconnect")), 1500); }),
    ]).finally(() => clearTimeout(guard));
    assert.ok(settingsProbes >= 1);
    assert.equal(reports.filter(entry => entry.event === "connected").length, 2);
    assert.equal(reports.at(-1).source, expectedSource);

    input.end();
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0, null);
    assert.equal(await pending, 0);
  }
});

test("native host writes 0o600 CCUI asset receipts when callId is present and integrates with createCcuiAssetStore", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-receipt-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");
  const codexHome = path.join(root, "profile");
  await fs.mkdir(workspace);
  const events = new EventEmitter();
  const bridge = createImageHostBridge({
    baseUrl: "http://127.0.0.1:1/v1",
    codexHome,
    imageEnabled: async () => true,
    now: () => 1700000001234,
    sendToCodex: value => events.emit("response", value),
    fetchImpl: async () => Response.json(
      { data: [{ b64_json: png.toString("base64") }] },
      { headers: { "X-CCDX-Image-Model": "gpt-image-2" } },
    ),
  });
  t.after(() => bridge.close());

  await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
  await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
  bridge.codex({ id: 2, result: { thread: { id: "thread-secret-id", cwd: workspace } } });

  const invoke = async (id, extraParams) => {
    const waiting = once(events, "response");
    assert.equal(bridge.codex({
      id,
      method: "item/tool/call",
      params: {
        namespace: "ccdx_images",
        tool: "imagegen",
        threadId: "thread-secret-id",
        arguments: { mode: "generate", prompt: "Sensitive prompt sentinel" },
        ...extraParams,
      },
    }), true);
    return (await waiting)[0].result;
  };

  // 1. With params.callId: writes 0o600 receipt with exact schema and no raw threadId/prompt/path
  const res1 = await invoke(3, { callId: "call_native_1" });
  assert.equal(res1.success, true);
  const { savedPath: saved1 } = JSON.parse(res1.contentItems[1].text);
  const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
  const receiptsDir = ccuiAssetReceiptsDirectory(generatedRoot);
  const expectedKey = ccuiAssetReceiptKey(ccuiThreadHash("thread-secret-id"), "call_native_1", path.basename(saved1));
  const receiptPath = path.join(receiptsDir, expectedKey);
  const receiptRaw = await fs.readFile(receiptPath, "utf8");
  assert.ok(!receiptRaw.includes("thread-secret-id"));
  assert.ok(!receiptRaw.includes("Sensitive prompt sentinel"));
  assert.ok(!receiptRaw.includes(root));
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(receiptPath)).mode & 0o777, 0o600);
  }
  const receipt = JSON.parse(receiptRaw);
  assert.deepEqual(Object.keys(receipt).sort(), [
    "callId",
    "createdAt",
    "fileName",
    "namespace",
    "sha256",
    "threadHash",
    "tool",
    "version",
  ]);
  assert.equal(receipt.version, 1);
  assert.equal(receipt.namespace, "ccdx_images");
  assert.equal(receipt.tool, "imagegen");
  assert.equal(receipt.threadHash, ccuiThreadHash("thread-secret-id"));
  assert.equal(receipt.callId, "call_native_1");
  assert.equal(receipt.fileName, path.basename(saved1));
  assert.equal(receipt.createdAt, 1700000001234);

  // 2. With params.call_id (snake_case fallback): also writes verifiable receipt
  const res2 = await invoke(4, { call_id: "call_native_snake" });
  assert.equal(res2.success, true);
  const { savedPath: saved2 } = JSON.parse(res2.contentItems[1].text);

  // 3. Without callId: still succeeds, writes NO receipt
  const beforeFiles = (await fs.readdir(receiptsDir)).length;
  const res3 = await invoke(5, {});
  assert.equal(res3.success, true);
  const { savedPath: saved3 } = JSON.parse(res3.contentItems[1].text);
  assert.equal((await fs.readdir(receiptsDir)).length, beforeFiles);

  // 4. Seamless verification through createCcuiAssetStore
  const store = createCcuiAssetStore({ env: { CODEX_HOME: codexHome } });
  const sameThreadPanel = { scope: { sourceScope: "codex", sessionId: "session:thread-secret-id" } };
  store.registerPaths(sameThreadPanel, [
    { callId: "call_native_1", savedPath: saved1 },
    { callId: "call_native_snake", savedPath: saved2 },
    { callId: "call_forged", savedPath: saved3 },
  ]);
  assert.equal(sameThreadPanel.assets.size, 2);
  assert.ok(await store.readAsset(sameThreadPanel, saved1));
  assert.ok(await store.readAsset(sameThreadPanel, saved2));
  assert.equal(store.resolveRef(sameThreadPanel, saved3), null);

  const otherThreadPanel = { scope: { sourceScope: "codex", sessionId: "session:other-thread" } };
  store.registerPaths(otherThreadPanel, [{ callId: "call_native_1", savedPath: saved1 }]);
  assert.equal(otherThreadPanel.assets?.size ?? 0, 0);
});

test("native host preserves generated image when receipt storage fails while keeping CCUI fail-closed, and cleans both on abort", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ccdx-image-receipt-abort-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");
  await fs.mkdir(workspace);

  // Part A1: receipt storage hits a normal I/O error (.receipts blocked by a regular file) ->
  // native image still displays and persists on disk, while CCUI still refuses registration.
  {
    const codexHome = path.join(root, "profile-io-fail");
    const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
    await fs.mkdir(generatedRoot, { recursive: true });
    await fs.writeFile(ccuiAssetReceiptsDirectory(generatedRoot), "not-a-directory");

    const events = new EventEmitter();
    const bridge = createImageHostBridge({
      baseUrl: "http://127.0.0.1:1/v1",
      codexHome,
      imageEnabled: async () => true,
      sendToCodex: value => events.emit("response", value),
      fetchImpl: async () => Response.json({ data: [{ b64_json: png.toString("base64") }] }),
    });
    t.after(() => bridge.close());
    await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
    await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
    bridge.codex({ id: 2, result: { thread: { id: "thread-io-fail", cwd: workspace } } });

    const waiting = once(events, "response");
    bridge.codex({
      id: 3,
      method: "item/tool/call",
      params: { namespace: "ccdx_images", tool: "imagegen", threadId: "thread-io-fail", callId: "call_io_1", arguments: { mode: "generate", prompt: "Keep native image" } },
    });
    const [{ result }] = await waiting;
    assert.equal(result.success, true, "native imagegen must still deliver the generated image when receipt storage fails");
    assert.equal(result.contentItems[0].type, "inputImage");
    const { savedPath } = JSON.parse(result.contentItems[1].text);
    assert.deepEqual(await fs.readFile(savedPath), png, "generated image must remain on disk when receipt storage fails");

    const store = createCcuiAssetStore({ env: { CODEX_HOME: codexHome } });
    const panel = { scope: { sourceScope: "codex", sessionId: "session:thread-io-fail" } };
    store.registerPaths(panel, [{ callId: "call_io_1", savedPath }]);
    assert.equal(panel.assets?.size ?? 0, 0, "CCUI must continue rejecting receiptless images");
    assert.equal(store.resolveRef(panel, savedPath), null);
    assert.equal(await store.readAsset(panel, savedPath), null);
  }

  // Part A2: symlinked .receipts dir -> native image still succeeds, nothing written outside, CCUI fails closed
  {
    const codexHome = path.join(root, "profile-fail");
    const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
    const outsideDir = path.join(root, "outside-receipts");
    await fs.mkdir(generatedRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, ccuiAssetReceiptsDirectory(generatedRoot));

    const events = new EventEmitter();
    const bridge = createImageHostBridge({
      baseUrl: "http://127.0.0.1:1/v1",
      codexHome,
      imageEnabled: async () => true,
      sendToCodex: value => events.emit("response", value),
      fetchImpl: async () => Response.json({ data: [{ b64_json: png.toString("base64") }] }),
    });
    t.after(() => bridge.close());
    await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
    await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
    bridge.codex({ id: 2, result: { thread: { id: "thread-fail", cwd: workspace } } });

    const waiting = once(events, "response");
    bridge.codex({
      id: 3,
      method: "item/tool/call",
      params: { namespace: "ccdx_images", tool: "imagegen", threadId: "thread-fail", callId: "call_fail_1", arguments: { mode: "generate", prompt: "Fail" } },
    });
    const [{ result }] = await waiting;
    assert.equal(result.success, true, "native imagegen still succeeds even when .receipts is rejected");
    const { savedPath } = JSON.parse(result.contentItems[1].text);
    assert.deepEqual(await fs.readFile(savedPath), png);
    assert.deepEqual(await fs.readdir(outsideDir), [], "receipt must not be written through symlinked .receipts");

    const store = createCcuiAssetStore({ env: { CODEX_HOME: codexHome } });
    const panel = { scope: { sourceScope: "codex", sessionId: "session:thread-fail" } };
    store.registerPaths(panel, [{ callId: "call_fail_1", savedPath }]);
    assert.equal(panel.assets?.size ?? 0, 0, "CCUI must reject images with no valid receipt");
  }

  // Part B: user abort occurs right as receipt is written -> BOTH image and receipt are unlinked
  {
    const codexHome = path.join(root, "profile-abort");
    const generatedRoot = path.join(codexHome, "generated_images", "ccdx");
    const events = new EventEmitter();
    let nowCalls = 0;
    let bridge;
    bridge = createImageHostBridge({
      baseUrl: "http://127.0.0.1:1/v1",
      codexHome,
      imageEnabled: async () => true,
      now: () => {
        nowCalls += 1;
        if (nowCalls === 2) {
          // Interrupt after savedPath has been written, right as writeCcuiAssetReceipt is invoked.
          bridge.client({ method: "turn/interrupt", params: { threadId: "thread-abort" } });
        }
        return 1700000005000 + nowCalls;
      },
      sendToCodex: value => events.emit("response", value),
      fetchImpl: async () => Response.json({ data: [{ b64_json: png.toString("base64") }] }),
    });
    t.after(() => bridge.close());
    await bridge.client({ id: 1, method: "initialize", params: { capabilities: { experimentalApi: true } } });
    await bridge.client({ id: 2, method: "thread/start", params: { cwd: workspace } });
    bridge.codex({ id: 2, result: { thread: { id: "thread-abort", cwd: workspace } } });

    const waiting = once(events, "response");
    bridge.codex({
      id: 3,
      method: "item/tool/call",
      params: { namespace: "ccdx_images", tool: "imagegen", threadId: "thread-abort", callId: "call_abort_1", arguments: { mode: "generate", prompt: "Abort" } },
    });
    const [{ result }] = await waiting;
    assert.equal(result.success, false);
    assert.equal(nowCalls, 2);
    const threadDir = path.join(generatedRoot, ccuiThreadHash("thread-abort"));
    assert.deepEqual(await fs.readdir(threadDir), [], "saved image must be unlinked on abort");
    assert.deepEqual(await fs.readdir(ccuiAssetReceiptsDirectory(generatedRoot)), [], "host receipt must also be unlinked on abort");
  }
});
