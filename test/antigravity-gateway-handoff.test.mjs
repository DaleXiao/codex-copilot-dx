import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { startAntigravityGateway, validateAntigravityGatewayHandoff } from "../src/antigravity-gateway.mjs";
import { createAntigravityRuntime } from "../src/antigravity-runtime.mjs";
import { createApplicationControl } from "../src/application-control.mjs";
import { startAdapter } from "../src/adapter.mjs";
import { switchServiceVersion } from "../src/service-supervisor.mjs";

function requestGateway({ url, apiKey, ca, agent = false, method = "GET", reqPath = "/v1beta/models" }) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: reqPath,
      method,
      ca,
      agent,
      headers: { Authorization: `Bearer ${apiKey}` },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), reused: req.reusedSocket }));
    });
    req.on("error", reject);
    req.end();
  });
}

function observeGatewayConnection() {
  let closed;
  return {
    createServerImpl(options, handle) {
      const server = https.createServer(options, handle);
      server.once("connection", socket => { closed = new Promise(resolve => socket.once("close", resolve)); });
      return server;
    },
    get closed() { return closed; },
  };
}

test("gateway defers handoff until the pooled connection closes, then preserves the endpoint and CA ownership", async t => {
  let owner = "old";
  const connection = observeGatewayConnection();
  const agent = new https.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const oldGateway = await startAntigravityGateway({
    protocol: "genai",
    models: ["ccdx-copilot-gpt-5.4-high"],
    createServerImpl: connection.createServerImpl,
    handle(req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ owner, url: req.url }));
    },
  });
  t.after(() => oldGateway.close());

  const url = oldGateway.environment.AGY_LLM_GATEWAY_URL;
  const apiKey = oldGateway.environment.AGY_LLM_GATEWAY_API_KEY;
  const caPath = oldGateway.environment.AGY_LLM_GATEWAY_CA_CERT;
  const ca = fs.readFileSync(caPath, "utf8");

  oldGateway.observe("inference");
  const handoff = oldGateway.exportHandoff();
  validateAntigravityGatewayHandoff(handoff);
  assert.equal(handoff.observation.scope, "inference");

  const firstFree = once(agent, "free");
  const first = await requestGateway({ url, apiKey, ca, agent });
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body).owner, "old");
  await firstFree;
  assert.equal(oldGateway.busy(), false, "an idle connection does not count as an active request");
  assert.equal(oldGateway.handoffBusy(), true, "an idle Keep-Alive connection still belongs to the old gateway");
  assert.throws(() => oldGateway.exportHandoff(), { message: "antigravity_gateway_active" });
  await assert.rejects(() => oldGateway.suspend(), { message: "antigravity_gateway_active" });

  const secondFree = once(agent, "free");
  const reused = await requestGateway({ url, apiKey, ca, agent });
  assert.equal(reused.reused, true);
  assert.equal(reused.status, 200);
  assert.equal(JSON.parse(reused.body).owner, "old");
  await secondFree;

  agent.destroy();
  await connection.closed;
  assert.equal(oldGateway.handoffBusy(), false);
  await oldGateway.suspend();
  assert.equal(oldGateway.active(), false);
  assert.equal(fs.existsSync(caPath), true, "suspend must preserve loopback.pem for new worker");

  owner = "new";
  const newGateway = await startAntigravityGateway({
    restore: handoff,
    ownsDirectory: false,
    handle(req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ owner, url: req.url }));
    },
  });
  t.after(() => newGateway.close());

  assert.equal(newGateway.environment.AGY_LLM_GATEWAY_URL, url);
  assert.equal(newGateway.environment.AGY_LLM_GATEWAY_CA_CERT, caPath);
  assert.equal(newGateway.observation().scope, "inference");

  newGateway.commitOwnership();
  oldGateway.close();
  assert.equal(fs.existsSync(caPath), true, "closing retired worker after commit must not delete loopback.pem");

  const after = await requestGateway({ url, apiKey, ca });
  assert.equal(after.status, 200);
  assert.equal(JSON.parse(after.body).owner, "new");

  newGateway.close();
  assert.equal(fs.existsSync(caPath), false, "closing committed owner removes loopback.pem");
});

