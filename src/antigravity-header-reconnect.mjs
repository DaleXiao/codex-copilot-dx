import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { httpError } from "./http-errors.mjs";
import { canonicalAntigravityJSON } from "./antigravity-history.mjs";

const replyDeliveryWindowMs = 60_000;
const transportFields = new Set(["requestId", "request_id", "traceId", "trace_id", "sessionId"]);

export function antigravityReconnectKey(owner, profile, scope, model, input) {
  const body = Object.fromEntries(Object.entries(input).filter(([key]) => !transportFields.has(key)));
  if (body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)) {
    // The App advances this local trajectory cursor on automatic retries.
    const { last_step_index, root_cascade_id, cascade_id, ...labels } = body.labels;
    if (Object.keys(labels).length) body.labels = labels;
    else delete body.labels;
  }
  const json = canonicalAntigravityJSON([owner, profile, scope, model, body]);
  return createHash("sha256").update(json).digest("hex");
}

export function createAntigravityHeaderReconnect() {
  const launches = new WeakMap();

  function channel(initial) {
    const events = new EventEmitter();
    const finishedWork = Promise.withResolvers();
    let response, deliveryTimer, unregister, waiting, identity, headers, listener;
    let phase = "initial", dispatched = false;
    const attachable = () => phase === "headers" || phase === "output";
    const closed = () => {
      if (!attachable() || !dispatched || response?.writableEnded) {
        phase = "closed";
        events.emit("close");
        return;
      }
      detach();
      response = null;
    };
    const drain = () => events.emit("drain");
    const finished = () => events.emit("finish");
    const expire = () => {
      clearTimeout(deliveryTimer);
      phase = "closed";
      events.emit("close");
      waiting?.resolve(false);
    };
    const attach = target => {
      response = target;
      target.once("close", closed);
      target.once("finish", finished);
      target.on("drain", drain);
    };
    const detach = () => {
      response?.off("close", closed);
      response?.off("finish", finished);
      response?.off("drain", drain);
    };
    attach(initial);
    const proxy = new Proxy(events, {
      get(target, property) {
        if (property in target) {
          const value = target[property];
          return typeof value === "function" ? value.bind(target) : value;
        }
        if (!response && (property === "destroyed" || property === "headersSent" || property === "writableEnded" || property === "writableFinished")) return false;
        if (!response && (property === "end" || property === "writeHead" || property === "setHeader" || property === "flushHeaders")) return () => {};
        const value = response?.[property];
        return typeof value === "function" ? value.bind(response) : value;
      },
      set(_target, property, value) {
        if (response) response[property] = value;
        return true;
      },
    });
    return {
      response: proxy,
      start(launch, key, conversation) {
        if (phase !== "initial") return false;
        let jobs = launches.get(launch);
        if (!jobs) launches.set(launch, jobs = new Map());
        if (jobs.has(key) || [...jobs.values()].some(flight => flight.matches(conversation))) return false;
        phase = "headers";
        identity = conversation;
        listener = launch;
        jobs.set(key, this);
        unregister = () => jobs.delete(key);
        return true;
      },
      get requestId() { return identity?.requestId; },
      get launch() { return listener; },
      get recipient() { return response; },
      get detached() { return dispatched && attachable() && !response; },
      dispatched() { dispatched = true; },
      matches(other) {
        return attachable() && identity.owner === other.owner
          && (identity.scope === other.scope || identity.ids.some(id => other.ids.includes(id)));
      },
      retireDetached(other, appendsUserMessage) {
        if (!attachable() || response || identity.scope !== other.scope || !appendsUserMessage(identity.turn)) return null;
        expire();
        return finishedWork.promise;
      },
      reconnect(target, launch, beforeAttach) {
        if (!attachable() || response || target.destroyed) return false;
        beforeAttach?.();
        const done = new Promise(resolve => {
          const settle = () => {
            target.off("finish", settle);
            target.off("close", settle);
            resolve();
          };
          target.once("finish", settle);
          target.once("close", settle);
        });
        listener = launch;
        attach(target);
        if (headers) { target.writeHead(...headers);target.flushHeaders(); }
        waiting?.resolve(true);
        return done;
      },
      saveHeaders(status, values) {
        if (phase === "output") headers = [status, values];
      },
      clearSavedHeaders() { headers = null; },
      async deliver(signal, waitForFirstFrame = false) {
        if (!attachable()) return phase !== "closed";
        // The source request already has a deadline. Once a response is
        // available, bound how long it can occupy a slot without a client.
        if (!response && !signal.aborted && !deliveryTimer) {
          deliveryTimer = setTimeout(expire, replyDeliveryWindowMs);
          deliveryTimer.unref?.();
        }
        while (!response && attachable()) {
          waiting = Promise.withResolvers();
          const abort = () => waiting.resolve(false);
          signal.addEventListener("abort", abort, { once: true });
          let ready;
          try { ready = !signal.aborted && await waiting.promise; }
          finally { signal.removeEventListener("abort", abort); }
          if (!ready) return false;
        }
        if (!response || signal.aborted) return false;
        clearTimeout(deliveryTimer);
        deliveryTimer = null;
        phase = waitForFirstFrame ? "output" : "delivery";
        if (!waitForFirstFrame) { unregister?.();unregister = null;headers = null; }
        return true;
      },
      close() {
        clearTimeout(deliveryTimer);
        unregister?.();unregister = null;
        detach();
        waiting?.resolve(false);
        finishedWork.resolve();
      },
    };
  }

  return {
    channel,
    replaceLaunch(previous, next) {
      const active = launches.get(previous);
      if (active && !launches.has(next)) { launches.set(next, active);launches.delete(previous); }
    },
    find: (launch, key) => launches.get(launch)?.get(key),
    predecessor(launch, conversation) {
      for (const flight of launches.get(launch)?.values() || []) {
        if (flight.matches(conversation)) return flight;
      }
      return null;
    },
  };
}

export function antigravityReconnectBusy(requestId) {
  const error = httpError("This Antigravity request is still waiting for its upstream response.", 503);
  error.code = "ccdx_antigravity_reconnect_busy";
  error.retryAfterMs = 1000;
  if (requestId) error.reconnectRequestId = requestId;
  return error;
}
