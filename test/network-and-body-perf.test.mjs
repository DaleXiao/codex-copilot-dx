import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createCopilotNetwork } from "../src/copilot-network.mjs";
import { createProxyAgent } from "../src/proxy-tunnel.mjs";
import { resolveNetworkRoute } from "../src/network-route.mjs";
import { createPredictionCertificate } from "../src/native-prediction-profile.mjs";
import { createCopilotClient, fetchCopilotUpstream } from "../src/copilot.mjs";
import { createApiNetwork } from "../src/providers/api-network.mjs";
import { readJsonBody } from "../src/http-transport.mjs";
import { SOURCE_HTTP_CONTEXT } from "../src/source-response.mjs";
import { upstreamProvenNotSent } from "../src/source-transport.mjs";

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function listening(t, server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

test("copilot-network: proactive pre-expiry revalidation refreshes warm pool with zero blocking and singleflight deduplication", async () => {
  let clock = 0, builds = 0, retires = 0, probes = 0, unchanged = true;
  let probeGate = null;
  const fetch = createCopilotNetwork({
    now: () => clock,
    env: {},
    create: async () => {
      const id = ++builds;
      return {
        healthy: () => true,
        routeUnchanged: async () => {
          probes++;
          if (probeGate) await probeGate.promise;
          return unchanged;
        },
        fetch: async () => Response.json({ id }),
        retire: () => { retires++; },
      };
    },
  });
  const request = () => fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });

  // Cold start at t=0 (expires=30_000).
  assert.equal((await (await request()).json()).id, 1);
  assert.equal(builds, 1);
  assert.equal(probes, 0);

  // Outside proactive window (t=15_000 < 20_000): no background probe.
  clock = 15_000;
  assert.equal((await (await request()).json()).id, 1);
  assert.equal(probes, 0);

  // Inside proactive window (t=22_000 in [20_000, 30_000)):
  // concurrent requests resolve immediately while one singleflight probe is pending.
  probeGate = Promise.withResolvers();
  clock = 22_000;
  const responses = await Promise.all([request(), request(), request()]);
  assert.deepEqual(await Promise.all(responses.map(r => r.json())), [{ id: 1 }, { id: 1 }, { id: 1 }]);
  assert.equal(probes, 1, "concurrent callers must share one proactive revalidation probe");
  assert.equal(builds, 1);
  assert.equal(retires, 0);

  // Resolve the background probe -> expiry rolls forward to 22_000 + 30_000 = 52_000.
  probeGate.resolve();
  probeGate = null;
  await flushMicrotasks();

  // Past the original 30s expiry (t=35_000 < 42_000): still warm with zero blocking or extra probes.
  clock = 35_000;
  assert.equal((await (await request()).json()).id, 1);
  assert.equal(probes, 1);
  assert.equal(builds, 1);
  assert.equal(retires, 0);
});

test("copilot-network: proactive background revalidation swaps pool and retires old transport on route change", async () => {
  let clock = 0, builds = 0, retires = 0, unchanged = true;
  const used = [];
  const fetch = createCopilotNetwork({
    now: () => clock,
    env: {},
    create: async () => {
      const id = ++builds;
      return {
        healthy: () => true,
        routeUnchanged: async () => unchanged,
        fetch: async () => {
          used.push(id);
          return Response.json({ id });
        },
        retire: () => { retires++; },
      };
    },
  });
  const request = () => fetch("https://example.test/responses", { method: "POST", body: "fixture" });

  await request();
  assert.deepEqual(used, [1]);

  unchanged = false;
  clock = 22_000;
  // Dispatches immediately on still-valid pool #1 while background swap builds pool #2.
  await request();
  assert.deepEqual(used, [1, 1]);

  await flushMicrotasks();
  assert.equal(builds, 2);
  assert.equal(retires, 1);

  // Subsequent request immediately routes through pool #2.
  clock = 23_000;
  await request();
  assert.deepEqual(used, [1, 1, 2]);
});

