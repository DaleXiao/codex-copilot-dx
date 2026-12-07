import https from "node:https";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveNetworkRoute, networkProxyFor, bypassNetworkProxy } from "../network-route.mjs";
import { createProxyAgent } from "../proxy-tunnel.mjs";
import { apiUrl, accessError } from "../access-settings.mjs";
import { privateHelperEnvironment } from "../private-helper-environment.mjs";
import { transportErrorDetails } from "../operation-error.mjs";
import { apiTargetAllowed } from "../api-target.mjs";
import { proveUpstreamNotSent } from "../source-transport.mjs";
import { loadRuntimeConfig } from "../runtime-config.mjs";

const WINDOWS_WORKER_MIN_TIMEOUT_MS = 600_000;

export async function createApiNetwork({ targets, geminiModelsUrl, env = process.env, platform = process.platform, signal,
  requestImpl = https.request, exec = promisify(execFile), startWindowsNetwork, connectTimeoutMs = 30_000, windowsRequestTimeoutMs } = {}) {
  const urls = new Set(targets.map(raw => new URL(apiUrl(raw)).href));if (!urls.size || urls.size > 8) throw accessError("ccdx_api_url_invalid");
  const first = new URL([...urls][0]);
  if (geminiModelsUrl && !urls.has(new URL(apiUrl(geminiModelsUrl)).href)) throw accessError("ccdx_api_url_invalid");
  async function readRoute(routeSignal) {
    const plan = resolveNetworkRoute({ env, checkApi: false });
    if (platform !== "darwin" || networkProxyFor(first, plan) || bypassNetworkProxy(first.hostname, first.port || 443, plan)) return plan;
    const { stdout } = await exec("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 2500, maxBuffer: 65536, signal: routeSignal });
    return resolveNetworkRoute({ env, systemProxy: stdout, checkApi: false });
  }
  const usesWindowsWorker = routePlan => platform === "win32" && !networkProxyFor(first, routePlan) && !bypassNetworkProxy(first.hostname, first.port || 443, routePlan);
  const plan = await readRoute(signal);
  let worker;
  if (usesWindowsWorker(plan)) {
      const start = startWindowsNetwork || (await import("../windows-http-network.mjs")).startWindowsHttpNetwork;
      const runtime = loadRuntimeConfig(env);
      const requestTimeoutMs = Math.max(
        WINDOWS_WORKER_MIN_TIMEOUT_MS,
        runtime.upstreamTimeoutMs,
        runtime.streamHandshakeTimeoutMs,
        runtime.streamIdleTimeoutMs,
        runtime.antigravityCopilotTimeoutMs || 0,
        windowsRequestTimeoutMs || 0,
      );
      worker = await start({ target: "api", apiTargets: [...urls], geminiModelsUrl, env: privateHelperEnvironment(env), signal, requestTimeoutMs });
      requestImpl = worker.requestImpl;
  }
  const agent = worker ? undefined : createProxyAgent(plan, { timeoutMs: connectTimeoutMs, freeSocketTimeoutMs: 60_000 });
  let closed = false, broken = false, retiring = false, active = 0;
  const retiringWaiters = [];
  const close = () => {
    if (closed) return;closed = true;agent?.destroy();worker?.close();
    for (const resolve of retiringWaiters.splice(0)) resolve();
  };
  return {
    healthy: () => !closed && !broken && !retiring && (!worker || worker.healthy()),
    routeUnchanged: async ({ signal } = {}) => {
      const next = await readRoute(signal);
      return JSON.stringify(plan) === JSON.stringify(next) && Boolean(worker) === usesWindowsWorker(next);
    },
    fetch(raw, init = {}) {
      return new Promise((resolve, reject) => {
        let url;try { url = new URL(raw); } catch { reject(proveUpstreamNotSent(accessError("ccdx_api_url_invalid")));return; }
        if (closed || retiring || !apiTargetAllowed(url.href, [...urls], init.method || "GET", geminiModelsUrl) || !["GET", "POST"].includes(init.method || "GET")) { reject(proveUpstreamNotSent(accessError("ccdx_api_url_invalid")));return; }
        if (init.signal?.aborted) { reject(proveUpstreamNotSent(init.signal.reason));return; }
        active++;
        let req, incoming, socket, timer, phase = "request", handedOff = false, released = false, bodyFinished = false, reported = false;
        const bodySent = () => {
          if (!reported && bodyFinished && (socket || worker) && phase === "request") {
            reported = true;init.onBodySent?.();
          }
        };
        const release = () => { if (released) return;released = true;active--;if (retiring && !active) close(); };
        const lookup = error => { phase = error ? "dns" : "connect"; };
        const connected = () => { phase = "tls"; };
        const secure = () => { clearTimeout(timer);phase = "request";bodySent(); };
        const cleanup = () => {
          clearTimeout(timer);
          init.signal?.removeEventListener("abort", abort);
          socket?.off("lookup", lookup);socket?.off("connect", connected);socket?.off("secureConnect", secure);
        };
        const failed = error => {
          if (!handedOff && !init.signal?.aborted) broken = true;
          cleanup();
          const failure = new Error("API transport failed", { cause: error });
          failure.transport = { ...transportErrorDetails(error), phase, reused_socket: typeof req?.reusedSocket === "boolean" ? req.reusedSocket : null };
          if (requestImpl === https.request && !handedOff && !req?.reusedSocket &&
            (!socket && !req?.socket || ["dns","connect","tls"].includes(phase))) proveUpstreamNotSent(failure);
          release();
          reject(failure);
        };
        const abort = () => { req?.destroy(init.signal.reason || accessError("ccdx_api_cancelled"));incoming?.destroy(); };
        try {
          req = requestImpl({ hostname: worker ? url.hostname : url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 443), protocol: "https:", path: url.pathname + url.search,
            method: init.method || "GET", headers: { ...Object.fromEntries(new Headers(init.headers)), "accept-encoding": "identity" }, agent, rejectUnauthorized: true }, res => {
            phase = "response";incoming = res;
            const finished = () => { cleanup();release(); };
            res.once("end", finished);res.once("close", finished);res.on("error", failed);
            const headers = new Headers();for (const [key, value] of Object.entries(res.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(key, String(item));
            try {
              const empty = [204, 205, 304].includes(res.statusCode);if (empty) res.resume();
              // Pull only when the consumer reads; eager Node 22 delivery can enqueue after cancellation.
              const response = new Response(empty ? null : Readable.toWeb(res, { strategy: { highWaterMark: 0 } }), { status: res.statusCode, headers });
              handedOff = true;resolve(response);
            }
            catch (error) { failed(error);res.destroy(); }
          });
          req.once("socket", value => {
            socket = value;
            if (!value.connecting || req.reusedSocket) { bodySent();return; }
            phase = "connect";value.once("lookup", lookup);value.once("connect", connected);value.once("secureConnect", secure);
            timer = setTimeout(() => req.destroy(Object.assign(new Error("Upstream connection timed out"), { code: "ETIMEDOUT", syscall: "connect" })), connectTimeoutMs);
            timer.unref?.();
          });
          req.once("finish", () => { bodyFinished = true;bodySent(); });
          req.on("error", failed);init.signal?.addEventListener("abort", abort, { once: true });
          if (init.signal?.aborted) { abort();return; }req.end(init.body);
        } catch (error) { failed(error);req?.destroy(); }
      });
    },
    retire() {
      retiring = true;
      if (closed) return Promise.resolve();
      if (!active) { close();return Promise.resolve(); }
      return new Promise(resolve => { retiringWaiters.push(resolve); });
    },
    close,
  };
}
