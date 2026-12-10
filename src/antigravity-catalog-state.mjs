import fs from "node:fs";
import path from "node:path";
import { accessSettingsPath } from "./access-settings.mjs";
import { atomicWriteFile, atomicWriteFileIfChangedSync } from "./atomic-file.mjs";
import { readBoundedFile, readBoundedFileSync } from "./bounded-file.mjs";
import { httpError } from "./http-errors.mjs";
import { withFileLock, withFileLockSync } from "./lock.mjs";
import { readUserSettings, userSettingsPath } from "./user-settings.mjs";
import { createAntigravityContinuationStore } from "./antigravity-continuation-store.mjs";

const ANTIGRAVITY_CATALOG_SLOT_CAPACITY = 100;
const ANTIGRAVITY_CATALOG_SLOT_WARN_THRESHOLD = 80;

export const antigravityCatalogKeys = {
  models: "gemini_antigravity_models",
  defaultModel: "gemini_antigravity_default_model",
  nativeSource: "gemini_antigravity_native_source",
  pending: "gemini_antigravity_pending_catalog",
  seed: "gemini_antigravity_catalog_seed",
};

const validChoice = id => typeof id === "string" && /^ccdx-copilot-[a-z0-9._-]{1,140}$/.test(id);

export function readAntigravityCatalogChoices(saved) {
  const { models, defaultModel, nativeSource, pending, seed } = antigravityCatalogKeys;
  const active = { selected_models: saved[models] ?? null, default_model: saved[defaultModel] ?? null,
    native_source: typeof saved[nativeSource] === "string" ? saved[nativeSource] : null };
  const staged = saved[pending] ?? null;
  const prior = saved[seed] ?? null;
  for (const choice of [active, staged, prior]) {
    if (choice === null) continue;
    if (!choice || typeof choice !== "object" || Array.isArray(choice) || Object.keys(choice).length !== 3
      || (choice.selected_models !== null && (!Array.isArray(choice.selected_models) || choice.selected_models.length > 100
        || new Set(choice.selected_models).size !== choice.selected_models.length || !choice.selected_models.every(validChoice)))
      || (choice.default_model !== null && !validChoice(choice.default_model))
      || (choice.native_source !== null && typeof choice.native_source !== "string")) throw httpError("Invalid Antigravity model settings", 409);
  }
  return { active, staged, prior };
}

export function writeAntigravityCatalogChoice(saved, choice) {
  const { models, defaultModel, nativeSource, pending } = antigravityCatalogKeys;
  for (const [key, value] of [[models, choice.selected_models], [defaultModel, choice.default_model], [nativeSource, choice.native_source]]) {
    if (value === null) delete saved[key];
    else saved[key] = value;
  }
  delete saved[pending];
}

export function sameAntigravityCatalogChoice(a, b) {
  return a.default_model === b.default_model && a.native_source === b.native_source
    && (a.selected_models === b.selected_models || a.selected_models !== null && b.selected_models !== null
      && a.selected_models.length === b.selected_models.length && a.selected_models.every(id => b.selected_models.includes(id)));
}

// Some Gemini clients retain a model's numeric enum across catalog reads. A
// retired alias keeps its reservation so no later model inherits that identity.
export const antigravityCatalogIdentifiersPath = options => path.join(path.dirname(accessSettingsPath(options)), "antigravity-catalog-identifiers.json");

function validateCatalogIdentifiers(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return null;
  const entries = Object.entries(saved), assigned = new Set(entries.map(([, value]) => value));
  if (entries.length > ANTIGRAVITY_CATALOG_SLOT_CAPACITY || entries.length !== assigned.size || entries.some(([id, value]) => (
    !/^ccdx-(?:copilot|gemini)-[\w./:@+-]{1,275}$/.test(id) || typeof value !== "string" || !/^MODEL_PLACEHOLDER_M5\d{2}$/.test(value)
  ))) return null;
  return entries;
}

export function inspectAntigravityCatalogIdentifiers(options = {}) {
  const file = antigravityCatalogIdentifiersPath(options);
  let raw;
  try { raw = readBoundedFileSync(file, { maxBytes: 32 * 1024, encoding: "utf8" }); }
  catch (error) {
    if (error.code === "ENOENT") {
      return { exists: false, valid: true, count: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY, warning: false, identifiers: {} };
    }
    return { exists: true, valid: false, count: null, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY, warning: true, identifiers: null };
  }
  try {
    const saved = JSON.parse(raw);
    const entries = validateCatalogIdentifiers(saved);
    if (!entries) return { exists: true, valid: false, count: null, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY, warning: true, identifiers: null };
    return {
      exists: true,
      valid: true,
      count: entries.length,
      capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY,
      warning: entries.length >= ANTIGRAVITY_CATALOG_SLOT_WARN_THRESHOLD,
      identifiers: saved,
    };
  } catch {
    return { exists: true, valid: false, count: null, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY, warning: true, identifiers: null };
  }
}

