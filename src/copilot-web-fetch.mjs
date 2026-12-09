import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { lookup } from "node:dns/promises";
import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { promisify } from "node:util";
import { createProxyAgent } from "./proxy-tunnel.mjs";
import { resolveNetworkRoute, networkProxyFor } from "./network-route.mjs";
import { readBoundedResponseText } from "./http-transport.mjs";

const execute = promisify(execFile);
const MACOS_PROXY_CACHE_TTL_MS = 5000;
let cachedMacosProxy = null;

async function readMacosSystemProxy(signal) {
  const now = Date.now();
  if (cachedMacosProxy && now < cachedMacosProxy.expiresAt) return cachedMacosProxy.stdout;
  const { stdout } = await execute("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 2500, maxBuffer: 65536, signal });
  cachedMacosProxy = { stdout, expiresAt: Date.now() + MACOS_PROXY_CACHE_TTL_MS };
  return stdout;
}

function fetchError(message) {
  return Object.assign(new Error(message), { statusCode: 503, code: "ccdx_copilot_web_fetch_unavailable" });
}

const reservedIPv4 = new BlockList(), publicIPv6 = new BlockList(), reservedIPv6 = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) {
  reservedIPv4.addSubnet(address, prefix, "ipv4");
}
publicIPv6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]])
  reservedIPv6.addSubnet(address, prefix, "ipv6");

function publicAddress(address) {
  switch (isIP(address)) {
    case 4: return !reservedIPv4.check(address, "ipv4");
    case 6: return publicIPv6.check(address, "ipv6") && !reservedIPv6.check(address, "ipv6");
    default: return false;
  }
}

async function resolvePublicPage(value, signal, resolve) {
  signal?.throwIfAborted();
  const url = new URL(value), host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !host)
    throw fetchError("Copilot page reading requires a public HTTP or HTTPS URL");
  if (isIP(host) ? !publicAddress(host) : !host.includes(".") || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host))
    throw fetchError("Copilot page reading requires a public destination");
  if (isIP(host)) return { url, host, address: host, family: isIP(host) };
  {
    const limit = AbortSignal.timeout(2500);
    const deadline = signal ? AbortSignal.any([signal, limit]) : limit;
    let cancel;
    const abort = new Promise((_, reject) => {
      cancel = () => reject(deadline.reason);
      deadline.addEventListener("abort", cancel, { once: true });
      if (deadline.aborted) cancel();
    });
    try {
      const addresses = await Promise.race([resolve(host, { all: true }), abort]);
      if (!addresses.length || addresses.some(row => !publicAddress(row.address)))
        throw fetchError("Copilot page reading requires a public destination");
      return { url, host, address: addresses[0].address, family: addresses[0].family };
    } finally { deadline.removeEventListener("abort", cancel); }
  }
}

const pageLimit = 2 * 1024 * 1024;

function requestPublicPage(target, signal, plan) {
  const { url, host, address, family } = target;
  const secure = url.protocol === "https:";
  const route = networkProxyFor(url, plan);
  if (route && !secure) throw fetchError("Use an HTTPS page with the configured proxy");
  const agent = route ? createProxyAgent(plan, { targetAddress: address, timeoutMs: 8000 }) : undefined;
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).get(url, {
      signal, agent: agent || false, ...(secure && !isIP(host) ? { servername: host } : {}),
      lookup(_host, options, callback) {
        if (options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      headers: { Accept: "text/html, text/plain, text/markdown, application/json", "Accept-Encoding": "identity", "User-Agent": "CCDX web reader" },
    }, response => {
      response.once("close", () => agent?.destroy());
      if (!route && response.socket?.remoteAddress !== address
        && response.socket?.remoteAddress !== "::ffff:" + address) {
        response.destroy();reject(fetchError("Page connection did not match its verified address"));return;
      }
      resolve(response);
    });
    request.on("error", error => { agent?.destroy();reject(error); });
  });
}

