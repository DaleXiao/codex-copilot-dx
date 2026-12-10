import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createPredictionCertificate } from "../src/native-prediction-profile.mjs";
import { resolveNetworkRoute } from "../src/network-route.mjs";
import { createProxyAgent } from "../src/proxy-tunnel.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";

let directory, certificate;
before(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-proxy-tunnel-test-")); certificate = createPredictionCertificate(directory); });
after(() => fs.rmSync(directory, { recursive: true, force: true }));
async function listening(t, server) {
  const sockets = new Set();server.on("connection", socket => { sockets.add(socket);socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once("error", reject);server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => { for (const socket of sockets) socket.destroy();await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
function request(agent, { ca = certificate.ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: "chatgpt.com", path: "/fixture", agent, ca, headers: { authorization: "Bearer fixture-client" } }, res => {
      let body = "";res.on("data", x => body += x);res.on("end", () => resolve({ status: res.statusCode, body }));res.on("error", reject);
    });req.on("error", reject);
  });
}
async function target(t) {
  return listening(t, https.createServer(certificate, (req, res) => {
    assert.equal(req.headers["proxy-authorization"], undefined);
    assert.equal(req.headers.authorization, "Bearer fixture-client");
    res.end("through-existing-proxy");
  }));
}

test("HTTP CONNECT preserves target TLS and sends proxy credentials only to the proxy", { timeout: 5000 }, async t => {
  const targetPort = await target(t);let connects = 0;
  const proxy = http.createServer();proxy.on("connect", (req, socket, head) => {
    connects++;assert.equal(req.url, "chatgpt.com:443");assert.equal(req.headers["proxy-authorization"], "Basic "+Buffer.from("alice:secret").toString("base64"));
    const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");if (head.length) peer.write(head);socket.pipe(peer);peer.pipe(socket); });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://alice:secret@127.0.0.1:${port}` } }));t.after(() => agent.destroy());
  assert.deepEqual(await request(agent), { status: 200, body: "through-existing-proxy" });
  assert.equal(connects, 1);
  assert.equal((await request(agent)).status, 200); assert.equal(connects, 1);
});

test("proxy rejection is reported instead of silently falling back to direct", { timeout: 5000 }, async t => {
  const proxy = http.createServer();proxy.on("connect", (_req, socket) => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"));
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }));t.after(() => agent.destroy());
  await assert.rejects(request(agent), /407/);
});

test("SOCKS5 authentication and fragmented handshake preserve a verified TLS target", { timeout: 5000 }, async t => {
  const targetPort = await target(t);let authenticated = false;
  const proxy = net.createServer(socket => {
    let state = "greeting", buffer = Buffer.alloc(0);
    socket.on("data", function data(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (state === "greeting" && buffer.length >= 2 + buffer[1]) { buffer = Buffer.alloc(0);state = "auth";socket.write(Buffer.from([5]));setImmediate(() => socket.write(Buffer.from([2]))); }
      else if (state === "auth" && buffer.length >= 3 + buffer[1] + (buffer[2 + buffer[1]] || 0)) {
        assert.equal(buffer.subarray(2, 2 + buffer[1]).toString(), "alice");
        authenticated = true;buffer = Buffer.alloc(0);state = "connect";socket.write(Buffer.from([1, 0]));
      } else if (state === "connect" && buffer.length >= 7 + buffer[4]) {
        assert.equal(buffer.subarray(5, 5 + buffer[4]).toString(), "chatgpt.com");
        assert.equal(buffer.readUInt16BE(5 + buffer[4]), 443);
        socket.off("data", data);
        const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 1, 187]));socket.pipe(peer);peer.pipe(socket); });
        socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
      }
    });
  });
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `socks5://alice:secret@127.0.0.1:${port}` } }));t.after(() => agent.destroy());
  assert.equal((await request(agent)).status, 200);assert.equal(authenticated, true);
});

