import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { startAdapter, refuseUnsupportedUpgrade, shouldHandleAdapterUpgrade } from "../src/adapter.mjs";
import { ADAPTER_HEALTH_PATH } from "../src/running-adapter.mjs";
import { closeHttpServer } from "../src/shutdown.mjs";

const HTTP2_SETTINGS_VALUE = Buffer.from([
  0x00, 0x03, 0x00, 0x00, 0x00, 0x64,
  0x00, 0x04, 0x00, 0x02, 0x00, 0x00,
  0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
]).toString("base64url");

function rawUpgradeRequest(port, { extraBytes = "", upgradeHeaders = ["Upgrade: websocket"], connectionHeader = "Connection: Upgrade" } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks = [];
    let closedCleanly = false;
    socket.on("data", chunk => chunks.push(chunk));
    socket.on("end", () => { closedCleanly = true; });
    socket.on("error", reject);
    socket.on("close", () => {
      resolve({ response: Buffer.concat(chunks).toString("utf8"), closedCleanly });
    });
    socket.on("connect", () => {
      const head =
        "GET /v1/responses HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        `${upgradeHeaders.join("\r\n")}\r\n` +
        `${connectionHeader}\r\n` +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n" +
        "\r\n";
      socket.write(Buffer.isBuffer(extraBytes) ? Buffer.concat([Buffer.from(head), extraBytes]) : head + extraBytes);
    });
  });
}

function tryParseHttpResponse(buffer) {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) return null;
  const headerText = buffer.subarray(0, headerEnd).toString("latin1");
  const [statusLine, ...headerLines] = headerText.split("\r\n");
  const statusMatch = /^HTTP\/1\.[01] (\d{3}) (.*)$/.exec(statusLine);
  if (!statusMatch) throw new Error(`Malformed HTTP status line: ${statusLine}`);
  const headers = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = Object.hasOwn(headers, name) ? `${headers[name]}, ${value}` : value;
  }
  const bodyOffset = headerEnd + 4;
  const transferEncoding = (headers["transfer-encoding"] || "").toLowerCase();
  if (transferEncoding.includes("chunked")) {
    let cursor = bodyOffset;
    const parts = [];
    while (true) {
      const sizeEnd = buffer.indexOf("\r\n", cursor);
      if (sizeEnd === -1) return null;
      const sizeHex = buffer.subarray(cursor, sizeEnd).toString("ascii").split(";", 1)[0].trim();
      const chunkSize = Number.parseInt(sizeHex, 16);
      if (!Number.isInteger(chunkSize) || chunkSize < 0) {
        throw new Error(`Invalid chunk size: ${sizeHex}`);
      }
      cursor = sizeEnd + 2;
      if (chunkSize === 0) {
        // Consume optional trailer section ending with CRLF.
        if (buffer.subarray(cursor, cursor + 2).equals(Buffer.from("\r\n"))) {
          return {
            statusLine,
            statusCode: Number(statusMatch[1]),
            headers,
            body: Buffer.concat(parts).toString("utf8"),
            consumed: cursor + 2,
          };
        }
        const trailerEnd = buffer.indexOf("\r\n\r\n", cursor);
        if (trailerEnd === -1) return null;
        return {
          statusLine,
          statusCode: Number(statusMatch[1]),
          headers,
          body: Buffer.concat(parts).toString("utf8"),
          consumed: trailerEnd + 4,
        };
      }
      if (buffer.length < cursor + chunkSize + 2) return null;
      parts.push(buffer.subarray(cursor, cursor + chunkSize));
      cursor += chunkSize + 2;
    }
  }
  if (Object.hasOwn(headers, "content-length")) {
    const contentLength = Number.parseInt(headers["content-length"], 10);
    if (buffer.length < bodyOffset + contentLength) return null;
    return {
      statusLine,
      statusCode: Number(statusMatch[1]),
      headers,
      body: buffer.subarray(bodyOffset, bodyOffset + contentLength).toString("utf8"),
      consumed: bodyOffset + contentLength,
    };
  }
  return null;
}