test("gateway rollback preserves loopback.pem and lets old listener resume the exact port", async t => {
  const oldGateway = await startAntigravityGateway({
    protocol: "genai",
    handle(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ resumed: true }));
    },
  });
  t.after(() => oldGateway.close());

  const url = oldGateway.environment.AGY_LLM_GATEWAY_URL;
  const apiKey = oldGateway.environment.AGY_LLM_GATEWAY_API_KEY;
  const caPath = oldGateway.environment.AGY_LLM_GATEWAY_CA_CERT;
  const ca = fs.readFileSync(caPath, "utf8");
  const handoff = oldGateway.exportHandoff();

  await oldGateway.suspend();
  const candidate = await startAntigravityGateway({
    restore: handoff,
    ownsDirectory: false,
    handle(_req, res) { res.writeHead(200); res.end("candidate"); },
  });
  // Abort before commitOwnership(): candidate closes without deleting caPath.
  candidate.close();
  assert.equal(fs.existsSync(caPath), true, "uncommitted candidate close must preserve loopback.pem");

  await oldGateway.resume();
  assert.equal(oldGateway.active(), true);
  const reply = await requestGateway({ url, apiKey, ca });
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse(reply.body).resumed, true);
});

test("in-flight gateway request marks gateway busy and blocks exportHandoff/suspend", async t => {
  let releaseResponse;
  let requestArrived;
  const arrived = new Promise(resolve => { requestArrived = resolve; });
  const connection = observeGatewayConnection();
  const gateway = await startAntigravityGateway({
    protocol: "genai",
    createServerImpl: connection.createServerImpl,
    handle(_req, res) {
      requestArrived();
      releaseResponse = () => { res.writeHead(200); res.end("done"); };
    },
  });
  t.after(() => gateway.close());

  const url = gateway.environment.AGY_LLM_GATEWAY_URL;
  const apiKey = gateway.environment.AGY_LLM_GATEWAY_API_KEY;
  const ca = fs.readFileSync(gateway.environment.AGY_LLM_GATEWAY_CA_CERT, "utf8");

  const pendingReq = requestGateway({ url, apiKey, ca });
  await arrived;
  assert.equal(gateway.busy(), true);
  assert.throws(() => gateway.exportHandoff(), { message: "antigravity_gateway_active" });
  await assert.rejects(() => gateway.suspend(), { message: "antigravity_gateway_active" });

  releaseResponse();
  const reply = await pendingReq;
  assert.equal(reply.status, 200);
  await connection.closed;
  assert.equal(gateway.busy(), false);
});

test("adapter and antigravity runtime hand off an idle enterprise gateway seamlessly across workers", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-gw-adapter-handoff-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
  fs.mkdirSync(path.join(home, ".config", "codex-copilot-dx"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".config", "codex-copilot-dx", "config.json"),
    JSON.stringify({ gemini_antigravity_enabled: true }),
  );
  const models = [{
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    supported_endpoints: ["/chat/completions"],
    capabilities: { type: "chat", limits: { max_context_window_tokens: 200000, max_output_tokens: 16000 }, supports: { streaming: true, tool_calls: true } },
  }];

  const appControlA = createApplicationControl({
    env,
    home,
    platform: "darwin",
    signalProcess: () => {},
    inspectGemini: async () => ({ status: "stopped", app: "/Applications/Antigravity.app", version: "2.38.0" }),
    managedGeminiGateway: async () => false,
    launchGatewayApp: async () => process.pid,
  });
  const appControlB = createApplicationControl({
    env,
    home,
    platform: "darwin",
    signalProcess: () => {},
  });

  const serverA = await startAdapter(0, "127.0.0.1", {
    env,
    rebindable: true,
    codexModelRegistry: { models },
    dashboardOptions: { home, serviceControl: { applicationControl: appControlA } },
    antigravityOptions: { readToken: () => "synthetic-token", env, home },
  });
  t.after(() => { serverA.ccdxCleanup?.(); serverA.close(); serverA.closeAllConnections?.(); });

  const serverB = await startAdapter(0, "127.0.0.1", {
    env,
    rebindable: true,
    codexModelRegistry: { models },
    dashboardOptions: { home, serviceControl: { applicationControl: appControlB } },
    antigravityOptions: { readToken: () => "synthetic-token", env, home },
  });
  t.after(() => { serverB.ccdxCleanup?.(); serverB.close(); serverB.closeAllConnections?.(); });

  // Open an enterprise gateway on worker A via Antigravity control endpoint.
  const portA = serverA.address().port;
  const openRes = await fetch(`http://127.0.0.1:${portA}/_ccdx/ui/gemini`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CCDX-Dashboard": "1", Origin: `http://127.0.0.1:${portA}` },
    body: JSON.stringify({ action: "gateway-open", wire_protocol: "genai" }),
  });
  assert.equal(openRes.status, 200);
  const snapA = await openRes.json();
  assert.equal(snapA.enterprise_gateway_running, true);
  assert.equal(appControlA.antigravityGatewayInUse(), true);
  assert.equal(serverA.ccdxGatewayBusy(), false);

  // Export state from worker A -> import into warming worker B -> release A -> promote B -> commit B -> cleanup A.
  const state = serverA.ccdxExportState();
  assert.ok(state.antigravityGateway?.listener?.port > 0);
  const url = `https://127.0.0.1:${state.antigravityGateway.listener.port}`;
  const apiKey = state.antigravityGateway.listener.apiKey;
  const caPath = state.antigravityGateway.listener.caPath;
  const ca = fs.readFileSync(caPath, "utf8");

  await serverB.ccdxImportState(state);
  await serverA.ccdxReleaseGateway();
  await serverB.ccdxPromoteGateway();
  serverB.ccdxCommitGateway();
  serverA.ccdxCleanup();
  serverA.close();

  assert.equal(fs.existsSync(caPath), true);
  assert.equal(appControlB.antigravityGatewayInUse(), true);
  assert.equal(serverB.ccdxSnapshot().gemini.enterprise_gateway_running, true);

  const catalogRes = await requestGateway({ url, apiKey, ca, reqPath: "/v1beta/models" });
  assert.equal(catalogRes.status, 200);
  const catalogJson = JSON.parse(catalogRes.body);
  assert.ok(Array.isArray(catalogJson.models) && catalogJson.models.length > 0);
});

