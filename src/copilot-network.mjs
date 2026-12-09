import { createApiNetwork } from "./providers/api-network.mjs";
import { proveUpstreamNotSent } from "./source-transport.mjs";

const PROXY_REVISION_MS = 30_000;
const MAX_TARGETS = 12;

function waitReadyWithSignal(ready, signal) {
  if (!signal) return ready;
  if (signal.aborted) return Promise.reject(proveUpstreamNotSent(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(proveUpstreamNotSent(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    ready.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export function createCopilotNetwork({ env = process.env, now = Date.now, create = createApiNetwork, platform = process.platform,
  initTimeoutMs = platform === "win32" ? 30_000 : 3500 } = {}) {
  const entries = new Map();
  const configured = Number(env.CCDX_COPILOT_CONNECT_TIMEOUT_MS);
  const connectTimeoutMs = Number.isSafeInteger(configured) && configured >= 1000 && configured <= 120_000 ? configured : 30_000;
  const retire = entry => { if (entry) void entry.ready.then(network => network.retire(), () => {}); };
  return async (url, init, { windowsRequestTimeoutMs } = {}) => {
    init.signal?.throwIfAborted();
    const key = platform === "win32" && windowsRequestTimeoutMs !== undefined
      ? JSON.stringify([url, windowsRequestTimeoutMs]) : url;
    for (let attempt = 0; attempt < 2; attempt++) {
      let entry = entries.get(key);
      if (!entry || now() >= entry.expires || entry.network && !entry.network.healthy()) {
        const previous = entry;
        entries.delete(key);
        if (entries.size >= MAX_TARGETS) {
          const [oldestKey, oldest] = entries.entries().next().value;
          entries.delete(oldestKey); retire(oldest);
        }
        const current = { expires: now() + PROXY_REVISION_MS };
        current.ready = Promise.resolve().then(async () => {
          const old = previous?.network;
          if (old?.healthy() && old.routeUnchanged) {
            try {
              if (await old.routeUnchanged({ signal: AbortSignal.timeout(3500) }) && old.healthy()) return old;
            } catch { /* Re-read the route before accepting any new traffic. */ }
          }
          retire(previous);
          return create({ targets: [url], env, platform, connectTimeoutMs, signal: AbortSignal.timeout(initTimeoutMs), windowsRequestTimeoutMs });
        }).then(network => {
          current.network = network;return network;
        }, error => {
          if (entries.get(key) === current) entries.delete(key);
          throw proveUpstreamNotSent(error);
        });
        entries.set(key, current);
        entry = current;
      }
      const network = await waitReadyWithSignal(entry.ready, init.signal);
      if (init.signal?.aborted) throw proveUpstreamNotSent(init.signal.reason);
      if (!network.healthy() && attempt === 0) continue;
      return network.fetch(url, init);
    }
  };
}

export const fetchCopilotNetwork = createCopilotNetwork();