function createPersistentClient(port) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  let pending = Buffer.alloc(0);
  let closed = false;
  let failure = null;
  let waiter = null;

  const tryDeliver = () => {
    if (!waiter) return;
    try {
      const parsed = tryParseHttpResponse(pending);
      if (parsed) {
        pending = pending.subarray(parsed.consumed);
        const { resolve } = waiter;
        waiter = null;
        resolve(parsed);
        return;
      }
    } catch (error) {
      const { reject } = waiter;
      waiter = null;
      reject(error);
      return;
    }
    if (failure || closed) {
      const { reject } = waiter;
      waiter = null;
      reject(failure || new Error(`Socket closed before complete HTTP response (buffered: ${pending.toString("utf8")})`));
    }
  };

  socket.on("data", chunk => {
    pending = Buffer.concat([pending, chunk]);
    tryDeliver();
  });
  socket.on("error", error => {
    failure = error;
    tryDeliver();
  });
  socket.on("close", () => {
    closed = true;
    tryDeliver();
  });

  const connected = new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  return {
    socket,
    async send(rawRequest) {
      await connected;
      const responsePromise = new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        tryDeliver();
      });
      socket.write(rawRequest);
      return responsePromise;
    },
    close() {
      if (!socket.destroyed) socket.destroy();
    },
  };
}

test("startAdapter cleanly refuses /v1/responses WebSocket upgrades with RFC 9110 426 and zero error pollution", { timeout: 10000 }, async t => {
  const server = await startAdapter(0, "127.0.0.1", { log: () => {}, terminalActivity: null });
  t.after(() => closeHttpServer(server));
  const port = server.address().port;

  const single = await rawUpgradeRequest(port);
  assert.equal(single.closedCleanly, true, "server must flush 426 and half-close cleanly without TCP RST");
  assert.match(single.response, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
  assert.match(single.response, /\r\nUpgrade: HTTP\/1\.1\r\n/);
  assert.match(single.response, /\r\nConnection: Upgrade, close\r\n/);
  assert.match(single.response, /\r\nContent-Length: 0\r\n\r\n$/);

  // Concurrent startup_prewarm burst (including pipelined trailing bytes) all get clean 426 replies.
  const burst = await Promise.all(
    Array.from({ length: 16 }, (_, idx) => rawUpgradeRequest(port, { extraBytes: idx % 4 === 0 ? "pipelined-frame" : "" })),
  );
  for (const item of burst) {
    assert.equal(item.closedCleanly, true);
    assert.match(item.response, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
    assert.match(item.response, /\r\nUpgrade: HTTP\/1\.1\r\n/);
  }

  // Normal WebSocket fallback negotiation must not pollute HTTP error or failure-history telemetry.
  const snap = server.ccdxSnapshot();
  assert.equal(snap.http_errors?.total || 0, 0);
  assert.equal(snap.http_errors?.history?.total || 0, 0);
});

test("refuseUnsupportedUpgrade enforces bounded close on half-open peers and tolerates broken or erroring sockets", { timeout: 10000 }, async t => {
  // 1. Half-open peer that never sends FIN after receiving 426 is forcibly destroyed after destroyTimeoutMs.
  let serverSocketClosed = false;
  const tcpServer = net.createServer(socket => {
    socket.once("close", () => { serverSocketClosed = true; });
    socket.once("data", () => {
      refuseUnsupportedUpgrade(socket, { destroyTimeoutMs: 60 });
    });
  });
  await new Promise((resolve, reject) => { tcpServer.once("error", reject); tcpServer.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => tcpServer.close(resolve)));

  const client = net.createConnection({ host: "127.0.0.1", port: tcpServer.address().port, allowHalfOpen: true });
  t.after(() => client.destroy());
  const received = [];
  client.on("data", chunk => received.push(chunk));
  client.on("error", () => {});
  await new Promise(resolve => client.once("connect", resolve));
  client.write("GET /v1/responses HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  await new Promise(resolve => client.once("end", resolve));
  assert.match(Buffer.concat(received).toString("utf8"), /^HTTP\/1\.1 426 Upgrade Required\r\n/);
  assert.equal(serverSocketClosed, false, "server socket waits gracefully up to destroyTimeoutMs");
  await delay(140);
  assert.equal(serverSocketClosed, true, "half-open peer must be destroyed after destroyTimeoutMs");

  // 2. Already-destroyed or non-writable socket destroys without writing.
  let wrote = false, destroyed = 0;
  const closedMock = Object.assign(new EventEmitter(), {
    destroyed: true,
    writable: false,
    end() { wrote = true; },
    destroy() { destroyed++; },
  });
  refuseUnsupportedUpgrade(closedMock);
  assert.equal(wrote, false);
  assert.equal(destroyed, 1);

  // 3. Socket emitting error during end() never causes an uncaught exception.
  let endedText = "";
  const errorMock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    setNoDelay() {},
    resume() {},
    end(payload) {
      endedText = payload;
      this.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
      this.destroyed = true;
      this.emit("close");
    },
    destroy() { this.destroyed = true; },
  });
  assert.doesNotThrow(() => refuseUnsupportedUpgrade(errorMock, { destroyTimeoutMs: 50 }));
  assert.match(endedText, /Upgrade: HTTP\/1\.1/);

  // 4. Synchronously throwing end() cleans up and destroys socket cleanly.
  let throwDestroyed = 0;
  const throwMock = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    setNoDelay() {},
    resume() {},
    end() { throw new Error("write after end"); },
    destroy() { throwDestroyed++; this.destroyed = true; },
  });
  assert.doesNotThrow(() => refuseUnsupportedUpgrade(throwMock, { destroyTimeoutMs: 50 }));
  assert.equal(throwDestroyed, 1);
});