test("copilot-network: expired caller joins in-flight proactive revalidation and honors caller abort", async () => {
  let clock = 0, builds = 0, retires = 0, probes = 0, unchanged = false;
  const probeGate = Promise.withResolvers();
  const fetch = createCopilotNetwork({
    now: () => clock,
    env: {},
    create: async () => {
      const id = ++builds;
      return {
        healthy: () => true,
        routeUnchanged: async () => {
          probes++;
          await probeGate.promise;
          return unchanged;
        },
        fetch: async () => Response.json({ id }),
        retire: () => { retires++; },
      };
    },
  });

  await fetch("https://example.test/responses", { method: "POST", body: "fixture" });
  assert.equal(builds, 1);

  // Trigger proactive background revalidation at t=25_000.
  clock = 25_000;
  assert.equal((await (await fetch("https://example.test/responses", { method: "POST", body: "fixture" })).json()).id, 1);
  assert.equal(probes, 1);

  // Advance past hard expiry while the proactive check is still running.
  clock = 31_000;
  const controller = new AbortController();
  const abortedCaller = fetch("https://example.test/responses", { method: "POST", body: "fixture", signal: controller.signal });
  const waitingCaller = fetch("https://example.test/responses", { method: "POST", body: "fixture" });
  await Promise.resolve();
  assert.equal(probes, 1, "expired callers must join the in-flight revalidation instead of spawning a duplicate probe");

  // Aborting one waiter rejects only that waiter with proven-unsent AbortError.
  controller.abort();
  await assert.rejects(abortedCaller, err => err?.name === "AbortError" && upstreamProvenNotSent(err));

  // Complete the shared revalidation -> waiting caller receives the new pool #2.
  probeGate.resolve();
  assert.equal((await (await waitingCaller).json()).id, 2);
  assert.equal(builds, 2);
  assert.equal(retires, 1);
});

test("copilot-network: proactive revalidation failure avoids unhandled rejections, backs off until expiry, and fails closed at expiry", async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let clock = 0, builds = 0, probes = 0, failCreate = false;
  const fetch = createCopilotNetwork({
    now: () => clock,
    env: {},
    create: async () => {
      if (failCreate) throw Object.assign(new Error("dynamic PAC unsupported"), { code: "proxy_dynamic_unsupported" });
      const id = ++builds;
      return {
        healthy: () => true,
        routeUnchanged: async () => { probes++; return false; },
        fetch: async () => Response.json({ id }),
        retire() {},
      };
    },
  });
  const request = () => fetch("https://example.test/chat/completions", { method: "POST", body: "fixture" });

  await request();
  assert.equal(builds, 1);

  // Trigger proactive failure inside [20_000, 30_000): request succeeds, no unhandled rejection, expiry is NOT extended.
  failCreate = true;
  clock = 22_000;
  assert.equal((await request()).status, 200);
  await flushMicrotasks();
  assert.equal(probes, 1);
  assert.equal(unhandled.length, 0);

  // Subsequent pre-expiry request does not spin-retry proactive probes.
  clock = 26_000;
  assert.equal((await request()).status, 200);
  await flushMicrotasks();
  assert.equal(probes, 1);

  // Once hard expiry (30_000) is reached, foreground fails closed with proven-unsent error.
  clock = 30_000;
  await assert.rejects(request(), err => err?.code === "proxy_dynamic_unsupported" && upstreamProvenNotSent(err));
  assert.equal(unhandled.length, 0);
});

