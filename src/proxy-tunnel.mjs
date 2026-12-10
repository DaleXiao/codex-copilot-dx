import net from "node:net";
import tls from "node:tls";
import https from "node:https";
import { networkProxyFor } from "./network-route.mjs";

// A bounded read preserves bytes following the handshake for the TLS parser.
function readSocket(socket, ready, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let chunks = [], size = 0;
    const cleanup = () => { socket.off("data", data); socket.off("error", error); socket.off("close", closed); };
    const error = (e) => { cleanup(); reject(e); };
    const closed = () => error(new Error("Proxy closed the connection"));
    const data = (chunk) => {
      chunks.push(chunk); size += chunk.length;
      if (size > maxBytes) { error(new Error("Proxy handshake exceeds its limit")); return; }
      const bytes = Buffer.concat(chunks, size), end = ready(bytes);
      if (end !== null) {
        socket.pause(); cleanup();
        if (bytes.length > end) socket.unshift(bytes.subarray(end));
        resolve(bytes.subarray(0, end));
      }
    };
    socket.on("data", data); socket.once("error", error); socket.once("close", closed); socket.resume();
  });
}

function encodeSocks5Address(hostname) {
  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4) {
    return Buffer.from([1, ...hostname.split(".").map(Number)]);
  }
  if (ipVersion === 6) {
    let addr = hostname.toLowerCase();
    const lastColon = addr.lastIndexOf(":");
    if (addr.includes(".")) {
      const ipv4 = addr.slice(lastColon + 1).split(".").map(Number);
      addr = `${addr.slice(0, lastColon)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
    }
    const [headRaw, tailRaw] = addr.split("::");
    const head = headRaw ? headRaw.split(":") : [];
    const tail = tailRaw !== undefined && tailRaw ? tailRaw.split(":") : [];
    const groups = tailRaw !== undefined
      ? [...head, ...new Array(8 - head.length - tail.length).fill("0"), ...tail]
      : head;
    const out = Buffer.alloc(17);
    out[0] = 4;
    for (let i = 0; i < 8; i++) out.writeUInt16BE(Number.parseInt(groups[i], 16), 1 + i * 2);
    return out;
  }
  const host = Buffer.from(hostname);
  if (host.length > 255) throw new Error("Proxy target hostname is too long");
  return Buffer.concat([Buffer.from([3, host.length]), host]);
}

async function connectProxy(target, route, timeoutMs, pending) {
  const proxy = route.url;
  const targetPort = Number(target.port || (target.protocol === "http:" ? 80 : 443));
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
  const socket = proxy.protocol === "https:"
    ? tls.connect({ host: proxyHost, port: Number(proxy.port || 443), servername: net.isIP(proxyHost) ? undefined : proxyHost, rejectUnauthorized: true })
    : net.connect({ host: proxyHost, port: Number(proxy.port || (proxy.protocol.startsWith("socks") ? 1080 : 80)) });
  pending.add(socket);
  const timer = setTimeout(() => socket.destroy(Object.assign(new Error("Proxy connection timed out"), { code: "ETIMEDOUT", syscall: "connect" })), timeoutMs);
  socket.once("close", () => pending.delete(socket));
  try {
    await new Promise((resolve, reject) => {
      const event = proxy.protocol === "https:" ? "secureConnect" : "connect";
      const cleanup = () => { socket.off(event, connected); socket.off("error", failed); socket.off("close", closed); socket.off("end", closed); };
      const failed = (error) => { cleanup(); reject(error); };
      const closed = () => { cleanup(); reject(new Error("Proxy closed the connection")); };
      const connected = () => { cleanup(); resolve(); };
      socket.once(event, connected); socket.once("error", failed); socket.once("close", closed); socket.once("end", closed);
    });
    if (proxy.protocol.startsWith("socks5")) {
      const user = Buffer.from(decodeURIComponent(proxy.username)), password = Buffer.from(decodeURIComponent(proxy.password));
      if (user.length > 255 || password.length > 255) throw new Error("SOCKS5 proxy credentials are too long");
      const greeting = readSocket(socket, b => b.length >= 2 ? 2 : null);
      socket.write(user.length ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
      const choice = await greeting;
      if (choice[0] !== 5 || ![0, 2].includes(choice[1]) || (choice[1] === 2 && !user.length)) throw new Error("SOCKS5 proxy authentication is unsupported");
      if (choice[1] === 2) {
        const auth = readSocket(socket, b => b.length >= 2 ? 2 : null);
        socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
        const result = await auth; if (result[0] !== 1 || result[1] !== 0) throw new Error("SOCKS5 proxy authentication failed");
      }
      const targetAddress = encodeSocks5Address(target.hostname.replace(/^\[|\]$/g, ""));
      const response = readSocket(socket, b => {
        if (b.length < 5) return null;
        const size = b[3] === 1 ? 10 : b[3] === 4 ? 22 : b[3] === 3 ? 7 + b[4] : 5;
        return b.length >= size ? size : null;
      });
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), targetAddress, Buffer.from([targetPort >> 8, targetPort & 255])]));
      const result = await response;
      if (result[0] !== 5 || result[1] !== 0 || ![1, 3, 4].includes(result[3])) throw new Error("SOCKS5 proxy rejected the connection");
    } else {
      const response = readSocket(socket, b => { const end = b.indexOf("\r\n\r\n"); return end < 0 ? null : end + 4; });
      const credentials = proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n` : "";
      socket.write(`CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\nHost: ${target.hostname}:${targetPort}\r\n${credentials}\r\n`);
      const headers = (await response).toString("latin1");
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(headers)?.[1];
      if (status !== "200") throw new Error(`HTTP proxy rejected CONNECT (${status || "invalid response"})`);
    }
    clearTimeout(timer); pending.delete(socket);
    return socket;
  } catch (error) { clearTimeout(timer); socket.destroy(); throw error; }
}

