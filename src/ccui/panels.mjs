import { randomUUID } from "node:crypto";
import { createCcuiProjection } from "./stream.mjs";

const lifetimeMs = 30 * 60_000;
const maxPanels = 64;
const maxPatches = 64;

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
    open({ title, initialQuantity } = {}) {
      if (typeof title !== "string" || !title.trim() || title.length > 100
        || !Number.isInteger(initialQuantity) || initialQuantity < 1 || initialQuantity > 12) {
        throw Error("Provide a title and an initial quantity from 1 to 12.");
      }
      prune();
      if (panels.size >= maxPanels) throw Error("Too many active CCUI panels. Try again after an existing panel expires.");
      const job = randomUUID();
      panels.set(job, { patches: [], expires: now() + lifetimeMs, owner: null, status: "live" });
      return { job, title: title.trim(), initialQuantity };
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
          if (typeof key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(key)
            || typeof label !== "string" || !label.trim() || label.length > 100
            || !Number.isFinite(value) || Math.abs(value) > 1e6 || key === "unit_price" && value < 0) return;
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