test("proxy-tunnel: increases maxFreeSockets to 8 and enables TCP_NODELAY on CONNECT tunnels and direct sockets", { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-proxy-perf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = createPredictionCertificate(dir);

  const inFlight = [];
  const releaseTarget = Promise.withResolvers();
  const targetPort = await listening(t, https.createServer(cert, async (_req, res) => {
    inFlight.push(true);
    if (inFlight.length < 8) await releaseTarget.promise;
    else releaseTarget.resolve();
    res.end("ok");
  }));

  let connects = 0;
  const proxy = http.createServer();
  proxy.on("connect", (_req, socket, head) => {
    connects++;
    const peer = net.connect(targetPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) peer.write(head);
      socket.pipe(peer);
      peer.pipe(socket);
    });
    socket.on("close", () => peer.destroy());
    peer.on("error", () => socket.destroy());
  });
  const proxyPort = await listening(t, proxy);

  const setNoDelaySpy = t.mock.method(net.Socket.prototype, "setNoDelay");
  const agent = createProxyAgent(resolveNetworkRoute({ env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` } }));
  t.after(() => agent.destroy());

  assert.equal(agent.maxFreeSockets, 8);
  assert.equal(agent.maxSockets, 32);
  assert.equal(agent.keepAlive, true);

  const get = targetAgent => new Promise((resolve, reject) => {
    const req = https.get({ host: "chatgpt.com", path: "/pool", agent: targetAgent, ca: cert.ca }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });

  // 8 concurrent requests open 8 tunnels and all 8 stay pooled in freeSockets.
  const batch = await Promise.all(Array.from({ length: 8 }, () => get(agent)));
  assert.equal(batch.every(r => r.status === 200 && r.body === "ok"), true);
  assert.equal(connects, 8);
  const freeSockets = Object.values(agent.freeSockets).flat();
  assert.equal(freeSockets.length, 8, "all 8 idle sockets must be retained up to maxFreeSockets=8");
  assert.ok(setNoDelaySpy.mock.calls.some(call => call.arguments[0] === true), "CONNECT tunnel sockets must call setNoDelay(true)");

  // Follow-up request reuses an idle pooled socket without opening a 9th tunnel.
  assert.equal((await get(agent)).status, 200);
  assert.equal(connects, 8);

  // Direct (no-proxy) agent sockets also enable TCP_NODELAY.
  const directPort = await listening(t, https.createServer(cert, (_req, res) => res.end("direct")));
  const directAgent = createProxyAgent(resolveNetworkRoute({ env: {} }));
  t.after(() => directAgent.destroy());
  setNoDelaySpy.mock.resetCalls();
  const directRes = await new Promise((resolve, reject) => {
    https.get({ host: "127.0.0.1", port: directPort, servername: "chatgpt.com", path: "/", agent: directAgent, ca: cert.ca }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
    }).on("error", reject);
  });
  assert.deepEqual(directRes, { status: 200, body: "direct" });
  assert.ok(setNoDelaySpy.mock.calls.some(call => call.arguments[0] === true), "direct sockets must enable setNoDelay(true)");
});

test("copilot-client: encodes large (>= 65536 char) chatCompletions and responses bodies once to UTF-8 Buffer", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-body-buf-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenPath = path.join(home, "codex", "github_token");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, "ghu_fixture", { mode: 0o600 });

  const originalLog = console.log;
  console.log = () => {};
  t.after(() => { console.log = originalLog; });

  const client = createCopilotClient({
    profile: "codex",
    tokenPath,
    allowTokenDiscovery: false,
    readGithubIdentity: () => ({ login: "perf-user", id: 1 }),
    tokenFetchImpl: async () => Response.json({
      token: "service_perf",
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      endpoints: { api: "https://perf.copilot.example" },
    }),
  });

  // 1. Small chatCompletions stays a string.
  let smallInit;
  await client.chatCompletions({ model: "gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] }, {
    fetchImpl: async (_url, init) => { smallInit = init; return Response.json({ choices: [] }); },
  });
  assert.equal(typeof smallInit.body, "string");
  assert.equal(smallInit.headers["Content-Length"], String(Buffer.byteLength(smallInit.body)));

  // 2. Large chatCompletions (>= 65536 chars with multi-byte UTF-8) encodes once to Buffer without Buffer.byteLength scan.
  const largeText = "你好🚀" + "a".repeat(70_000);
  const largeChatReq = { model: "gpt-4o", stream: false, messages: [{ role: "user", content: largeText }] };
  const origByteLength = Buffer.byteLength;
  let largeByteLengthCalls = 0;
  Buffer.byteLength = function tracked(value, ...args) {
    if (typeof value === "string" && value.length >= 65536) largeByteLengthCalls++;
    return origByteLength.call(this, value, ...args);
  };
  let largeChatInit;
  try {
    await client.chatCompletions(largeChatReq, {
      fetchImpl: async (_url, init) => { largeChatInit = init; return Response.json({ choices: [] }); },
    });
  } finally {
    Buffer.byteLength = origByteLength;
  }
  assert.equal(largeByteLengthCalls, 0, "large chatCompletions must derive byteLength from Buffer without scanning UTF-16");
  assert.equal(Buffer.isBuffer(largeChatInit.body), true);
  assert.equal(largeChatInit.headers["Content-Length"], String(largeChatInit.body.byteLength));
  assert.deepEqual(JSON.parse(largeChatInit.body), largeChatReq);

  // 3. Large responses (>= 65536 chars with multi-byte UTF-8) passes UTF-8 Buffer and numeric bytes to source admission.
  const largeRespReq = { model: "gpt-5.6-sol", stream: false, input: [{ type: "message", role: "user", content: largeText }] };
  let largeRespInit;
  let admissionMeta;
  const sourceContext = {
    descriptor: () => ({ id: "github" }),
    scheduler: {
      run: async (_descriptor, work, meta) => {
        admissionMeta = meta;
        return work(meta.args);
      },
    },
  };
  await client.responses(largeRespReq, {
    [SOURCE_HTTP_CONTEXT]: sourceContext,
    fetchImpl: async (_url, init) => {
      largeRespInit = init;
      return Response.json({ id: "resp_buf", status: "completed", output: [] });
    },
  });
  assert.equal(Buffer.isBuffer(largeRespInit.body), true);
  assert.equal(largeRespInit.headers["Content-Length"], String(largeRespInit.body.byteLength));
  assert.deepEqual(JSON.parse(largeRespInit.body), largeRespReq);
  assert.equal(admissionMeta.bytes, largeRespInit.body.byteLength);
  assert.equal(admissionMeta.bodyText, undefined);

  // 4. createApiNetwork + fetchCopilotUpstream transmit Buffer bodies cleanly and report exact byteLength.
  const wireCalls = [];
  const network = await createApiNetwork({
    targets: ["https://perf.copilot.example/responses"],
    env: {},
    platform: "linux",
    requestImpl: (options, reply) => {
      wireCalls.push({ options, body: null });
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = body => {
        wireCalls.at(-1).body = body;
        queueMicrotask(() => {
          req.emit("socket", Object.assign(new EventEmitter(), { connecting: false }));
          req.emit("finish");
          const res = new PassThrough();
          res.statusCode = 200;
          res.headers = { "content-type": "application/json" };
          reply(res);
          res.end('{"ok":true}');
        });
      };
      return req;
    },
  });
  t.after(() => network.close());
  let bodySentNotified = false;
  const res = await fetchCopilotUpstream("https://perf.copilot.example/responses", {
    method: "POST",
    headers: { "Content-Length": String(largeRespInit.body.byteLength) },
    body: largeRespInit.body,
  }, {
    fetchImpl: (url, init) => network.fetch(url, { ...init, onBodySent: () => { bodySentNotified = true; } }),
  });
  assert.equal(res.status, 200);
  assert.equal(bodySentNotified, true);
  assert.equal(Buffer.isBuffer(wireCalls[0].body), true);
  assert.equal(wireCalls[0].body.byteLength, largeRespInit.body.byteLength);
});

test("http-transport: readJsonBody decodes single-chunk, multi-chunk, BOM, chunked multi-MiB, and >24MiB preallocated identity bodies", async () => {
  // 1. Empty identity body rejects as 400 Invalid JSON.
  const emptyReq = Readable.from([]);
  emptyReq.headers = {};
  await assert.rejects(readJsonBody(emptyReq), err => err.statusCode === 400 && /Invalid JSON/.test(err.message));

  // 2. Single-chunk small identity body (zero-copy toString path).
  const singlePayload = { ok: true, text: "hello 你好 🚀" };
  const singleBuf = Buffer.from(JSON.stringify(singlePayload), "utf8");
  const singleReq = Readable.from([singleBuf]);
  singleReq.headers = {};
  assert.deepEqual(await readJsonBody(singleReq), singlePayload);

  // 3. UTF-8 BOM stripped in single-chunk, split-BOM multi-chunk, and >= 1 MiB preallocated paths.
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const bomSingleReq = Readable.from([Buffer.concat([bom, singleBuf])]);
  bomSingleReq.headers = {};
  assert.deepEqual(await readJsonBody(bomSingleReq), singlePayload);

  const bomSplitReq = Readable.from([bom.subarray(0, 2), Buffer.concat([bom.subarray(2), singleBuf])]);
  bomSplitReq.headers = {};
  assert.deepEqual(await readJsonBody(bomSplitReq), singlePayload);

  const largeBomPayload = { data: "x".repeat(1024 * 1024) + "你好" };
  const largeBomBuf = Buffer.concat([bom, Buffer.from(JSON.stringify(largeBomPayload), "utf8")]);
  const largeBomReq = Readable.from([largeBomBuf.subarray(0, 2), largeBomBuf.subarray(2, 500_000), largeBomBuf.subarray(500_000)]);
  largeBomReq.headers = { "content-length": String(largeBomBuf.length) };
  assert.deepEqual(await readJsonBody(largeBomReq), largeBomPayload);

  // 4. Chunked multi-MiB body (no Content-Length) with split 4-byte emoji across chunk boundary.
  const chunkedPayload = { marker: "🚀", pad: "b".repeat(2 * 1024 * 1024) };
  const chunkedBuf = Buffer.from(JSON.stringify(chunkedPayload), "utf8");
  const emojiOffset = chunkedBuf.indexOf(Buffer.from("🚀")) + 2;
  const chunkedParts = [chunkedBuf.subarray(0, emojiOffset)];
  for (let off = emojiOffset; off < chunkedBuf.length; off += 65536) {
    chunkedParts.push(chunkedBuf.subarray(off, off + 65536));
  }
  const chunkedReq = Readable.from(chunkedParts);
  chunkedReq.headers = { "transfer-encoding": "chunked" };
  let resizedBytes = 0;
  const parsedChunked = await readJsonBody(chunkedReq, { admission: { resize(n) { resizedBytes = n; } } });
  assert.deepEqual(parsedChunked, chunkedPayload);
  assert.equal(resizedBytes, chunkedBuf.length);

  // 5. > 24 MiB preallocated identity body (26 MiB) + overflow fallback when declared 1 byte short.
  const hugePayload = { pad: "z".repeat(26 * 1024 * 1024), tail: "完成" };
  const hugeBuf = Buffer.from(JSON.stringify(hugePayload), "utf8");
  for (const declared of [hugeBuf.length, hugeBuf.length - 1]) {
    const parts = [];
    for (let off = 0; off < hugeBuf.length; off += 1024 * 1024) {
      parts.push(hugeBuf.subarray(off, off + 1024 * 1024));
    }
    const hugeReq = Readable.from(parts);
    hugeReq.headers = { "content-length": String(declared) };
    const parsed = await readJsonBody(hugeReq, { maxDecodedBodyBytes: 64 * 1024 * 1024 });
    assert.equal(parsed.pad.length, hugePayload.pad.length);
    assert.equal(parsed.tail, "完成");
  }
});
