import { createApiNetwork } from "./providers/api-network.mjs";
import { proveUpstreamNotSent } from "./source-transport.mjs";

const PROXY_REVISION_MS = 30_000;
const REVALIDATE_BACKOFF_MS = 5_000;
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
  const buildNetwork = (url, windowsRequestTimeoutMs) => create({
    targets: [url], env, platform, connectTimeoutMs,
    signal: AbortSignal.timeout(initTimeoutMs), windowsRequestTimeoutMs,
  });
  const revalidate = (key, entry, url, windowsRequestTimeoutMs) => {
    if (entry.revalidating) return;
    const old = entry.network;
    entry.revalidating = (async () => {
      let unchanged = false;
      if (old?.healthy() && old.routeUnchanged) {
        try {
          unchanged = Boolean(await old.routeUnchanged({ signal: AbortSignal.timeout(3500) })) && old.healthy();
        } catch { /* Rebuild when route probe fails. */ }
      }
      if (unchanged) {
        if (entries.get(key) === entry) entry.expires = now() + PROXY_REVISION_MS;
        return;
      }
      const nextNetwork = await buildNetwork(url, windowsRequestTimeoutMs);
      if (entries.get(key) === entry) {
        entries.set(key, { expires: now() + PROXY_REVISION_MS, ready: Promise.resolve(nextNetwork), network: nextNetwork, revalidating: null });
        retire(entry);
      } else {
        void Promise.resolve(nextNetwork.retire()).catch(() => {});
      }
    })().catch(() => {
      if (entries.get(key) !== entry) return;
      if (old?.healthy()) entry.expires = now() + REVALIDATE_BACKOFF_MS;
      else { entries.delete(key); retire(entry); }
    }).finally(() => {
      entry.revalidating = null;
    });
  };
  return async (url, init, { windowsRequestTimeoutMs } = {}) => {
    init.signal?.throwIfAborted();
    const key = platform === "win32" && windowsRequestTimeoutMs !== undefined
      ? JSON.stringify([url, windowsRequestTimeoutMs]) : url;
    for (let attempt = 0; attempt < 2; attempt++) {
      let entry = entries.get(key);
      const unhealthy = Boolean(entry?.network && !entry.network.healthy());
      if (!entry || unhealthy || (!entry.network && now() >= entry.expires)) {
        const previous = entry;
        entries.delete(key);
        if (entries.size >= MAX_TARGETS) {
          const [oldestKey, oldest] = entries.entries().next().value;
          entries.delete(oldestKey); retire(oldest);
        }
        const current = { expires: now() + PROXY_REVISION_MS, revalidating: null };
        current.ready = Promise.resolve().then(async () => {
          retire(previous);
          return buildNetwork(url, windowsRequestTimeoutMs);
        }).then(network => {
          current.network = network; return network;
        }, error => {
          if (entries.get(key) === current) entries.delete(key);
          throw proveUpstreamNotSent(error);
        });
        entries.set(key, current);
        entry = current;
      } else if (entry.network && now() >= entry.expires) {
        revalidate(key, entry, url, windowsRequestTimeoutMs);
      }
      const network = entry.network ?? await waitReadyWithSignal(entry.ready, init.signal);
      if (init.signal?.aborted) throw proveUpstreamNotSent(init.signal.reason);
      if (!network.healthy() && attempt === 0) continue;
      return network.fetch(url, init);
    }
  };
}

export const fetchCopilotNetwork = createCopilotNetwork();
