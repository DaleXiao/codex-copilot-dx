import path from "node:path";
import { accessSettingsPath } from "./access-settings.mjs";
import { atomicWriteFile } from "./atomic-file.mjs";
import { readBoundedFile } from "./bounded-file.mjs";
import { httpError } from "./http-errors.mjs";
import { withFileLock } from "./lock.mjs";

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

export function createAntigravityCatalogIdentifiers(options) {
  const file = antigravityCatalogIdentifiersPath(options);
  return (merge, signal) => withFileLock(file + ".lock", async () => {
    let saved = {};
    try { saved = JSON.parse(await readBoundedFile(file, { maxBytes: 32 * 1024, encoding: "utf8" })); }
    catch (error) { if (error.code !== "ENOENT") throw httpError("Antigravity catalog identifiers could not be read", 409); }
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw httpError("Invalid Antigravity catalog identifiers", 409);
    const entries = Object.entries(saved), assigned = new Set(entries.map(([, value]) => value));
    if (entries.length > 100 || entries.length !== assigned.size || entries.some(([id, value]) => (
      !/^ccdx-(?:copilot|gemini)-[\w./:@+-]{1,275}$/.test(id) || typeof value !== "string" || !/^MODEL_PLACEHOLDER_M5\d{2}$/.test(value)
    ))) throw httpError("Invalid Antigravity catalog identifiers", 409);
    const identifiers = new Map(entries), catalog = merge(identifiers);
    if (identifiers.size !== entries.length) await atomicWriteFile(file, JSON.stringify(Object.fromEntries(identifiers)) + "\n", { mode: 0o600 });
    return catalog;
  }, { timeoutMs: 1000, signal });
}
