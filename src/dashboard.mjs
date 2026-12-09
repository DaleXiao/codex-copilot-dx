import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isLoopbackAddress, isLoopbackHostHeader } from "./security.mjs";
import { createHash } from "node:crypto";
import { ADAPTER_VERSION } from "./running-adapter.mjs";
import { DASHBOARD_ASSETS, DASHBOARD_BUNDLE_ASSETS } from "./dashboard-assets.mjs";

const loaded = new Map();
let versionCheck;
function checkVersion() {
  versionCheck ||= readFile(new URL("../package.json", import.meta.url), "utf8").then(text => {
    if (JSON.parse(text).version !== ADAPTER_VERSION) throw new Error("Dashboard files changed; restart CCDX before loading the new dashboard");
  }).finally(() => { versionCheck = null; });
  return versionCheck;
}

const isStreamedMedia = type => type.startsWith("video/") || type.startsWith("image/");

async function digestFile(url) {
  const hash = createHash("sha256");
  const stream = createReadStream(url);
  for await (const chunk of stream) hash.update(chunk);
  return `"${hash.digest("hex")}"`;
}

function asset(name) {
  if (!loaded.has(name)) loaded.set(name, (async () => {
    await checkVersion();
    let body, type, url, size, etag;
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
      url = new URL(file, import.meta.url);
      type = contentType;
      if (isStreamedMedia(type)) {
        const info = await stat(url);
        size = info.size;
        etag = await digestFile(url);
      } else {
        body = await readFile(url);
        if (name === "/") body = Buffer.from(body.toString().replace(/(src|href)="(\/[a-z-]+\.(?:js|css))"/g, `$1="$2?v=${ADAPTER_VERSION}"`));
      }
    }
    // A cold asset may be requested after the on-disk package was replaced.
    await checkVersion();
    if (url && isStreamedMedia(type)) return { url, size, type, etag };
    return { body, type, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
  })().catch(error => { loaded.delete(name); throw error; }));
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

async function streamFileToResponse(url, res) {
  const stream = createReadStream(url);
  try {
    for await (const chunk of stream) {
      if (res.destroyed || res.writableEnded) break;
      if (res.write(chunk) === false && typeof res.once === "function") await waitDrain(res);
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
  const entry = await asset(pathname);
  const { body, url, size, type: contentType, etag } = entry;
  const unchanged = pathname !== "/" && String(req.headers?.["if-none-match"] || "").split(/\s*,\s*/).includes(etag);
  res.writeHead(unchanged ? 304 : 200, {
    "Content-Type": contentType,
    "Cache-Control": pathname === "/" ? "no-store" : "no-cache",
    ...(pathname === "/" ? {} : { ETag: etag }),
    ...(!unchanged && Number.isFinite(size) ? { "Content-Length": String(size) } : {}),
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src data:; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  if (unchanged || req.method === "HEAD") {
    res.end();
    return;
  }
  if (url) {
    await streamFileToResponse(url, res);
    return;
  }
  res.end(body);
}
