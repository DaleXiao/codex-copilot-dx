import { open, readFile } from "node:fs/promises";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import { createHash } from "node:crypto";
import { ADAPTER_VERSION } from "./running-adapter.mjs";
import { DASHBOARD_ASSETS, DASHBOARD_BUNDLE_ASSETS } from "./dashboard-assets.mjs";

const DEFAULT_ASSET_CACHE_IDLE_MS = 5 * 60 * 1000;
const loaded = new Map(), mediaChecksums = new Map();
let assetCacheIdleMs = DEFAULT_ASSET_CACHE_IDLE_MS;
let idleEvictTimer = null;
let versionCheck;

function clearIdleEviction() {
  if (!idleEvictTimer) return;
  clearTimeout(idleEvictTimer);
  idleEvictTimer = null;
}

function touchAssetCache() {
  clearIdleEviction();
  if (!(assetCacheIdleMs > 0) || loaded.size === 0) return;
  idleEvictTimer = setTimeout(() => {
    idleEvictTimer = null;
    loaded.clear();
  }, assetCacheIdleMs);
  idleEvictTimer.unref?.();
}

export function dashboardAssetCacheStats() {
  return { entries: loaded.size, idleMs: assetCacheIdleMs };
}

export function clearDashboardAssetCache() {
  clearIdleEviction();
  loaded.clear();
}

export function configureDashboardAssetCache({ idleMs } = {}) {
  if (Number.isFinite(idleMs) && idleMs >= 0) assetCacheIdleMs = idleMs;
  touchAssetCache();
}

function checkVersion() {
  versionCheck ||= readFile(new URL("../package.json", import.meta.url), "utf8").then(text => {
    if (JSON.parse(text).version !== ADAPTER_VERSION) throw new Error("Dashboard files changed; restart CCDX before loading the new dashboard");
  }).finally(() => { versionCheck = null; });
  return versionCheck;
}

const isStreamedMedia = type => type.startsWith("video/") || type.startsWith("image/");

async function digestFile(file) {
  const hash = createHash("sha256");
  const stream = file.createReadStream({ start: 0, autoClose: false });
  for await (const chunk of stream) hash.update(chunk);
  return `"${hash.digest("hex")}"`;
}

function asset(name) {
  if (!loaded.has(name)) loaded.set(name, (async () => {
    await checkVersion();
    let body, type;
    if (name === "/dashboard.js") {
      // Read bundle members directly so per-file buffers are not double-cached in RAM.
      const files = await Promise.all(DASHBOARD_BUNDLE_ASSETS.map(member => readFile(new URL(DASHBOARD_ASSETS.get(member)[0], import.meta.url))));
      body = Buffer.concat(files.flatMap((buf, i) => [Buffer.from("// " + DASHBOARD_BUNDLE_ASSETS[i] + "\n"), buf, Buffer.from("\n;\n")]));
      type = "text/javascript; charset=utf-8";
    } else if (name === "/language-en.js") {
      const source = loaded.has("/language.js")
        ? (await loaded.get("/language.js")).body.toString()
        : await readFile(new URL(DASHBOARD_ASSETS.get("/language.js")[0], import.meta.url), "utf8");
      body = Buffer.from(source.replace(/(:\s*\["(?:\\.|[^"\\])*",) "(?:\\.|[^"\\])*"\],/g, "$1 null],"));
      type = DASHBOARD_ASSETS.get(name)[1];
    } else {
      const [file, contentType] = DASHBOARD_ASSETS.get(name);
      type = contentType;
      body = await readFile(new URL(file, import.meta.url));
      if (type.startsWith("text/html")) body = Buffer.from(body.toString().replace(/(src|href)="(\/[a-z-]+\.(?:js|css))"/g, `$1="$2?v=${ADAPTER_VERSION}"`));
    }
    // A cold asset may be requested after the on-disk package was replaced.
    await checkVersion();
    const entry = { body, type, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
    if (loaded.has(name)) touchAssetCache();
    return entry;
  })().catch(error => {
    loaded.delete(name);
    if (loaded.size === 0) clearIdleEviction();
    throw error;
  }));
  touchAssetCache();
  return loaded.get(name);
}

function waitDrain(res) {
  return new Promise(resolve => {
    const off = res.off?.bind(res) || res.removeListener?.bind(res);
    const done = () => {
      off?.("drain", done);
      off?.("close", done);
      off?.("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

async function streamFileToResponse(file, res) {
  const stream = file.createReadStream({ start: 0, autoClose: false });
  try {
    for await (const chunk of stream) {
      if (res.destroyed || res.writableEnded) break;
      if (res.write(chunk) === false && !res.destroyed && !res.writableEnded && typeof res.once === "function") await waitDrain(res);
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (error) {
    stream.destroy();
    if (!res.destroyed && !res.writableEnded) res.destroy?.(error);
    throw error;
  }
}

export async function serveDashboard(req, res, pathname) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)
    || req.headers?.host === undefined
    || !isLoopbackHostHeader(req.headers.host)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("The CCDX dashboard is available only at a loopback address.");
    return;
  }

  const version = new URL(req.url || pathname, "http://localhost").searchParams.get("v");
  if (version && version !== ADAPTER_VERSION) {
    res.writeHead(409, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });res.end("Dashboard version changed. Reload this page.");return;
  }
  const [filename, type] = DASHBOARD_ASSETS.get(pathname) || [];
  if (!type || !isStreamedMedia(type)) {
    const entry = await asset(pathname);
    const unchanged = sendAssetHeaders(req, res, entry);
    res.end(unchanged || req.method === "HEAD" ? undefined : entry.body);
    return;
  }
  await checkVersion();
  const file = await open(new URL(filename, import.meta.url), "r");
  try {
    const info = await file.stat({ bigint: true });
    const revision = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
    let known = mediaChecksums.get(pathname);
    if (known?.revision !== revision) {
      known = { revision, etag: await digestFile(file) };
      mediaChecksums.set(pathname, known);
    }
    await checkVersion();
    const unchanged = sendAssetHeaders(req, res, { type, size: Number(info.size), etag: known.etag });
    if (unchanged || req.method === "HEAD") res.end();
    else await streamFileToResponse(file, res);
  } finally { await file.close(); }
}

function sendAssetHeaders(req, res, { type: contentType, size, etag }) {
  const html = contentType.startsWith("text/html");
  const unchanged = !html && String(req.headers?.["if-none-match"] || "").split(/\s*,\s*/).includes(etag);
  res.writeHead(unchanged ? 304 : 200, {
    "Content-Type": contentType,
    "Cache-Control": html ? "no-store" : "no-cache",
    ...(html ? {} : { ETag: etag }),
    ...(!unchanged && Number.isFinite(size) ? { "Content-Length": String(size) } : {}),
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src data:; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  return unchanged;
}