test("shouldHandleAdapterUpgrade matches only GET requests with an exact ASCII websocket Upgrade token", () => {
  const accepted = [
    { method: "GET", headers: { upgrade: "websocket" } },
    { method: "get", headers: { upgrade: "websocket" } },
    { method: "GET", headers: { upgrade: "WebSocket" } },
    { method: "GET", headers: { upgrade: "WEBSOCKET" } },
    { method: "GET", headers: { upgrade: "  \tWebSocket\t  " } },
    { method: "GET", headers: { upgrade: "h2c, WebSocket" } },
    { method: "GET", headers: { upgrade: "h2c, , websocket , HTTP/2.0" } },
    { method: "GET", headers: { upgrade: ["h2c", "WebSocket"] } },
    { method: "GET", headers: { upgrade: ["h2c", "TLS/1.2, websocket"] } },
  ];
  for (const req of accepted) {
    assert.equal(shouldHandleAdapterUpgrade(req), true, `expected true for ${JSON.stringify(req)}`);
  }

  const rejected = [
    null,
    undefined,
    {},
    { method: "GET" },
    { method: "GET", headers: {} },
    { method: "GET", headers: { upgrade: "" } },
    { method: "GET", headers: { upgrade: "  ,  " } },
    { method: "GET", headers: { upgrade: "h2c" } },
    { method: "GET", headers: { upgrade: "websocket2" } },
    { method: "GET", headers: { upgrade: "foo-websocket" } },
    { method: "GET", headers: { upgrade: "websocket/13" } },
    { method: "GET", headers: { upgrade: "web socket" } },
    { method: "GET", headers: { upgrade: "webso\u212Aet" } },
    { method: "GET", headers: { upgrade: ["h2c", null, 123, undefined] } },
    { method: "POST", headers: { upgrade: "h2c" } },
    { method: "POST", headers: { upgrade: "websocket" } },
    { method: "HEAD", headers: { upgrade: "websocket" } },
    { method: "PUT", headers: { upgrade: "websocket" } },
    { method: "OPTIONS", headers: { upgrade: "websocket" } },
    { method: "CONNECT", headers: { upgrade: "websocket" } },
    { method: Object.create(null), headers: { upgrade: "websocket" } },
  ];
  for (const req of rejected) {
    assert.equal(shouldHandleAdapterUpgrade(req), false, `expected false for method=${typeof req?.method === "string" ? req.method : typeof req?.method}`);
  }
});

