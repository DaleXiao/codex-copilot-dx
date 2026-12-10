import { generateKeyPair, randomBytes, sign, timingSafeEqual } from "node:crypto";
import { createServer } from "node:https";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";

export const ANTIGRAVITY_GATEWAY_PREFIX = "/antigravity/gateway";
const keyPair = promisify(generateKeyPair);
const modelCall = /^\/(?:v1beta\/models|v1beta1\/projects\/[A-Za-z0-9_-]+\/locations\/[a-z0-9-]+\/publishers\/google\/models)\/(ccdx-(?:copilot|gemini)-[A-Za-z0-9._-]{1,160}):(generateContent|streamGenerateContent|countTokens)$/;
export function antigravityGatewayRoute(pathname) {
  const route = pathname.slice(ANTIGRAVITY_GATEWAY_PREFIX.length);
  if (route === "/v1/models") return { method: "chat-catalog" };
  if (route === "/v1/chat/completions") return { method: "chat-completions" };
  if (route === "/v1beta/models") return { method: "catalog" };
  if (/^\/v1beta:(?:recordMetrics|reportMetrics|recordCodeAssistMetrics)$/.test(route)) return { method: "metrics" };
  const result = modelCall.exec(route);
  return result && { model: result[1], method: result[2] };
}

// The launch-specific self-signed certificate is trusted only by the App that
// receives this public PEM. Its SAN is the IP of this listener.
const hex = value => Buffer.from(value, "hex");
function der(tag, ...items) {
  const body = Buffer.concat(items);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const sequence = (...items) => der(0x30, ...items);
function utcTime(ms) {
  return der(0x17, Buffer.from(new Date(ms).toISOString().slice(2, 19).replace(/[^0-9]/g, "") + "Z"));
}
async function loopbackCertificate() {
  const { privateKey, publicKey } = await keyPair("ec", { namedCurve: "prime256v1" });
  const algorithm = sequence(hex("06082a8648ce3d040302")); // ecdsa-with-SHA256
  const subject = sequence(der(0x31, sequence(hex("0603550403"), der(0x0c, Buffer.from("CCDX Antigravity loopback")))));
  const now = Date.now();
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 1;
  const extensions = sequence(
    sequence(hex("0603551d11"), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1]))))),
    sequence(hex("0603551d25"), der(0x04, sequence(hex("06082b06010505070301")))),
  );
  const body = sequence(der(0xa0, hex("020102")), der(0x02, serial), algorithm, subject,
    sequence(utcTime(now - 300_000), utcTime(now + 30 * 86400_000)), subject,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, extensions));
  const cert = sequence(body, algorithm, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)));
  return {
    cert: "-----BEGIN CERTIFICATE-----\n" + cert.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END CERTIFICATE-----\n",
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

export function validateAntigravityGatewayHandoff(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid Antigravity gateway handoff state");
  if (state.version !== 1) throw new Error("Unsupported Antigravity gateway handoff version");
  if (!Number.isSafeInteger(state.port) || state.port < 1 || state.port > 65535) throw new Error("Invalid Antigravity gateway handoff port");
  if (state.protocol !== "genai" && state.protocol !== "openai") throw new Error("Unknown Antigravity gateway protocol");
  if (typeof state.credentials?.cert !== "string" || !state.credentials.cert.includes("BEGIN CERTIFICATE")) throw new Error("Invalid Antigravity gateway certificate");
  if (typeof state.credentials?.key !== "string" || !state.credentials.key.includes("BEGIN PRIVATE KEY")) throw new Error("Invalid Antigravity gateway private key");
  if (typeof state.apiKey !== "string" || !/^[a-f0-9]{64}$/.test(state.apiKey)) throw new Error("Invalid Antigravity gateway credential");
  if (typeof state.directory !== "string" || typeof state.caPath !== "string" || path.dirname(state.caPath) !== state.directory || path.basename(state.caPath) !== "loopback.pem") {
    throw new Error("Invalid Antigravity gateway certificate path");
  }
  if (state.models !== undefined && (!Array.isArray(state.models) || state.models.some(item => typeof item !== "string"))) {
    throw new Error("Invalid Antigravity gateway model list");
  }
  if (state.observation !== undefined && state.observation !== null
    && (typeof state.observation.scope !== "string" || typeof state.observation.at !== "string")) {
    throw new Error("Invalid Antigravity gateway observation state");
  }
  return state;
}

function listenOnLoopback(srv, port) {
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => { srv.removeListener("error", reject); resolve(); });
  });
}

function closeLoopbackListener(srv) {
  if (!srv.listening) return Promise.resolve();
  return new Promise((resolve, reject) => srv.close(error => error ? reject(error) : resolve()));
}