test("upstream TLS verification remains enforced through CONNECT", { timeout: 5000 }, async t => {
  const targetPort = await target(t);
  const proxy = http.createServer();proxy.on("connect", (_req, socket) => {
    const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");socket.pipe(peer);peer.pipe(socket); });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy), agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }));t.after(() => agent.destroy());
  await assert.rejects(request(agent, { ca: [] }), /certificate|issuer|self.signed/i);
});

test("HTTPS proxies verify both TLS layers and preserve CONNECT routing", { timeout: 10000 }, async t => {
  const caPath = path.join(directory, "proxy-ca.pem"), keyPath = path.join(directory, "proxy-key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
    "-out", caPath, "-days", "1", "-subj", "/CN=CCDX proxy fixture", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const targetPort = await target(t);let connects = 0;
  const proxy = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(caPath) });
  proxy.on("tlsClientError", () => {});
  proxy.on("connect", (req, socket) => {
    connects++;assert.equal(req.url, "chatgpt.com:443");
    const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");socket.pipe(peer);peer.pipe(socket); });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy), address = `https://127.0.0.1:${port}`;
  const rejected = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: address } }));t.after(() => rejected.destroy());
  await assert.rejects(request(rejected), /certificate|issuer|self.signed/i);
  assert.equal(connects, 0);
  const code = `import https from 'node:https';
    import {createProxyAgent} from ${JSON.stringify(new URL("../src/proxy-tunnel.mjs", import.meta.url).href)};
    import {resolveNetworkRoute} from ${JSON.stringify(new URL("../src/network-route.mjs", import.meta.url).href)};
    const agent=createProxyAgent(resolveNetworkRoute({env:{HTTPS_PROXY:${JSON.stringify(address)}}}));
    await new Promise((resolve,reject)=>{https.get({host:'chatgpt.com',path:'/fixture',agent,ca:${JSON.stringify(certificate.ca)},
      headers:{authorization:'Bearer fixture-client'}},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>{process.stdout.write(text);resolve();});res.on('error',reject);}).on('error',reject);}).finally(()=>agent.destroy());`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code],
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath }, timeout: 5000 });
  assert.equal(stdout, "through-existing-proxy");assert.equal(connects, 1);
});

test("a stalled proxy handshake is bounded and agent closure aborts pending connections", { timeout: 5000 }, async t => {
  const port = await listening(t, net.createServer(() => {}));
  const plan = resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } });
  const timeoutAgent = createProxyAgent(plan, { timeoutMs: 30 });t.after(() => timeoutAgent.destroy());
  await assert.rejects(request(timeoutAgent), /timed out/);
  const agent = createProxyAgent(plan, { timeoutMs: 3000 });
  const result = request(agent);const rejection = assert.rejects(result, /closed|reset/i);
  setTimeout(() => agent.destroy(), 20);await rejection;
});