export function clearObsoleteAntigravityCatalogSeed(options = {}) {
  const settingsFile = userSettingsPath(options);
  if (!fs.existsSync(settingsFile)) return false;
  return withFileLockSync(`${settingsFile}.lock`, () => {
    const saved = readUserSettings({ ...options, strict: true });
    if (!Object.hasOwn(saved, antigravityCatalogKeys.seed)) return false;
    delete saved[antigravityCatalogKeys.seed];
    return atomicWriteFileIfChangedSync(settingsFile, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  });
}

export async function pruneAntigravityCatalogIdentifiers(options = {}, { keepModels = [], isAppStopped, signal } = {}) {
  const file = antigravityCatalogIdentifiersPath(options);
  if (!fs.existsSync(file)) {
    return { status: "not_applicable", before: 0, after: 0, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
  }
  const stopped = typeof isAppStopped === "function" ? await isAppStopped() : isAppStopped === true;
  if (stopped !== true) {
    const state = inspectAntigravityCatalogIdentifiers(options);
    return { status: "app_running", before: state.count, after: state.count, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
  }
  const keep = new Set(Array.isArray(keepModels) || keepModels instanceof Set ? [...keepModels].filter(id => typeof id === "string" && id) : []);
  let hasObsoleteSeed = false;
  try {
    const saved = readUserSettings({ ...options, strict: true });
    const { active, staged } = readAntigravityCatalogChoices(saved);
    hasObsoleteSeed = Object.hasOwn(saved, antigravityCatalogKeys.seed);
    for (const choice of [active, staged]) {
      if (!choice) continue;
      if (Array.isArray(choice.selected_models)) for (const id of choice.selected_models) keep.add(id);
      if (choice.default_model) keep.add(choice.default_model);
    }
  } catch {
    const state = inspectAntigravityCatalogIdentifiers(options);
    return { status: "needs_review", before: state.count, after: state.count, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
  }
  const directory = path.dirname(file);
  const routeFile = path.join(directory, "antigravity-conversations.json");
  try {
    const routes = JSON.parse(await readBoundedFile(routeFile, { encoding: "utf8", maxBytes: 128 * 1024 }));
    if (!routes || typeof routes !== "object" || Array.isArray(routes)) throw new Error("invalid_routes");
    for (const entry of Object.values(routes)) {
      if (!entry || typeof entry.model !== "string" || !entry.model) throw new Error("invalid_routes");
      keep.add(entry.model);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      const state = inspectAntigravityCatalogIdentifiers(options);
      return { status: "needs_review", before: state.count, after: state.count, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    }
  }
  const continuationFile = path.join(directory, "antigravity-continuation.sqlite");
  const continuationKey = path.join(directory, "antigravity-continuation.key");
  if (fs.existsSync(continuationFile) || fs.existsSync(continuationKey)) {
    const store = createAntigravityContinuationStore(options);
    try {
      for (const id of store.referencedModels()) keep.add(id);
    } catch {
      const state = inspectAntigravityCatalogIdentifiers(options);
      return { status: "needs_review", before: state.count, after: state.count, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    } finally {
      store.close();
    }
  }
  return withFileLock(file + ".lock", async () => {
    let saved = {};
    try { saved = JSON.parse(await readBoundedFile(file, { maxBytes: 32 * 1024, encoding: "utf8" })); }
    catch (error) {
      if (error.code === "ENOENT") return { status: "not_applicable", before: 0, after: 0, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
      return { status: "needs_review", before: null, after: null, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    }
    const entries = validateCatalogIdentifiers(saved);
    if (!entries) return { status: "preserved", before: null, after: null, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    const kept = entries.filter(([id]) => keep.has(id));
    if (kept.length === entries.length) {
      if (entries.length > 0 && hasObsoleteSeed && (typeof isAppStopped !== "function" || await isAppStopped() === true)) {
        try { clearObsoleteAntigravityCatalogSeed(options); } catch {}
      }
      return { status: "unchanged", before: entries.length, after: entries.length, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    }
    if (typeof isAppStopped === "function" && await isAppStopped() !== true) {
      return { status: "app_running", before: entries.length, after: entries.length, removed: 0, capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY };
    }
    await atomicWriteFile(file, JSON.stringify(Object.fromEntries(kept)) + "\n", { mode: 0o600 });
    if (entries.length > 0 && hasObsoleteSeed) {
      try { clearObsoleteAntigravityCatalogSeed(options); } catch {}
    }
    return {
      status: "fixed_verified",
      before: entries.length,
      after: kept.length,
      removed: entries.length - kept.length,
      capacity: ANTIGRAVITY_CATALOG_SLOT_CAPACITY,
    };
  }, { timeoutMs: 1000, signal });
}

export function createAntigravityCatalogIdentifiers(options) {
  const file = antigravityCatalogIdentifiersPath(options);
  let seedChecked = false;
  return (merge, signal) => withFileLock(file + ".lock", async () => {
    let saved = {};
    try { saved = JSON.parse(await readBoundedFile(file, { maxBytes: 32 * 1024, encoding: "utf8" })); }
    catch (error) { if (error.code !== "ENOENT") throw httpError("Antigravity catalog identifiers could not be read", 409); }
    const entries = validateCatalogIdentifiers(saved);
    if (!entries) throw httpError("Invalid Antigravity catalog identifiers", 409);
    const identifiers = new Map(entries), catalog = merge(identifiers);
    if (identifiers.size !== entries.length) await atomicWriteFile(file, JSON.stringify(Object.fromEntries(identifiers)) + "\n", { mode: 0o600 });
    if (!seedChecked && identifiers.size > 0) {
      try {
        clearObsoleteAntigravityCatalogSeed(options);
        seedChecked = true;
      } catch { /* Never fail catalog reads if user settings cannot be updated. */ }
    }
    return catalog;
  }, { timeoutMs: 1000, signal });
}