export async function startAntigravityGateway({ handle, models, protocol = "genai", restore = null, ownsDirectory = true, createServerImpl = createServer }) {
  if (restore) {
    validateAntigravityGatewayHandoff(restore);
    if (!existsSync(restore.caPath)) throw new Error("Antigravity gateway certificate file is missing");
    protocol = restore.protocol;
    models = restore.models;
  } else if (protocol !== "genai" && protocol !== "openai") {
    throw new Error("Unknown Antigravity gateway protocol");
  }
  let credentials = restore ? { cert: restore.credentials.cert, key: restore.credentials.key } : await loopbackCertificate();
  let apiKey = restore ? restore.apiKey : randomBytes(32).toString("hex");
  const environment = { AGY_LLM_GATEWAY_API_KEY: apiKey };
  const expected = Buffer.from("Bearer " + apiKey);
  const requests = new WeakSet();
  let seen = restore?.observation ? { ...restore.observation } : undefined;
  let inFlight = 0;
  let openConnections = 0;
  let directory = restore ? restore.directory : undefined;
  let caPath = restore ? restore.caPath : undefined;
  let directoryOwned = ownsDirectory === true;
  let closed = false;
  let suspended = false;
  let activePort = restore ? restore.port : 0;

  const busy = () => !closed && inFlight > 0;
  const handoffBusy = () => !closed && (openConnections > 0 || busy());
  const handleRequest = (req, res) => {
    const auth = Buffer.from(typeof req.headers.authorization === "string" ? req.headers.authorization : "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected) || !isLoopbackAddress(req.socket.remoteAddress)
      || !req.headers.host || !isLoopbackHostHeader(req.headers.host) || Object.hasOwn(req.headers, "origin")) {
      res.writeHead(403, { "Content-Type": "application/json", Connection: "close" });
      res.end('{"error":{"code":403,"message":"Antigravity gateway authentication is required"}}');
      return;
    }
    // Strip the private gateway credential before entering the shared
    // request pipeline. Route identity travels via the actual listener.
    delete req.headers.authorization;
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) { res.writeHead(400);res.end();return; }
    req.url = ANTIGRAVITY_GATEWAY_PREFIX + req.url;
    requests.add(req);
    inFlight += 1;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      inFlight = Math.max(0, inFlight - 1);
    };
    res.once("finish", done);
    res.once("close", done);
    const fail = () => {
      done();
      if (res.headersSent) { res.destroy();return; }
      res.writeHead(500, { "Content-Type": "application/json", Connection: "close" });
      res.end('{"error":{"code":500,"message":"Antigravity gateway could not process the request"}}');
    };
    try { Promise.resolve(handle(req, res)).catch(fail); } catch { fail(); }
  };
  const createListener = () => {
    const listener = createServerImpl({ ...credentials, minVersion: "TLSv1.2", headersTimeout: 10_000, requestTimeout: 0 }, handleRequest);
    // An idle TLS connection may still be pooled by the client. Let it close before rebinding the port.
    listener.on("connection", socket => {
      openConnections += 1;
      socket.once("close", () => { openConnections -= 1; });
    });
    return listener;
  };

  let server = createListener();
  const close = () => {
    if (closed) return;
    closed = true;
    suspended = false;
    expected.fill(0);
    delete environment.AGY_LLM_GATEWAY_API_KEY;
    credentials = null;
    apiKey = null;
    try {
      server?.close();
      server?.closeAllConnections?.();
    } catch { /* Listener may already be closed during suspend. */ }
    if (directoryOwned && directory) try { rmSync(directory, { recursive: true, force: true }); } catch { /* The certificate is public and expires. */ }
    process.removeListener("exit", close);
  };
  try {
    await listenOnLoopback(server, activePort);
    activePort = server.address().port;
    if (!restore) {
      directory = mkdtempSync(path.join(tmpdir(), "ccdx-antigravity-gateway-"));
      caPath = path.join(directory, "loopback.pem");
      writeFileSync(caPath, credentials.cert, { mode: 0o600, flag: "wx" });
    }
    process.once("exit", close);
    server.unref();
    return {
      protocol,
      owns: req => !closed && !suspended && requests.has(req),
      active: () => !closed && !suspended,
      busy,
      handoffBusy,
      observation: () => closed ? null : seen,
      observe(scope) {
        if (!closed && (!seen || scope === "inference" && seen.scope !== "inference")) seen = { scope, at: new Date().toISOString() };
      },
      exportHandoff() {
        if (closed) return null;
        if (handoffBusy()) throw new Error("antigravity_gateway_active");
        return {
          version: 1,
          port: activePort,
          protocol,
          credentials: { cert: credentials.cert, key: credentials.key },
          apiKey,
          caPath,
          directory,
          ...(models?.length ? { models: [...models] } : {}),
          observation: seen ? { ...seen } : null,
        };
      },
      async suspend() {
        if (closed || suspended) return;
        if (handoffBusy()) throw new Error("antigravity_gateway_active");
        suspended = true;
        directoryOwned = false;
        await closeLoopbackListener(server);
      },
      async resume() {
        if (closed) throw new Error("Antigravity gateway is closed");
        if (!suspended) return;
        const nextServer = createListener();
        await listenOnLoopback(nextServer, activePort);
        nextServer.unref();
        server = nextServer;
        suspended = false;
        directoryOwned = true;
      },
      commitOwnership() {
        if (!closed) directoryOwned = true;
      },
      environment: Object.assign(environment, {
        AGY_LLM_GATEWAY_URL: "https://127.0.0.1:" + activePort,
        AGY_LLM_GATEWAY_CA_CERT: caPath,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: protocol,
        ...(models?.length ? { AGY_LLM_GATEWAY_MODELS: models.join(",") } : {}),
      }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