test("switchServiceVersion hands off idle gateway when candidate supports it, and refuses when candidate lacks capability", async () => {
  const mkFixture = ({ candidateSupportsHandoff }) => {
    const events = [];
    const baseline = {
      version: "1.6.13",
      fingerprint: "fp",
      business: [],
      busy: false,
      antigravity_gateway_active: false,
      antigravity_gateway_present: true,
      antigravity_gateway_handoff: true,
      activity: { active: 0, total: 5 },
      health: {},
    };
    const worker = {
      async call(action) {
        events.push(`old:${action}`);
        return { ...baseline, ...(action === "quiesce" ? { state: { version: 1, antigravityGateway: { listener: { version: 1 } } } } : {}) };
      },
      async stop() { events.push("old:stop"); },
      notice: code => events.push(`old:notice:${code}`),
    };
    const candidate = {
      version: "1.6.14",
      target: "/tmp/candidate",
      cleanup: () => events.push("candidate:cleanup"),
      install: async () => {
        events.push("candidate:install");
        return { commit: () => events.push("candidate:commit"), rollback: () => events.push("candidate:rollback") };
      },
    };
    const launch = () => ({
      ready: Promise.resolve({
        ...baseline,
        version: "1.6.14",
        antigravity_gateway_handoff: candidateSupportsHandoff,
      }),
      async call(action) {
        events.push(`new:${action}`);
        return { ...baseline, version: "1.6.14", antigravity_gateway_handoff: candidateSupportsHandoff };
      },
      async stop() { events.push("new:stop"); },
      notice: code => events.push(`new:notice:${code}`),
    });
    return { worker, current: { cleanup: () => events.push("old:cleanup") }, candidate, baseline, launch, events };
  };

  const compatible = mkFixture({ candidateSupportsHandoff: true });
  const switched = await switchServiceVersion(compatible);
  assert.equal(switched.version, "1.6.14");
  assert.ok(compatible.events.includes("new:import"));
  assert.ok(compatible.events.includes("old:release"));
  assert.ok(compatible.events.includes("new:promote"));
  assert.ok(compatible.events.includes("new:commit"));

  const incompatible = mkFixture({ candidateSupportsHandoff: false });
  await assert.rejects(switchServiceVersion(incompatible), { message: "antigravity_gateway_active" });
  assert.equal(incompatible.events.includes("candidate:install"), false);
  assert.equal(incompatible.events.includes("old:release"), false);
});