export function createProxyAgent(plan, { timeoutMs = 30_000, freeSocketTimeoutMs = 60_000, targetAddress } = {}) {
  const pending = new Set();
  let closed = false;
  const agent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 4 });
  const keepSocketAlive = agent.keepSocketAlive, reuseSocket = agent.reuseSocket;
  const idleListeners = new WeakMap();
  const clearIdleListeners = (socket) => {
    const listeners = idleListeners.get(socket);
    if (!listeners) return;
    idleListeners.delete(socket);
    socket.off("end", listeners.onEnd);
    socket.off("close", listeners.onClose);
  };
  agent.keepSocketAlive = function(socket) {
    if (socket.destroyed || socket.readableEnded || socket.writableEnded) {
      socket.destroy();
      return false;
    }
    let idleTimeout = Infinity;
    if (freeSocketTimeoutMs > 0) {
      const hint = socket._httpMessage?.res?.headers?.["keep-alive"];
      const seconds = /(?:^|[,;])\s*timeout\s*=\s*(\d+)\s*(?=[,;]|$)/i.exec(typeof hint === "string" ? hint : "")?.[1];
      const serverTimeout = seconds === undefined ? Infinity : Number(seconds) * 1000 - 1000;
      if (serverTimeout <= 0) return false;
      const previousTimeout = socket.timeout > 0 ? socket.timeout : Infinity;
      idleTimeout = Math.min(freeSocketTimeoutMs, serverTimeout, previousTimeout);
    }
    if (!keepSocketAlive.call(this, socket)) return false;
    if (Number.isFinite(idleTimeout)) socket.setTimeout(idleTimeout);
    clearIdleListeners(socket);
    const onEnd = () => { clearIdleListeners(socket); socket.destroy(); };
    const onClose = () => clearIdleListeners(socket);
    idleListeners.set(socket, { onEnd, onClose });
    socket.once("end", onEnd);
    socket.once("close", onClose);
    return true;
  };
  agent.reuseSocket = function(socket, request) {
    clearIdleListeners(socket);
    if (freeSocketTimeoutMs > 0) socket.setTimeout(0);
    reuseSocket.call(this, socket, request);
  };
  const direct = agent.createConnection.bind(agent);
  agent.createConnection = (options, callback) => {
    if (closed) { queueMicrotask(() => callback(new Error("Proxy agent is closed"))); return undefined; }
    const host = options.hostname || options.host;
    const target = new URL(`https://${net.isIP(host) === 6 ? `[${host}]` : host}:${options.port || 443}`), route = networkProxyFor(target, plan);
    if (!route) return direct(options, callback);
    const deadline = Date.now() + timeoutMs;
    const tunnelTarget = targetAddress ? new URL(`https://${net.isIP(targetAddress) === 6 ? `[${targetAddress}]` : targetAddress}:${options.port || 443}`) : target;
    void connectProxy(tunnelTarget, route, timeoutMs, pending).then(socket => {
      if (closed) { socket.destroy(); callback(new Error("Proxy agent is closed")); return; }
      const secure = tls.connect({ ...options, socket, rejectUnauthorized: true });
      pending.add(secure);
      const timer = setTimeout(() => secure.destroy(Object.assign(new Error("Proxy target TLS timed out"), { code: "ETIMEDOUT", syscall: "connect" })), Math.max(1, deadline - Date.now()));
      const cleanup = () => { clearTimeout(timer); pending.delete(secure); secure.off("error", fail); secure.off("close", closedEarly); secure.off("secureConnect", done); };
      const fail = (error) => { cleanup(); callback(error); };
      const closedEarly = () => { cleanup(); callback(new Error("Proxy closed the TLS connection")); };
      const done = () => { cleanup(); callback(null, secure); };
      secure.once("error", fail); secure.once("close", closedEarly); secure.once("secureConnect", done); secure.resume();
    }, callback);
    return undefined;
  };
  const destroy = agent.destroy.bind(agent);
  agent.destroy = () => { closed = true; for (const socket of pending) socket.destroy(new Error("Proxy agent closed")); pending.clear(); destroy(); };
  return agent;
}
