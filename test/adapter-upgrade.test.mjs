import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { startAdapter, refuseUnsupportedUpgrade } from "../src/adapter.mjs";
import { closeHttpServer } from "../src/shutdown.mjs";

function rawUpgradeRequest(port, { extraBytes = "" } = {}) {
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
      socket.write(
        "GET /v1/responses HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n" +
        "\r\n" +
        extraBytes,
      );
    });
  });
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
