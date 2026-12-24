import { randomUUID } from "node:crypto";
import { createCcuiProjection } from "./stream.mjs";

const lifetimeMs = 30 * 60_000;
const maxPanels = 64;
const maxPatches = 64;
export const CCUI_VALUE_LIMIT = 1e6;
export const CCUI_LABEL_LIMIT = 100;
export const CCUI_METRIC_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const isLabel = value => typeof value === "string" && value.trim() && value.length <= CCUI_LABEL_LIMIT;
const numeric = value => Number.isFinite(value) && Math.abs(value) <= CCUI_VALUE_LIMIT;

function panelDefinition({ title, range, calculation }) {
  if (!isLabel(title)) throw Error("Provide a panel title.");
  const definition = { title: title.trim() };
  if (range !== undefined) {
    const { label: name, min, max, step, value } = range ?? {};
    if (!isLabel(name) || ![min, max, step, value].every(numeric)
      || min >= max || value < min || value > max || step <= 0 || step > max - min) {
      throw Error("Provide a valid range label, bounds, step, and initial value.");
    }
    definition.range = { label: name.trim(), min, max, step, value };
  }
  if (calculation !== undefined) {
    const { label: name, metricKey, operation } = calculation ?? {};
    if (!definition.range || !isLabel(name) || typeof metricKey !== "string" || !CCUI_METRIC_KEY.test(metricKey)
      || operation !== "multiply") {
      throw Error("A calculation requires a range, a label, a metric key, and a supported operation.");
    }
    definition.calculation = { label: name.trim(), metricKey, operation };
  }
  return definition;
}

export function createCcuiPanels(now = Date.now) {
  const panels = new Map();
  function prune() {
    for (const [id, panel] of panels) {
      if (panel.expires <= now()) panels.delete(id);
    }
  }
  function get(id) {
    const panel = panels.get(id);
    if (panel && panel.expires > now()) return panel;
    panels.delete(id);
    return null;
  }
  return {
    open(args = {}) {
      const definition = panelDefinition(args);
      prune();
      if (panels.size >= maxPanels) throw Error("Too many active CCUI panels. Try again after an existing panel expires.");
      const job = randomUUID();
      panels.set(job, { patches: [], expires: now() + lifetimeMs, owner: null, status: "live" });
      return { job, ...definition };
    },
    read(job, since) {
      if (typeof job !== "string" || !Number.isSafeInteger(since) || since < 0) throw Error("Invalid CCUI update cursor.");
      const panel = get(job);
      return panel ? { patches: panel.patches.slice(since), status: panel.status } : { patches: [], status: "expired" };
    },
    projection() {
      if (!panels.size) return null;
      prune();
      if (![...panels.values()].some(panel => panel.status === "live" && !panel.owner)) return null;
      const owner = {};
      const claimed = new Map();
      return createCcuiProjection({
        claim(job) {
          if (claimed.has(job)) return true;
          const panel = get(job);
          if (!panel || panel.status !== "live" || panel.owner) return false;
          panel.owner = owner;
          claimed.set(job, panel);
          return true;
        },
        patch(job, { key, label, value }) {
          const panel = claimed.get(job);
          if (!panel || panel.status !== "live" || panel.patches.length >= maxPatches) return;
          if (typeof key !== "string" || !CCUI_METRIC_KEY.test(key) || !isLabel(label) || !numeric(value)) return;
          panel.patches.push({ revision: panel.patches.length + 1, key, label, value });
        },
        finish(status) {
          for (const panel of claimed.values()) {
            if (panel.status === "live") panel.status = status;
          }
        },
      });
    },
  };
}