test("startAdapter refuses mixed-case, multi-token, and pipelined GET WebSocket upgrades with RFC 9110 426", { timeout: 10000 }, async t => {
  const server = await startAdapter(0, "127.0.0.1", { log: () => {}, terminalActivity: null });
  t.after(() => closeHttpServer(server));
  const port = server.address().port;

  for (const options of [
    { upgradeHeaders: ["Upgrade: WebSocket"] },
    { upgradeHeaders: ["Upgrade: h2c, WebSocket"] },
    { upgradeHeaders: ["Upgrade: h2c", "Upgrade: WebSocket"] },
    { upgradeHeaders: ["Upgrade: websocket"], connectionHeader: "Connection: keep-alive, Upgrade" },
    { upgradeHeaders: ["Upgrade: websocket"], extraBytes: Buffer.from([0x81, 0x85, 0x01, 0x02, 0x03, 0x04, 0x05, 0x0d, 0x0a]) },
    { upgradeHeaders: ["Upgrade: websocket"], extraBytes: `GET ${ADAPTER_HEALTH_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n` },
  ]) {
    const result = await rawUpgradeRequest(port, options);
    assert.equal(result.closedCleanly, true, `expected clean close for ${options.upgradeHeaders.join(" | ")}`);
    assert.match(result.response, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
    assert.match(result.response, /\r\nUpgrade: HTTP\/1\.1\r\n/);
    assert.match(result.response, /\r\nConnection: Upgrade, close\r\n/);
    assert.match(result.response, /\r\nContent-Length: 0\r\n\r\n$/);
  }

  const snap = server.ccdxSnapshot();
  assert.equal(snap.http_errors?.total || 0, 0);
  assert.equal(snap.http_errors?.history?.total || 0, 0);
});

test("startAdapter serves GET h2c upgrade offers and non-upgrade headers over HTTP/1.1 with keep-alive socket reuse", { timeout: 10000 }, async t => {
  const server = await startAdapter(0, "127.0.0.1", { log: () => {}, terminalActivity: null });
  t.after(() => closeHttpServer(server));
  assert.equal(server.listenerCount("upgrade"), 0);
  const port = server.address().port;

  const client = createPersistentClient(port);
  t.after(() => client.close());

  const first = await client.send(
    `GET ${ADAPTER_HEALTH_PATH} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    "Connection: Upgrade, HTTP2-Settings\r\n" +
    "Upgrade: h2c\r\n" +
    `HTTP2-Settings: ${HTTP2_SETTINGS_VALUE}\r\n` +
    "\r\n",
  );
  assert.equal(first.statusCode, 200);
  assert.equal(JSON.parse(first.body).ok, true);
  assert.equal(JSON.parse(first.body).name, "codex-copilot-dx");
  assert.equal((first.headers.connection || "").toLowerCase(), "keep-alive");

  // Reuse the exact same TCP socket for a subsequent plain HTTP/1.1 request and another h2c offer.
  const second = await client.send(
    `GET ${ADAPTER_HEALTH_PATH} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    "\r\n",
  );
  assert.equal(second.statusCode, 200);
  assert.equal(JSON.parse(second.body).ok, true);

  const third = await client.send(
    `GET ${ADAPTER_HEALTH_PATH} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    "Connection: Upgrade, HTTP2-Settings\r\n" +
    "Upgrade: h2c\r\n" +
    `HTTP2-Settings: ${HTTP2_SETTINGS_VALUE}\r\n` +
    "\r\n",
  );
  assert.equal(third.statusCode, 200);
  assert.equal(JSON.parse(third.body).ok, true);

  // Per RFC 9110 §7.8, an Upgrade header without `Connection: upgrade` is not an upgrade request.
  const fourth = await client.send(
    `GET ${ADAPTER_HEALTH_PATH} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    "Upgrade: websocket\r\n" +
    "\r\n",
  );
  assert.equal(fourth.statusCode, 200);
  assert.equal(JSON.parse(fourth.body).ok, true);

  const snap = server.ccdxSnapshot();
  assert.equal(snap.http_errors?.total || 0, 0);
});

test("startAdapter serves POST requests with h2c or websocket Upgrade headers over HTTP/1.1", { timeout: 10000 }, async t => {
  const receivedBodies = [];
  const server = await startAdapter(0, "127.0.0.1", {
    log: () => {},
    terminalActivity: null,
    getCachedModelEndpointsFn: () => ["/responses"],
    responsesFn: async body => {
      receivedBodies.push(body);
      return Response.json({ id: `resp_upgrade_${receivedBodies.length}`, status: "completed", output: [] });
    },
  });
  t.after(() => closeHttpServer(server));
  const port = server.address().port;

  const client = createPersistentClient(port);
  t.after(() => client.close());

  // 1. POST with fixed Content-Length and Upgrade: h2c
  const fixedPayload = JSON.stringify({ model: "gpt-5.6-sol", input: "h2c-fixed", stream: false });
  const fixedResp = await client.send(
    "POST /v1/responses HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${port}\r\n` +
    "Content-Type: application/json\r\n" +
    "Connection: Upgrade, HTTP2-Settings\r\n" +
    "Upgrade: h2c\r\n" +
    `HTTP2-Settings: ${HTTP2_SETTINGS_VALUE}\r\n` +
    `Content-Length: ${Buffer.byteLength(fixedPayload)}\r\n` +
    "\r\n" +
    fixedPayload,
  );
  assert.equal(fixedResp.statusCode, 200, fixedResp.body);
  assert.equal(JSON.parse(fixedResp.body).id, "resp_upgrade_1");

  // 2. POST with Transfer-Encoding: chunked and Upgrade: h2c on the same keep-alive socket
  const chunkedPayload = JSON.stringify({ model: "gpt-5.6-sol", input: "h2c-chunked", stream: false });
  const splitAt = Math.floor(chunkedPayload.length / 2);
  const part1 = chunkedPayload.slice(0, splitAt);
  const part2 = chunkedPayload.slice(splitAt);
  const chunkedBody =
    `${Buffer.byteLength(part1).toString(16)}\r\n${part1}\r\n` +
    `${Buffer.byteLength(part2).toString(16)}\r\n${part2}\r\n` +
    "0\r\n\r\n";
  const chunkedResp = await client.send(
    "POST /v1/responses HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${port}\r\n` +
    "Content-Type: application/json\r\n" +
    "Connection: Upgrade, HTTP2-Settings\r\n" +
    "Upgrade: h2c\r\n" +
    `HTTP2-Settings: ${HTTP2_SETTINGS_VALUE}\r\n` +
    "Transfer-Encoding: chunked\r\n" +
    "\r\n" +
    chunkedBody,
  );
  assert.equal(chunkedResp.statusCode, 200, chunkedResp.body);
  assert.equal(JSON.parse(chunkedResp.body).id, "resp_upgrade_2");

  // 3. POST /v1/responses with Upgrade: websocket falls through to HTTP/1.1 instead of raw 426
  const postWsPayload = JSON.stringify({ model: "gpt-5.6-sol", input: "post-websocket", stream: false });
  const postWsResp = await client.send(
    "POST /v1/responses HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${port}\r\n` +
    "Content-Type: application/json\r\n" +
    "Connection: Upgrade\r\n" +
    "Upgrade: websocket\r\n" +
    `Content-Length: ${Buffer.byteLength(postWsPayload)}\r\n` +
    "\r\n" +
    postWsPayload,
  );
  assert.equal(postWsResp.statusCode, 200, postWsResp.body);
  assert.equal(JSON.parse(postWsResp.body).id, "resp_upgrade_3");

  assert.equal(receivedBodies.length, 3);
  assert.equal(JSON.stringify(receivedBodies[0]).includes("h2c-fixed"), true);
  assert.equal(JSON.stringify(receivedBodies[1]).includes("h2c-chunked"), true);
  assert.equal(JSON.stringify(receivedBodies[2]).includes("post-websocket"), true);

  const snap = server.ccdxSnapshot();
  assert.equal(snap.http_errors?.total || 0, 0);
});
