import fs from "node:fs";
import { createHash } from "node:crypto";
import { atomicWriteFileSync, durableUnlinkSync } from "./atomic-file.mjs";
import { readBoundedFileSync, parseUtf8Json } from "./bounded-file.mjs";
import { configValue, parseCodexToml } from "./config-toml.mjs";
import { accessError } from "./access-settings.mjs";

export const CODEX_ROUTE_CONFIG_FIELDS = [["model"], ["model_reasoning_effort"], ["model_provider"],
  ["model_providers", "ccdx_gateway"], ["openai_base_url"]];
const ROUTE_ONLY = CODEX_ROUTE_CONFIG_FIELDS.slice(2);
export const CODEX_OWNER_LIMIT = 16384;
const pendingPath = ownerFile => `${ownerFile}.pending`;
const digest = value => value === null ? null : createHash("sha256").update(value).digest("hex");
const isDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = () => accessError("ccdx_codex_config_invalid", 409);

function readOptional(file, maxBytes) {
  try { return readBoundedFileSync(file, { maxBytes, encoding: "utf8" }); }
  catch (error) { if (error.code === "ENOENT") return null;throw error; }
}

function configDigest(config, fields = CODEX_ROUTE_CONFIG_FIELDS) {
  // An unrelated TOML edit may land after the config rename. Compare just the
  // managed fields and recover ownership without rewriting the edited TOML.
  return digest(JSON.stringify(fields.map(keys => configValue(config, keys)), (_key, value) => {
    if (typeof value === "bigint") return { integer: String(value) };
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    }
    return value;
  }));
}

export function hasCodexConfigTransaction(ownerFile) {
  return fs.existsSync(pendingPath(ownerFile));
}

// The caller holds both file locks. The configured TOML is never rewritten by
// recovery. Only a proven rename can advance the ownership record.
export function recoverCodexConfigTransaction(file, ownerFile) {
  const pending = pendingPath(ownerFile), raw = readOptional(pending, 2 * CODEX_OWNER_LIMIT + 2048);
  if (raw === null) return true;
  let plan;
  try { plan = parseUtf8Json(raw); } catch { throw invalid(); }
  if (plan?.version !== 1 || plan.file !== digest(file) || !isDigest(plan.before) || !isDigest(plan.after)
    || !isDigest(plan.routeBefore) || !isDigest(plan.routeAfter)
    || plan.ownerBefore !== null && !isDigest(plan.ownerBefore)
    || plan.ownerAfter !== null && (typeof plan.ownerAfter !== "string" || Buffer.byteLength(plan.ownerAfter) > CODEX_OWNER_LIMIT)) throw invalid();
  const current = parseCodexToml(readOptional(file) ?? "");
  const config = configDigest(current);
  const owner = digest(readOptional(ownerFile, CODEX_OWNER_LIMIT)), ownerAfter = digest(plan.ownerAfter);
  const published = config === plan.after || plan.routeBefore !== plan.routeAfter
    && configDigest(current, ROUTE_ONLY) === plan.routeAfter;
  const ownerUnchanged = owner === plan.ownerBefore || owner === ownerAfter;
  if (published && ownerUnchanged) {
    if (owner !== ownerAfter) {
      if (plan.ownerAfter === null) durableUnlinkSync(ownerFile);
      else atomicWriteFileSync(ownerFile, plan.ownerAfter, { preserveMode: false });
    }
  }
  durableUnlinkSync(pending);
  return ownerUnchanged && (published || config === plan.before && owner === plan.ownerBefore);
}

export function commitCodexConfigTransaction(file, ownerFile, before, next, ownerBefore, ownerAfter) {
  const pending = pendingPath(ownerFile);
  if (ownerAfter !== null && Buffer.byteLength(ownerAfter) > CODEX_OWNER_LIMIT) throw invalid();
  const previous = parseCodexToml(before ?? ""), planned = parseCodexToml(next);
  const plan = { version: 1, file: digest(file), before: configDigest(previous), after: configDigest(planned),
    routeBefore: configDigest(previous, ROUTE_ONLY), routeAfter: configDigest(planned, ROUTE_ONLY),
    ownerBefore: digest(ownerBefore), ownerAfter };
  atomicWriteFileSync(pending, JSON.stringify(plan), { preserveMode: false });
  if (readOptional(file) !== before || readOptional(ownerFile, CODEX_OWNER_LIMIT) !== ownerBefore) {
    durableUnlinkSync(pending);
    return false;
  }
  if (next !== before) atomicWriteFileSync(file, next, { preserveMode: false });
  return recoverCodexConfigTransaction(file, ownerFile);
}