test("API idle timeout preserves active and warm proxied requests and honors a shorter server hint", { timeout: 7000 }, async t => {
  const server = https.createServer(certificate, (req, res) => {
    res.setHeader("Keep-Alive", req.url === "/short" ? "timeout=1, max=100" : "timeout=30");
    if (req.url === "/slow") { res.write("first");setTimeout(() => res.end(" last"), 500); }
    else res.end("ok");
  });
  server.keepAliveTimeout = 5000;
  const targetPort = await listening(t, server);let connects = 0;
  const proxy = http.createServer();proxy.on("connect", (_req, socket, head) => {
    connects++;
    const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");if (head.length) peer.write(head);socket.pipe(peer);peer.pipe(socket); });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }), { freeSocketTimeoutMs: 200 });t.after(() => agent.destroy());
  const get = path => new Promise((resolve, reject) => {
    https.get({ host: "chatgpt.com", path, agent, ca: certificate.ca }, res => { let body = "";res.on("data", chunk => body += chunk);res.on("end", () => resolve(body));res.on("error", reject); }).on("error", reject);
  });
  assert.equal(await get("/first"), "ok");
  assert.equal(await get("/slow"), "first last");assert.equal(connects, 1);
  assert.equal(await get("/warm"), "ok");assert.equal(connects, 1);
  await delay(350);
  assert.equal(await get("/expired"), "ok");assert.equal(connects, 2);
  assert.equal(await get("/short"), "ok");
  assert.equal(await get("/after-short"), "ok");assert.equal(connects, 3);
});

test("expired blackholed proxy sockets are not reused and an earlier blackhole is never replayed", { timeout: 7000 }, async t => {
  let upstreamRequests = 0;
  const server = https.createServer(certificate, (_req, res) => { upstreamRequests++;res.setHeader("Keep-Alive", "timeout=30");res.end("ok"); });
  const targetPort = await listening(t, server);let connects = 0;const tunnels = [];
  const proxy = http.createServer();proxy.on("connect", (_req, socket, head) => {
    connects++;
    const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");if (head.length) peer.write(head);socket.pipe(peer);peer.pipe(socket); });
    tunnels.push({ socket, peer });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }), { freeSocketTimeoutMs: 300 });t.after(() => agent.destroy());
  const post = signal => new Promise((resolve, reject) => {
    const req = https.request({ host: "chatgpt.com", path: "/", method: "POST", agent, ca: certificate.ca, signal }, res => { res.resume();res.on("end", resolve);res.on("error", reject); });
    req.on("error", reject);req.end("synthetic");
  });
  await post();assert.equal(connects, 1);assert.equal(upstreamRequests, 1);
  const blackhole = ({ socket, peer }) => { socket.unpipe(peer);socket.on("data", () => {}); };
  blackhole(tunnels[0]);
  await assert.rejects(post(AbortSignal.timeout(80)), { name: "AbortError" });
  assert.equal(connects, 1);assert.equal(upstreamRequests, 1);
  // The aborted request destroys its socket. A fresh request establishes one connection.
  await post();assert.equal(connects, 2);assert.equal(upstreamRequests, 2);

  // A new blackholed idle socket expires before it can receive another POST.
  const lastSocket = [...agent.freeSockets[Object.keys(agent.freeSockets)[0]]][0];
  assert.ok(lastSocket);
  blackhole(tunnels[1]);
  await delay(450);assert.equal(lastSocket.destroyed, true);
  await post();assert.equal(connects, 3);assert.equal(upstreamRequests, 3);
});

test("custom API transport applies the idle policy through a verified CONNECT tunnel", { timeout: 5000 }, async t => {
  const server = https.createServer(certificate, (_req, res) => { res.setHeader("Keep-Alive", "timeout=1");res.end("ok"); });
  const targetPort = await listening(t, server);let connects = 0;
  const proxy = http.createServer();proxy.on("connect", (_req, socket, head) => {
    connects++;const peer = net.connect(targetPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");if (head.length) peer.write(head);socket.pipe(peer);peer.pipe(socket); });
    socket.on("close", () => peer.destroy());peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy), url = "https://chatgpt.com/v1/messages";
  const network = await createApiNetwork({ targets: [url], env: { HTTPS_PROXY: `http://127.0.0.1:${port}` }, platform: "linux",
    requestImpl: (options, callback) => https.request({ ...options, ca: certificate.ca }, callback) });
  t.after(() => network.close());
  for (let i = 0; i < 2; i++) assert.equal(await (await network.fetch(url, { method: "POST", body: "{}" })).text(), "ok");
  assert.equal(connects, 2);
});

test("default proxy agent bounds idle sockets and immediately destroys peer-closed sockets", { timeout: 7000 }, async t => {
  const targetPort = await target(t);
  let connects = 0;
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket, head) => {
    connects++;
    const peer = net.connect(targetPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) peer.write(head);
      socket.pipe(peer);
      peer.pipe(socket);
    });
    tunnels.push({ socket, peer });
    socket.on("close", () => peer.destroy());
    peer.on("error", () => socket.destroy());
  });
  const port = await listening(t, proxy);
  const plan = resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } });

  const agent = createProxyAgent(plan);
  t.after(() => agent.destroy());
  assert.equal((await request(agent)).status, 200);
  assert.equal(connects, 1);
  const freeList = agent.freeSockets[Object.keys(agent.freeSockets)[0]];
  assert.equal(freeList?.length, 1);
  const idleSocket = freeList[0];
  assert.ok(idleSocket.timeout > 0 && idleSocket.timeout <= 60_000, `expected bounded default idle timeout, got ${idleSocket.timeout}`);

  // Simulate peer half-close (FIN) while the socket sits idle in freeSockets.
  tunnels[0].socket.end();
  const deadline = Date.now() + 1000;
  while (!idleSocket.destroyed && Date.now() < deadline) await delay(10);
  assert.equal(idleSocket.destroyed, true, "peer-closed idle socket must be destroyed promptly");
  assert.equal(Object.keys(agent.freeSockets).length, 0);
  assert.equal((await request(agent)).status, 200);
  assert.equal(connects, 2);

  // Explicit freeSocketTimeoutMs: 0 disables only the idle timer while still dropping peer-ended sockets.
  const noTimerAgent = createProxyAgent(plan, { freeSocketTimeoutMs: 0 });
  t.after(() => noTimerAgent.destroy());
  assert.equal((await request(noTimerAgent)).status, 200);
  assert.equal(connects, 3);
  const noTimerSocket = noTimerAgent.freeSockets[Object.keys(noTimerAgent.freeSockets)[0]]?.[0];
  assert.ok(noTimerSocket);
  assert.equal(noTimerSocket.timeout, 0);
  tunnels[2].socket.end();
  const deadline2 = Date.now() + 1000;
  while (!noTimerSocket.destroyed && Date.now() < deadline2) await delay(10);
  assert.equal(noTimerSocket.destroyed, true);
  assert.equal((await request(noTimerAgent)).status, 200);
  assert.equal(connects, 4);
});

test("TLS handshake over CONNECT fails promptly if proxy closes the tunnel cleanly", { timeout: 5000 }, async t => {
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.end();
  });
  const port = await listening(t, proxy);
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }), { timeoutMs: 3000 });
  t.after(() => agent.destroy());
  const started = Date.now();
  await assert.rejects(request(agent), /closed|disconnected|socket|ECONNRESET|TLS/i);
  assert.ok(Date.now() - started < 1500, "TLS handshake should not wait for full proxy timeout on EOF");
});
