import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createAdapterHandler } from "../src/adapter.mjs";

const textEncoder = new TextEncoder();

function encodeSseItem(item) {
  if (item instanceof Uint8Array) return item;
  if (typeof item === "string") return textEncoder.encode(item);
  const prefix = item?.type ? `event: ${item.type}\n` : "";
  return textEncoder.encode(`${prefix}data: ${JSON.stringify(item)}\n\n`);
}

export function jsonRequest(body, contentEncoding, headers = {}) {
  const req = Readable.from([body]);
  req.headers = { ...headers };
  if (contentEncoding) req.headers["content-encoding"] = contentEncoding;
  return req;
}

export function createMockResponse({ onWrite, failWrite = false, onFlushHeaders } = {}) {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writableFinished = false;
  res.headersSent = false;
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];

  let finish;
  res.finished = new Promise((resolve) => { finish = resolve; });

  res.setHeader = (name, value) => {
    res.headers[name] = value;
    return res;
  };
  res.writeHead = (statusCode, headers = {}) => {
    res.statusCode = statusCode;
    res.headers = { ...res.headers, ...headers };
    res.headersSent = true;
    return res;
  };
  res.flushHeaders = () => {
    res.headersSent = true;
    onFlushHeaders?.(res);
  };
  res.write = (chunk) => {
    if (failWrite) {
      res.destroyed = true;
      queueMicrotask(() => res.emit("close"));
      return false;
    }
    const buf = Buffer.from(chunk);
    res.chunks.push(buf);
    if (onWrite) {
      const result = onWrite(buf, res);
      if (result !== undefined) return result;
    }
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined && !failWrite) res.chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.writableFinished = true;
    res.emit("finish");
    finish();
    return res;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit("close");
    finish();
    return res;
  };
  res.text = () => Buffer.concat(res.chunks).toString("utf8");
  res.json = () => JSON.parse(res.text());
  return res;
}

export async function invokeHandler(
  handler,
  {
    method = "POST",
    url = "/v1/responses",
    body,
    rawBody,
    headers = {},
    contentEncoding,
    remoteAddress = "127.0.0.1",
    onRequest,
    waitForFinish = false,
    resOptions,
  } = {},
) {
  let payload;
  if (rawBody !== undefined) {
    payload = Buffer.isBuffer(rawBody) || typeof rawBody === "string" ? [rawBody] : rawBody;
  } else if (body !== undefined) {
    payload = [Buffer.from(JSON.stringify(body))];
  } else {
    payload = [];
  }
  const req = Readable.from(payload);
  req.method = method;
  req.url = url;
  req.headers = { ...headers };
  if (contentEncoding) req.headers["content-encoding"] = contentEncoding;
  if (remoteAddress !== undefined) req.socket = { remoteAddress };

  const res = createMockResponse(resOptions);
  onRequest?.(req, res);

  const pending = handler(req, res);
  if (waitForFinish) {
    await Promise.all([pending, res.finished]);
  } else {
    await pending;
  }
  return {
    status: res.statusCode,
    headers: res.headers,
    text: res.text(),
    destroyed: res.destroyed,
    res,
  };
}

export function sseResponse(
  events,
  { status = 200, headers = {}, defer = false, beforeBody, close = true, onCancel } = {},
) {
  const mergedHeaders = { "content-type": "text/event-stream" };
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "content-type") delete mergedHeaders["content-type"];
    mergedHeaders[key] = value;
  }
  if (events == null || events instanceof ReadableStream) {
    return new Response(events, { status, headers: mergedHeaders });
  }
  const items = Array.isArray(events) ? events : [events];
  if (!defer && !beforeBody && close && !onCancel && items.every((item) => typeof item === "string")) {
    return new Response(items.join(""), { status, headers: mergedHeaders });
  }
  const stream = new ReadableStream({
    async start(controller) {
      if (defer) await new Promise((resolve) => setImmediate(resolve));
      if (beforeBody) await beforeBody(controller);
      for (const item of items) {
        controller.enqueue(encodeSseItem(item));
      }
      if (close) controller.close();
    },
    ...(onCancel ? { cancel: onCancel } : {}),
  });
  return new Response(stream, { status, headers: mergedHeaders });
}

export async function invokeAdapterRequest(options, req, sharedHandler) {
  const res = createMockResponse();
  const handler = sharedHandler || createAdapterHandler(options);
  try {
    const pending = handler(req, res);
    await Promise.all([pending, res.finished]);
    return {
      status: res.statusCode,
      headers: res.headers,
      text: res.text(),
      destroyed: res.destroyed,
    };
  } finally {
    if (!sharedHandler) handler.cleanup?.();
  }
}

export async function invokeAdapter(options, { method = "POST", url = "/v1/responses", body, headers = {} } = {}) {
  const normalizedHeaders = { host: "127.0.0.1:2026", "content-type": "application/json", ...headers };
  if (normalizedHeaders.host === undefined) delete normalizedHeaders.host;
  const req = jsonRequest(Buffer.from(JSON.stringify(body ?? {})), undefined, normalizedHeaders);
  req.method = method;
  req.url = url;
  req.socket = { remoteAddress: "127.0.0.1" };
  return invokeAdapterRequest(options, req);
}