function replaceAnchorTags(html) {
  const lower = html.toLowerCase();
  let out = "", pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf("<a", pos);
    if (start < 0) { out += html.slice(pos); break; }
    const nextChar = lower[start + 2];
    if (nextChar && nextChar !== ">" && !/\s/.test(nextChar)) {
      out += html.slice(pos, start + 2);
      pos = start + 2;
      continue;
    }
    const openEnd = html.indexOf(">", start + 2);
    if (openEnd < 0) { out += html.slice(pos); break; }
    const closeStart = lower.indexOf("</a", openEnd + 1);
    if (closeStart < 0) { out += html.slice(pos); break; }
    let closeEnd = closeStart + 3;
    while (closeEnd < html.length && /\s/.test(html[closeEnd])) closeEnd++;
    if (html[closeEnd] !== ">") {
      out += html.slice(pos, openEnd + 1);
      pos = openEnd + 1;
      continue;
    }
    const attrs = html.slice(start + 2, openEnd);
    const hrefMatch = /\bhref\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/i.exec(attrs);
    if (!hrefMatch) {
      out += html.slice(pos, openEnd + 1);
      pos = openEnd + 1;
      continue;
    }
    const href = hrefMatch[1] ?? hrefMatch[2];
    const label = html.slice(openEnd + 1, closeStart).replace(/<[^>]*>/g, "").trim();
    out += html.slice(pos, start) + `[${label}](${href})`;
    pos = closeEnd + 1;
  }
  return out;
}

function pageText(value, mediaType) {
  if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml") return value;
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  const withoutIgnored = value
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  return replaceAnchorTags(withoutIgnored)
    .replace(/<\/?(?:br|p|li|h[1-6]|tr|section|article|pre|div)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => {
      if (name[0] !== "#") return entities[name.toLowerCase()] ?? match;
      const number = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : match;
    })
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export async function createCopilotPageReader({ urls, signal, resolve = lookup, request = requestPublicPage, env = process.env } = {}) {
  const allowed = new Set(urls.map(value => new URL(value).href));
  const lifecycle = new AbortController();
  let plan = resolveNetworkRoute({ env, checkApi: false });
  if (process.platform === "darwin" && (!plan.http || !plan.https)) {
    const stdout = await readMacosSystemProxy(signal);
    plan = resolveNetworkRoute({ env, systemProxy: stdout, checkApi: false });
  }
  if (process.platform === "win32" && !plan.https && !plan.http && request === requestPublicPage)
    throw fetchError("Live pages require an explicit proxy on Windows; use indexed excerpts otherwise");
  return {
    async read(value, { start = 0, maxLength = 20000 } = {}) {
      const initial = new URL(value).href;
      if (!allowed.has(initial)) throw fetchError("Page is outside the approved request");
      const deadline = AbortSignal.any([AbortSignal.timeout(12_000), lifecycle.signal, ...(signal ? [signal] : [])]);
      let url = initial;
      for (let redirects = 0; redirects <= 4; redirects++) {
        const target = await resolvePublicPage(url, deadline, resolve);
        const response = await request(target, deadline, plan);
        const status = response.statusCode ?? response.status;
        const header = name => response.headers.get?.(name) ?? response.headers[name];
        const close = () => response.destroy?.() ?? response.body?.cancel();
        const location = header("location");
        if ([301, 302, 303, 307, 308].includes(status) && typeof location === "string") {
          await close();
          const destination = new URL(location, url);
          if (target.url.protocol === "https:" && destination.protocol !== "https:") throw fetchError("Page redirect would downgrade HTTPS");
          url = destination.href;continue;
        }
        const type = String(header("content-type") || "").split(";", 1)[0].trim().toLowerCase();
        const encoding = header("content-encoding");
        if (status < 200 || status >= 300 || !(type.startsWith("text/") || ["application/json", "application/xhtml+xml"].includes(type))
          || (encoding != null && encoding !== "identity")) {
          await close();throw fetchError("Page did not return a readable public document");
        }
        const text = await readBoundedResponseText(response instanceof Response ? response : new Response(Readable.toWeb(response),
          { headers: response.headers }), { maxBytes: pageLimit, signal: deadline, label: "Public page" });
        return pageText(text, type).slice(start, start + maxLength);
      }
      throw fetchError("Page exceeded the redirect limit");
    },
    close() { lifecycle.abort(); },
  };
}
