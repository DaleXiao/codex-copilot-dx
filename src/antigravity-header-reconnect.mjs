import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { httpError } from "./http-errors.mjs";

const reconnectWindowMs = 15_000;
const transportFields = new Set(["requestId", "request_id", "traceId", "trace_id"]);

export function antigravityReconnectKey(owner, profile, scope, model, input) {
  const body = Object.fromEntries(Object.entries(input).filter(([key]) => !transportFields.has(key)));
  if (body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)) {
    // The App advances this local trajectory cursor on automatic retries.
    const { last_step_index, ...labels } = body.labels;
    body.labels = labels;
  }
  const json = JSON.stringify([owner, profile, scope, model, body], (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || JSON.isRawJSON(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}

export function createAntigravityHeaderReconnect() {
  const launches = new WeakMap();

  function channel(initial) {
    const events = new EventEmitter();
    const finishedWork = Promise.withResolvers();
    let response, detachTimer, unregister, waiting, identity;
    let phase = "initial";
    const closed = () => {
      if (phase !== "headers" || response?.writableEnded) {
        phase = "closed";
        events.emit("close");
        return;
      }
      detach();
      response = null;
      detachTimer = setTimeout(expire, reconnectWindowMs);
      detachTimer.unref?.();
    };
    const drain = () => events.emit("drain");
    const finished = () => events.emit("finish");
    const expire = () => {
      clearTimeout(detachTimer);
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
        if (!response && (property === "destroyed" || property === "headersSent" || property === "writableEnded")) return false;
        if (!response && (property === "end" || property === "writeHead" || property === "setHeader")) return () => {};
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
        jobs.set(key, this);
        unregister = () => jobs.delete(key);
        return true;
      },
      get requestId() { return identity?.requestId; },
      matches(other) {
        return phase === "headers" && identity.owner === other.owner
          && (identity.scope === other.scope || identity.ids.some(id => other.ids.includes(id)));
      },
      retireDetached(other, appendsUserMessage) {
        if (phase !== "headers" || response || identity.scope !== other.scope || !appendsUserMessage(identity.turn)) return null;
        expire();
        return finishedWork.promise;
      },
      reconnect(target) {
        if (phase !== "headers" || response || target.destroyed) return false;
        clearTimeout(detachTimer);
        const done = new Promise(resolve => {
          const settle = () => {
            target.off("finish", settle);
            target.off("close", settle);
            resolve();
          };
          target.once("finish", settle);
          target.once("close", settle);
        });
        attach(target);
        waiting?.resolve(true);
        return done;
      },
      async deliver(signal) {
        if (phase !== "headers") return phase !== "closed";
        while (!response && phase === "headers") {
          waiting = Promise.withResolvers();
          const abort = () => waiting.resolve(false);
          signal.addEventListener("abort", abort, { once: true });
          let ready;
          try { ready = !signal.aborted && await waiting.promise; }
          finally { signal.removeEventListener("abort", abort); }
          if (!ready) return false;
        }
        if (!response || signal.aborted) return false;
        phase = "delivery";
        unregister?.();unregister = null;
        return true;
      },
      close() {
        clearTimeout(detachTimer);
        unregister?.();unregister = null;
        detach();
        waiting?.resolve(false);
        finishedWork.resolve();
      },
    };
  }

  return {
    channel,
    find: (launch, key) => launches.get(launch)?.get(key),
    predecessor(launch, conversation) {
      for (const flight of launches.get(launch)?.values() || []) {
        if (flight.matches(conversation)) return flight;
      }
      return null;
    },
  };
}

export function antigravityReconnectBusy() {
  const error = httpError("This Antigravity request is still waiting for its upstream response.", 503);
  error.code = "ccdx_antigravity_reconnect_busy";
  error.retryAfterMs = 1000;
  return error;
}
