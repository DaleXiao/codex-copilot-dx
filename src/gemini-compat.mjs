import { isDeepStrictEqual } from "node:util";
import { isGemini4OrLaterModelId } from "./models.mjs";

const COMBINATORS = ["oneOf", "anyOf", "allOf"];
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_LISTS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_VALUES = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);
const DYNAMIC_REF_KEYS = new Set(["$dynamicRef", "$recursiveRef"]);
const EFFORT_RANK = ["minimal", "low", "medium", "high", "xhigh", "max"];
const PROTO_SCHEMA_TYPES = new Set(["OBJECT", "ARRAY", "STRING", "NUMBER", "INTEGER", "BOOLEAN", "NULL"]);
const BUDGET_REFUSAL_RE = /thinking[\s_]?budget\s+is\s+not\s+supported/i;
const TYPE_LIST_REFUSAL_RE = /proto field is not repeating,\s*cannot start list/i;

export function normalizeGeminiThinkingLevel(value) {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "thinking_level_unspecified") return undefined;
  if (normalized === "extra_high") return "xhigh";
  return normalized;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapChangedObject(obj, fn) {
  let changed = false;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const next = fn(value, key);
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : obj;
}

function mapChangedArray(list, fn) {
  let changed = false;
  const out = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const next = fn(list[i], i);
    if (next !== list[i]) changed = true;
    out[i] = next;
  }
  return changed ? out : list;
}

function parseNumericBudget(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return null;
}

function pickGeminiThinkingLevel(budget, advertisedEfforts) {
  const allowed = Array.isArray(advertisedEfforts)
    ? advertisedEfforts.map(e => String(e || "").toLowerCase()).filter(e => e !== "none" && EFFORT_RANK.includes(e))
    : [];
  const candidates = allowed.length ? allowed : ["low", "medium", "high"];
  if (budget === 0) {
    let lowest = candidates[0];
    for (const candidate of candidates) {
      if (EFFORT_RANK.indexOf(candidate) < EFFORT_RANK.indexOf(lowest)) lowest = candidate;
    }
    return (lowest || "low").toUpperCase();
  }
  const target = budget <= 1024 ? "minimal"
    : budget <= 4096 ? "low"
      : budget <= 12288 ? "medium"
        : budget <= 24576 ? "high"
          : "xhigh";
  const targetRank = EFFORT_RANK.indexOf(target);
  let best = candidates[0];
  let bestDist = Math.abs(EFFORT_RANK.indexOf(best) - targetRank);
  for (let i = 1; i < candidates.length; i++) {
    const dist = Math.abs(EFFORT_RANK.indexOf(candidates[i]) - targetRank);
    if (dist < bestDist) {
      best = candidates[i];
      bestDist = dist;
    }
  }
  return best.toUpperCase();
}

export function hasGeminiThinkingBudget(payload) {
  if (!isPlainObject(payload)) return false;
  const gc = isPlainObject(payload.generationConfig) ? payload.generationConfig
    : isPlainObject(payload.generation_config) ? payload.generation_config : null;
  if (!gc) return false;
  const tc = isPlainObject(gc.thinkingConfig) ? gc.thinkingConfig
    : isPlainObject(gc.thinking_config) ? gc.thinking_config : null;
  if (!tc) return false;
  return Object.hasOwn(tc, "thinkingBudget") || Object.hasOwn(tc, "thinking_budget");
}

export function isGeminiThinkingBudgetError(status, text) {
  if (![400, 422].includes(status) || typeof text !== "string") return false;
  return BUDGET_REFUSAL_RE.test(text);
}

// Gemini 4+ native generateContent endpoints reject thinkingBudget and require
// thinkingLevel (or omission for dynamic/-1). Returns the original reference
// untouched when no rewrite applies.
export function adaptGeminiThinkingBudget(payload, { modelId, advertisedEfforts, force = false } = {}) {
  if (!isPlainObject(payload) || (!force && !isGemini4OrLaterModelId(modelId))) return payload;
  const gcKey = isPlainObject(payload.generationConfig) ? "generationConfig"
    : isPlainObject(payload.generation_config) ? "generation_config" : null;
  if (!gcKey) return payload;
  const gc = payload[gcKey];
  const tcKey = isPlainObject(gc.thinkingConfig) ? "thinkingConfig"
    : isPlainObject(gc.thinking_config) ? "thinking_config" : null;
  if (!tcKey) return payload;
  const tc = gc[tcKey];
  const hasCamel = Object.hasOwn(tc, "thinkingBudget");
  const hasSnake = Object.hasOwn(tc, "thinking_budget");
  if (!hasCamel && !hasSnake) return payload;

  const rawBudget = hasCamel ? tc.thinkingBudget : tc.thinking_budget;
  const nextTc = { ...tc };
  delete nextTc.thinkingBudget;
  delete nextTc.thinking_budget;

  const existingLevel = typeof nextTc.thinkingLevel === "string" && nextTc.thinkingLevel.trim()
    ? nextTc.thinkingLevel
    : typeof nextTc.thinking_level === "string" && nextTc.thinking_level.trim()
      ? nextTc.thinking_level
      : null;

  if (!existingLevel) {
    const budget = parseNumericBudget(rawBudget);
    // Negative budgets (such as Antigravity's dynamic -1) omit thinkingLevel so
    // the model chooses its default dynamically.
    if (budget !== null && budget >= 0) {
      const levelKey = tcKey === "thinking_config" ? "thinking_level" : "thinkingLevel";
      nextTc[levelKey] = pickGeminiThinkingLevel(budget, advertisedEfforts);
    }
  }
  return { ...payload, [gcKey]: { ...gc, [tcKey]: nextTc } };
}

const STANDARD_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);
const STRING_ONLY_KEYWORDS = new Set([
  "minLength",
  "maxLength",
  "pattern",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
]);
const NUMBER_ONLY_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);
const ARRAY_ONLY_KEYWORDS = new Set([
  "items",
  "prefixItems",
  "additionalItems",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
]);
const OBJECT_ONLY_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "additionalProperties",
  "required",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "propertyOrdering",
]);
const NUMERIC_INT_FORMATS = new Set(["int32", "int64"]);
const NUMERIC_FLOAT_FORMATS = new Set(["float", "double"]);
const COMPLEX_BRANCH_KEYS = [
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "oneOf",
  "anyOf",
  "allOf",
  "patternProperties",
  "unevaluatedProperties",
  "not",
  "if",
  "then",
  "else",
];

function escapeJsonPointerSegment(segment) {
  return String(segment).replaceAll("~", "~0").replaceAll("/", "~1");
}

function collectInternalRefPaths(schema, out = new Set(), depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return out;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$ref" && typeof value === "string" && value.startsWith("#/")) {
      out.add(value.slice(2));
    } else if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      for (const child of Object.values(value)) collectInternalRefPaths(child, out, depth + 1);
    } else if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      for (const child of value) collectInternalRefPaths(child, out, depth + 1);
    } else if (SCHEMA_VALUES.has(key) || key === "items") {
      collectInternalRefPaths(value, out, depth + 1);
    } else if (key === "dependencies" && isPlainObject(value)) {
      for (const child of Object.values(value)) {
        if (!Array.isArray(child)) collectInternalRefPaths(child, out, depth + 1);
      }
    }
  }
  return out;
}

function hasRefTargetingChildKeyword(refPaths, pointerPath) {
  if (!refPaths.size) return false;
  const prefix = pointerPath ? `${pointerPath}/` : "";
  for (const ref of refPaths) {
    if (!ref.startsWith(prefix)) continue;
    const remainder = ref.slice(prefix.length);
    if (!remainder) continue;
    const top = remainder.split("/", 1)[0];
    if (top !== "$defs" && top !== "definitions") return true;
  }
  return false;
}

function classifyTypeList(typeList) {
  if (!Array.isArray(typeList) || !typeList.length) return null;
  let hasNull = false;
  const seen = new Map();
  for (const item of typeList) {
    if (typeof item !== "string") return null;
    const canonical = item.toLowerCase();
    if (!STANDARD_SCHEMA_TYPES.has(canonical)) return null;
    if (canonical === "null") {
      hasNull = true;
    } else if (!seen.has(canonical)) {
      seen.set(canonical, item);
    }
  }
  // In JSON Schema every integer is also a number, so ["number", "integer"] is
  // semantically identical to "number".
  if (seen.has("number") && seen.has("integer")) seen.delete("integer");
  return { hasNull, entries: [...seen.entries()] };
}

function keywordTargetType(key, value, buckets) {
  if (STRING_ONLY_KEYWORDS.has(key)) return "string";
  if (NUMBER_ONLY_KEYWORDS.has(key)) return buckets.has("number") ? "number" : "integer";
  if (ARRAY_ONLY_KEYWORDS.has(key)) return "array";
  if (OBJECT_ONLY_KEYWORDS.has(key)) return "object";
  if (key === "format") {
    if (typeof value === "string" && NUMERIC_INT_FORMATS.has(value) && (buckets.has("integer") || buckets.has("number"))) {
      return buckets.has("integer") ? "integer" : "number";
    }
    if (typeof value === "string" && NUMERIC_FLOAT_FORMATS.has(value) && buckets.has("number")) {
      return "number";
    }
    return "string";
  }
  return null;
}

function flattenTypeListNode(schema, depth, pointerPath, refPaths, preserveRootMultiType) {
  if (!isPlainObject(schema) || depth > 128) return schema;
  const childPath = (key, sub) => {
    const base = pointerPath ? `${pointerPath}/${escapeJsonPointerSegment(key)}` : escapeJsonPointerSegment(key);
    return sub === undefined ? base : `${base}/${escapeJsonPointerSegment(sub)}`;
  };
  let next = mapChangedObject(schema, (value, key) => {
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      return mapChangedObject(value, (child, name) => flattenTypeListNode(child, depth + 1, childPath(key, name), refPaths, false));
    }
    if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      return mapChangedArray(value, (child, index) => flattenTypeListNode(child, depth + 1, childPath(key, index), refPaths, false));
    }
    if (SCHEMA_VALUES.has(key) || key === "items") {
      return flattenTypeListNode(value, depth + 1, childPath(key), refPaths, false);
    }
    if (key === "dependencies" && isPlainObject(value)) {
      return mapChangedObject(value, (item, name) => (
        Array.isArray(item) ? item : flattenTypeListNode(item, depth + 1, childPath(key, name), refPaths, false)
      ));
    }
    return value;
  });
  if (!Array.isArray(next.type)) return next;

  const classified = classifyTypeList(next.type);
  if (!classified) return next;
  if (next.nullable !== undefined && typeof next.nullable !== "boolean") return next;
  const { hasNull, entries } = classified;
  // Never drop nullability when an existing nullable: false contradicts "null".
  if (hasNull && next.nullable === false) return next;
  if (!entries.length) return next;

  if (entries.length === 1) {
    const [, chosen] = entries[0];
    next = { ...next, type: chosen };
    if (hasNull && next.nullable === undefined) next.nullable = true;
    return next;
  }

  // Multiple non-null types: expand losslessly into an anyOf union of single-type
  // branches so every allowed type and type-specific constraint is preserved.
  // If the node already declares anyOf, sits at a protocol root that requires a
  // single object schema, or has an internal $ref targeting moved keywords, keep
  // the original schema untouched so callers get a diagnosable result.
  if ((depth === 0 && preserveRootMultiType)
    || Object.hasOwn(next, "anyOf")
    || hasRefTargetingChildKeyword(refPaths, pointerPath)) {
    return next;
  }

  const effectiveNullable = hasNull || next.nullable === true;
  const buckets = new Map(entries.map(([canonical, original], index) => [
    canonical,
    { type: original, ...(effectiveNullable && index === 0 ? { nullable: true } : {}) },
  ]));
  const outer = {};
  for (const [key, value] of Object.entries(next)) {
    if (key === "type" || key === "nullable") continue;
    const targetType = keywordTargetType(key, value, buckets);
    if (targetType === null) {
      outer[key] = value;
    } else if (buckets.has(targetType)) {
      buckets.get(targetType)[key] = value;
    }
  }
  outer.anyOf = [...buckets.values()];
  return outer;
}

export function flattenGeminiTypeListSchema(schema, { preserveRootMultiType = false } = {}) {
  if (!isPlainObject(schema)) return schema;
  const refPaths = collectInternalRefPaths(schema);
  return flattenTypeListNode(schema, 0, "", refPaths, preserveRootMultiType);
}

function schemaHasTypeArray(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return false;
  if (Array.isArray(schema.type) && schema.type.length > 0) {
    return true;
  }
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      if (Object.values(value).some(child => schemaHasTypeArray(child, depth + 1))) return true;
    } else if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      if (value.some(child => schemaHasTypeArray(child, depth + 1))) return true;
    } else if (SCHEMA_VALUES.has(key) || key === "items") {
      if (schemaHasTypeArray(value, depth + 1)) return true;
    } else if (key === "dependencies" && isPlainObject(value)) {
      if (Object.values(value).some(child => !Array.isArray(child) && schemaHasTypeArray(child, depth + 1))) return true;
    }
  }
  return false;
}

function toolSchemaRoots(tool) {
  const roots = [];
  if (!isPlainObject(tool)) return roots;
  if (isPlainObject(tool.function?.parameters)) roots.push(tool.function.parameters);
  if (isPlainObject(tool.parameters)) roots.push(tool.parameters);
  if (isPlainObject(tool.input_schema)) roots.push(tool.input_schema);
  const decls = Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations
    : Array.isArray(tool.function_declarations) ? tool.function_declarations : null;
  if (decls) {
    for (const decl of decls) {
      if (isPlainObject(decl?.parameters)) roots.push(decl.parameters);
    }
  }
  return roots;
}

export function hasToolSchemaTypeArray(body) {
  if (!Array.isArray(body?.tools)) return false;
  return body.tools.some(tool => toolSchemaRoots(tool).some(root => schemaHasTypeArray(root)));
}

export function isGeminiTypeListError(status, text) {
  if (![400, 422].includes(status) || typeof text !== "string") return false;
  return TYPE_LIST_REFUSAL_RE.test(text);
}

function schemaHasNonStringEnum(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return false;
  if (Array.isArray(schema.enum) && schema.enum.some(value => typeof value !== "string")) {
    return true;
  }
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      if (Object.values(value).some(child => schemaHasNonStringEnum(child, depth + 1))) return true;
    } else if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      if (value.some(child => schemaHasNonStringEnum(child, depth + 1))) return true;
    } else if (SCHEMA_VALUES.has(key) || key === "items") {
      if (schemaHasNonStringEnum(value, depth + 1)) return true;
    } else if (key === "dependencies" && isPlainObject(value)) {
      if (Object.values(value).some(child => !Array.isArray(child) && schemaHasNonStringEnum(child, depth + 1))) return true;
    }
  }
  return false;
}

function normalizeProtoTypeForJsonSchema(value) {
  if (typeof value === "string") return PROTO_SCHEMA_TYPES.has(value) ? value.toLowerCase() : value;
  if (Array.isArray(value)) return value.map(item => typeof item === "string" && PROTO_SCHEMA_TYPES.has(item) ? item.toLowerCase() : item);
  return value;
}

function protoSchemaToJsonSchema(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return schema;
  let next = mapChangedObject(schema, (value, key) => {
    if (key === "type") return normalizeProtoTypeForJsonSchema(value);
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      return mapChangedObject(value, child => protoSchemaToJsonSchema(child, depth + 1));
    }
    if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      return mapChangedArray(value, child => protoSchemaToJsonSchema(child, depth + 1));
    }
    if (SCHEMA_VALUES.has(key) || key === "items") {
      return protoSchemaToJsonSchema(value, depth + 1);
    }
    if (key === "dependencies" && isPlainObject(value)) {
      return mapChangedObject(value, item => Array.isArray(item) ? item : protoSchemaToJsonSchema(item, depth + 1));
    }
    return value;
  });
  if (next.nullable === true) {
    const { nullable: _nullable, ...rest } = next;
    if (typeof rest.type === "string") {
      next = { ...rest, type: rest.type === "null" ? "null" : [rest.type, "null"] };
      if (Array.isArray(next.enum) && !next.enum.includes(null)) next.enum = [...next.enum, null];
    } else if (Array.isArray(rest.type)) {
      next = { ...rest, type: rest.type.includes("null") ? rest.type : [...rest.type, "null"] };
      if (Array.isArray(next.enum) && !next.enum.includes(null)) next.enum = [...next.enum, null];
    } else if (Array.isArray(rest.anyOf)) {
      const hasNull = rest.anyOf.some(item => isPlainObject(item) && (item.type === "null" || Array.isArray(item.type) && item.type.includes("null")));
      next = hasNull ? rest : { ...rest, anyOf: [...rest.anyOf, { type: "null" }] };
    } else if (Array.isArray(rest.oneOf)) {
      const hasNull = rest.oneOf.some(item => isPlainObject(item) && (item.type === "null" || Array.isArray(item.type) && item.type.includes("null")));
      next = hasNull ? rest : { ...rest, oneOf: [...rest.oneOf, { type: "null" }] };
    } else {
      next = rest;
    }
  } else if (next.nullable === false) {
    const { nullable: _nullable, ...rest } = next;
    next = rest;
  }
  return next;
}

export function hasGeminiNonStringEnumTool(body) {
  if (!Array.isArray(body?.tools)) return false;
  return body.tools.some(tool => {
    const decls = Array.isArray(tool?.functionDeclarations) ? tool.functionDeclarations
      : Array.isArray(tool?.function_declarations) ? tool.function_declarations : null;
    if (!decls) return false;
    return decls.some(decl => isPlainObject(decl?.parameters)
      && !Object.hasOwn(decl, "parametersJsonSchema")
      && !Object.hasOwn(decl, "parameters_json_schema")
      && schemaHasNonStringEnum(decl.parameters));
  });
}

// Google's Proto Schema accepts a single string `type` per node (with `nullable: true`
// for nullability and `anyOf` for multi-type unions) and string-only `enum` values.
// Tool roots stay single-object so unrepresentable multi-type roots are preserved
// rather than silently downgraded; Gemini declarations with non-string `enum` values
// are promoted to `parametersJsonSchema` so numeric/boolean enums stay intact.
export function flattenGeminiToolTypeLists(body) {
  if (!Array.isArray(body?.tools)) return body;
  const rootOpts = { preserveRootMultiType: true };
  const tools = mapChangedArray(body.tools, tool => {
    if (!isPlainObject(tool)) return tool;
    let next = tool;
    if (isPlainObject(tool.function?.parameters)) {
      const parameters = flattenGeminiTypeListSchema(tool.function.parameters, rootOpts);
      if (parameters !== tool.function.parameters) next = { ...next, function: { ...next.function, parameters } };
    }
    if (isPlainObject(tool.parameters)) {
      const parameters = flattenGeminiTypeListSchema(tool.parameters, rootOpts);
      if (parameters !== tool.parameters) next = { ...next, parameters };
    }
    if (isPlainObject(tool.input_schema)) {
      const input_schema = flattenGeminiTypeListSchema(tool.input_schema, rootOpts);
      if (input_schema !== tool.input_schema) next = { ...next, input_schema };
    }
    for (const [key, jsonSchemaKey] of [
      ["functionDeclarations", "parametersJsonSchema"],
      ["function_declarations", "parameters_json_schema"],
    ]) {
      if (Array.isArray(tool[key])) {
        const decls = mapChangedArray(tool[key], decl => {
          if (!isPlainObject(decl?.parameters)) return decl;
          if (!Object.hasOwn(decl, "parametersJsonSchema")
            && !Object.hasOwn(decl, "parameters_json_schema")
            && schemaHasNonStringEnum(decl.parameters)) {
            const { parameters, ...rest } = decl;
            return { ...rest, [jsonSchemaKey]: protoSchemaToJsonSchema(parameters) };
          }
          const parameters = flattenGeminiTypeListSchema(decl.parameters, rootOpts);
          return parameters === decl.parameters ? decl : { ...decl, parameters };
        });
        if (decls !== tool[key]) next = { ...next, [key]: decls };
      }
    }
    return next;
  });
  return tools === body.tools ? body : { ...body, tools };
}

function hasCombinatorKey(schema) {
  return isPlainObject(schema) && COMBINATORS.some(key => Object.hasOwn(schema, key));
}

function hasDynamicRecursion(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return false;
  for (const [key, value] of Object.entries(schema)) {
    if (DYNAMIC_REF_KEYS.has(key)) return true;
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      if (Object.values(value).some(child => hasDynamicRecursion(child, depth + 1))) return true;
    } else if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) {
      if (value.some(child => hasDynamicRecursion(child, depth + 1))) return true;
    } else if (SCHEMA_VALUES.has(key) || key === "items") {
      if (hasDynamicRecursion(value, depth + 1)) return true;
    } else if (key === "dependencies" && isPlainObject(value)) {
      if (Object.values(value).some(child => !Array.isArray(child) && hasDynamicRecursion(child, depth + 1))) return true;
    }
  }
  return false;
}

function rebaseInternalRefs(schema, hoistedKeys, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return schema;
  const recurse = child => rebaseInternalRefs(child, hoistedKeys, depth + 1);
  return mapChangedObject(schema, (value, key) => {
    if (key === "$ref" && typeof value === "string" && value.startsWith("#/")) {
      const topSegment = value.slice(2).split("/", 1)[0];
      if (hoistedKeys.has(topSegment)) return value;
      return "#/properties/arguments/" + value.slice(2);
    }
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) return mapChangedObject(value, recurse);
    if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) return mapChangedArray(value, recurse);
    if (SCHEMA_VALUES.has(key) || key === "items") return recurse(value);
    if (key === "dependencies" && isPlainObject(value)) {
      return mapChangedObject(value, item => Array.isArray(item) ? item : recurse(item));
    }
    return value;
  });
}

function validSchemaType(value) {
  return value === undefined
    || typeof value === "string"
    || (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string"));
}

function typeMayBeObject(value) {
  if (value === undefined) return true;
  if (typeof value === "string") return value === "object";
  return Array.isArray(value) && value.includes("object");
}

function intersectSchemaTypes(outerType, branchType) {
  if (outerType === undefined) return branchType;
  if (branchType === undefined) return outerType;
  if (!validSchemaType(outerType) || !validSchemaType(branchType)) return null;
  const outerList = Array.isArray(outerType) ? outerType : [outerType];
  const branchSet = new Set(Array.isArray(branchType) ? branchType : [branchType]);
  const intersection = [...new Set(outerList.flatMap(item => {
    if (branchSet.has(item) || (item === "integer" && branchSet.has("number"))) return [item];
    return item === "number" && branchSet.has("integer") ? ["integer"] : [];
  }))];
  if (!intersection.length) return null;
  return intersection.length === 1 ? intersection[0] : intersection;
}

function intersectSchemas(parent, child) {
  if (parent === undefined) return child;
  if (child === undefined) return parent;
  if (parent === false || child === false) return false;
  if (parent === true) return child;
  if (child === true) return parent;
  if (isDeepStrictEqual(parent, child)) return parent;
  return { allOf: [parent, child] };
}

function isValidAdditionalProperties(value) {
  return value === undefined || typeof value === "boolean" || isPlainObject(value);
}

function isValidRequiredList(value) {
  return value === undefined || (Array.isArray(value) && value.every(v => typeof v === "string"));
}

function pushSharedObjectIntoBranch(branch, shared) {
  if (branch === true) return structuredClone(shared);
  if (!isPlainObject(branch)) return branch;
  const mergedType = intersectSchemaTypes(shared.type, branch.type);
  if (!validSchemaType(branch.type)
    || (shared.type !== undefined && branch.type !== undefined && mergedType === null)
    || COMPLEX_BRANCH_KEYS.some(key => Object.hasOwn(branch, key))
    || (branch.properties !== undefined && !isPlainObject(branch.properties))
    || !isValidRequiredList(branch.required)
    || !isValidAdditionalProperties(branch.additionalProperties)) {
    return { allOf: [structuredClone(shared), branch] };
  }
  // If the intersected type cannot be an object, parent object-only keywords
  // (properties, required, additionalProperties) are vacuously satisfied.
  if (mergedType !== undefined && !typeMayBeObject(mergedType)) {
    return mergedType === branch.type ? branch : { ...branch, type: mergedType };
  }

  const parentProps = shared.properties;
  const branchProps = branch.properties;
  const parentAdd = shared.additionalProperties;
  const branchAdd = branch.additionalProperties;
  const additionalProperties = intersectSchemas(
    parentAdd === undefined ? undefined : structuredClone(parentAdd),
    branchAdd,
  );

  // Exact intersection preserving additionalProperties scoping on BOTH parent
  // and branch: a key declared only on one side must also satisfy the other
  // side's additionalProperties constraint (so parent additionalProperties:false
  // continues to reject branch-only keys, and vice versa).
  let properties;
  if (parentProps !== undefined || branchProps !== undefined) {
    const merged = {};
    const names = new Set([
      ...(parentProps ? Object.keys(parentProps) : []),
      ...(branchProps ? Object.keys(branchProps) : []),
    ]);
    for (const name of names) {
      const pConstraint = parentProps && Object.hasOwn(parentProps, name)
        ? structuredClone(parentProps[name])
        : (parentAdd === undefined ? undefined : structuredClone(parentAdd));
      const bConstraint = branchProps && Object.hasOwn(branchProps, name)
        ? branchProps[name]
        : branchAdd;
      const combined = intersectSchemas(pConstraint, bConstraint);
      if (combined === false && additionalProperties === false) continue;
      if (combined !== undefined) {
        Object.defineProperty(merged, name, { value: combined, enumerable: true, writable: true, configurable: true });
      }
    }
    properties = merged;
  }

  const required = shared.required !== undefined || branch.required !== undefined
    ? [...new Set([...(shared.required || []), ...(branch.required || [])])]
    : undefined;
  const next = { ...branch };
  if (mergedType !== undefined) next.type = mergedType;
  else delete next.type;
  if (properties !== undefined) next.properties = properties;
  else delete next.properties;
  if (required !== undefined) next.required = required;
  else delete next.required;
  if (additionalProperties !== undefined) next.additionalProperties = additionalProperties;
  else delete next.additionalProperties;
  return next;
}

// Gemini-backed Chat Completions endpoints reject anyOf/oneOf nodes that also
// declare sibling type: "object", properties, required, or additionalProperties
// even inside an envelope property. Push those shared constraints into branches
// while preserving exact JSON Schema additionalProperties and type scoping.
function normalizeEnvelopedCombinator(schema) {
  if (["$ref", "$dynamicRef", "$recursiveRef", "patternProperties", "unevaluatedProperties"].some(key => Object.hasOwn(schema, key))) {
    return schema;
  }
  if (!validSchemaType(schema.type)
    || (schema.properties !== undefined && !isPlainObject(schema.properties))
    || !isValidRequiredList(schema.required)
    || !isValidAdditionalProperties(schema.additionalProperties)) {
    return schema;
  }
  if (schema.type !== undefined && !typeMayBeObject(schema.type)) return schema;
  const rawProps = schema.properties;
  const rawReq = schema.required;
  const hasAddProps = schema.additionalProperties !== undefined;
  const hasSiblings = schema.type !== undefined || rawProps !== undefined || rawReq !== undefined || hasAddProps;
  if (!hasSiblings) return schema;
  const unionKey = Array.isArray(schema.anyOf) ? "anyOf" : Array.isArray(schema.oneOf) ? "oneOf" : null;
  if (!unionKey || !schema[unionKey].length) return schema;
  if (hasRefTargetingChildKeyword(collectInternalRefPaths(schema), "")) return schema;
  const shared = {
    ...(schema.type !== undefined ? { type: schema.type } : {}),
    ...(rawProps !== undefined ? { properties: rawProps } : {}),
    ...(rawReq !== undefined ? { required: rawReq } : {}),
    ...(hasAddProps ? { additionalProperties: schema.additionalProperties } : {}),
  };
  const next = { ...schema };
  delete next.type;
  delete next.properties;
  delete next.required;
  delete next.additionalProperties;
  next[unionKey] = schema[unionKey].map(branch => pushSharedObjectIntoBranch(branch, shared));
  return next;
}

function envelopeRootCombinatorSchema(schema) {
  const hoistedKeys = new Set();
  const envelope = { type: "object" };
  const inner = { ...schema };
  for (const defsKey of ["$defs", "definitions"]) {
    if (isPlainObject(inner[defsKey])) {
      envelope[defsKey] = inner[defsKey];
      delete inner[defsKey];
      hoistedKeys.add(defsKey);
    }
  }
  const rebased = rebaseInternalRefs(normalizeEnvelopedCombinator(inner), hoistedKeys);
  envelope.properties = { arguments: rebased };
  envelope.required = ["arguments"];
  envelope.additionalProperties = false;
  return envelope;
}

function wrapHistoricalArguments(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return '{"arguments":{}}';
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed) && Object.keys(parsed).length === 1 && Object.hasOwn(parsed, "arguments")) {
      return raw;
    }
    return `{"arguments":${trimmed}}`;
  } catch {
    return raw;
  }
}

// Extract the raw JSON value slice for a sole {"arguments": <value>} envelope
// without re-serializing numbers, preserving exact large-integer formatting.
export function unwrapEnvelopedToolArguments(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return raw;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return raw;
  }
  if (!isPlainObject(parsed) || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "arguments")) {
    return raw;
  }
  let i = 1;
  const len = trimmed.length - 1;
  while (i < len && /\s/.test(trimmed[i])) i++;
  if (trimmed[i] !== '"') return JSON.stringify(parsed.arguments);
  i++;
  while (i < len) {
    if (trimmed[i] === "\\") { i += 2; continue; }
    if (trimmed[i] === '"') { i++; break; }
    i++;
  }
  while (i < len && /\s/.test(trimmed[i])) i++;
  if (trimmed[i] !== ":") return JSON.stringify(parsed.arguments);
  i++;
  while (i < len && /\s/.test(trimmed[i])) i++;
  let end = len;
  while (end > i && /\s/.test(trimmed[end - 1])) end--;
  return trimmed.slice(i, end);
}

export function hasRootCombinatorTool(body) {
  if (!Array.isArray(body?.tools)) return false;
  return body.tools.some(tool => {
    if (tool?.type !== "function") return false;
    const owner = isPlainObject(tool.function) ? tool.function : tool;
    return hasCombinatorKey(owner.parameters) && !hasDynamicRecursion(owner.parameters);
  });
}

// Wrap root oneOf/anyOf/allOf function tool schemas in a single `arguments`
// object envelope for Chat Completions compatibility and unwrap returned calls
// transparently on both streaming and non-streaming Responses turns.
export function prepareChatToolSchemaEnvelope(body, innerBridge = null, innerStream = null) {
  if (!hasRootCombinatorTool(body)) return null;
  const envelopedNames = new Set();
  const tools = body.tools.map(tool => {
    if (tool?.type !== "function") return tool;
    const owner = isPlainObject(tool.function) ? tool.function : tool;
    if (!hasCombinatorKey(owner.parameters) || hasDynamicRecursion(owner.parameters)) return tool;
    const name = typeof owner.name === "string" ? owner.name : "";
    if (!name) return tool;
    envelopedNames.add(name);
    const parameters = envelopeRootCombinatorSchema(owner.parameters);
    return owner === tool ? { ...tool, parameters } : { ...tool, function: { ...owner, parameters } };
  });
  if (!envelopedNames.size) return null;

  const input = Array.isArray(body.input)
    ? mapChangedArray(body.input, item => (
      item?.type === "function_call" && envelopedNames.has(item.name) && typeof item.arguments === "string"
        ? { ...item, arguments: wrapHistoricalArguments(item.arguments) }
        : item
    ))
    : body.input;

  const unwrappedTool = tool => (
    envelopedNames.has(tool.name)
      ? { ...tool, arguments: unwrapEnvelopedToolArguments(tool.arguments) }
      : tool
  );

  const outputItem = (tool, status) => {
    const next = unwrappedTool(tool);
    if (innerBridge) return innerBridge.outputItem(next, status);
    return {
      type: "function_call",
      id: next.id,
      call_id: next.callId,
      name: next.name,
      arguments: next.arguments,
      status,
    };
  };

  const createStreamAdapter = () => {
    const states = new Map();
    const isEnveloped = tool => envelopedNames.has(tool.name);
    const couldBeEnveloped = name => {
      if (!name) return true;
      for (const candidate of envelopedNames) {
        if (candidate.startsWith(name)) return true;
      }
      return false;
    };
    return {
      async update(tool, emit) {
        const waitingForName = !tool.arguments && couldBeEnveloped(tool.name);
        if (innerStream) {
          if (waitingForName || isEnveloped(tool)) {
            await innerStream.update({ ...tool, arguments: "" }, emit);
          } else {
            await innerStream.update(tool, emit);
          }
          return;
        }
        let state = states.get(tool.outputIndex);
        if (!state) {
          state = { announced: false, offset: 0 };
          states.set(tool.outputIndex, state);
        }
        if (waitingForName) return;
        if (isEnveloped(tool)) {
          if (!state.announced && tool.name) {
            state.announced = true;
            await emit("response.output_item.added", {
              output_index: tool.outputIndex,
              item: {
                type: "function_call",
                id: tool.id,
                call_id: tool.callId,
                name: tool.name,
                arguments: "",
                status: "in_progress",
              },
            });
          }
          return;
        }
        if (!state.announced) {
          state.announced = true;
          await emit("response.output_item.added", {
            output_index: tool.outputIndex,
            item: {
              type: "function_call",
              id: tool.id,
              call_id: tool.callId,
              name: tool.name,
              arguments: "",
              status: "in_progress",
            },
          });
        }
        const pending = tool.arguments.slice(state.offset);
        state.offset = tool.arguments.length;
        if (pending) {
          await emit("response.function_call_arguments.delta", {
            output_index: tool.outputIndex,
            item_id: tool.id,
            delta: pending,
          });
        }
      },
      async finish(tool, terminal, emit) {
        const next = unwrappedTool(tool);
        if (innerStream) return innerStream.finish(next, terminal, emit);
        let state = states.get(tool.outputIndex);
        if (!state) {
          state = { announced: false, offset: 0 };
          states.set(tool.outputIndex, state);
        }
        if (!state.announced) {
          state.announced = true;
          await emit("response.output_item.added", {
            output_index: next.outputIndex,
            item: {
              type: "function_call",
              id: next.id,
              call_id: next.callId,
              name: next.name,
              arguments: "",
              status: "in_progress",
            },
          });
        }
        if (isEnveloped(tool)) {
          if (next.arguments) {
            await emit("response.function_call_arguments.delta", {
              output_index: next.outputIndex,
              item_id: next.id,
              delta: next.arguments,
            });
          }
        } else {
          const pending = next.arguments.slice(state.offset);
          state.offset = next.arguments.length;
          if (pending) {
            await emit("response.function_call_arguments.delta", {
              output_index: next.outputIndex,
              item_id: next.id,
              delta: pending,
            });
          }
        }
        const item = {
          type: "function_call",
          id: next.id,
          call_id: next.callId,
          name: next.name,
          arguments: next.arguments,
          status: terminal.status,
        };
        await emit("response.function_call_arguments.done", {
          output_index: next.outputIndex,
          item_id: next.id,
          arguments: next.arguments,
        });
        await emit("response.output_item.done", { output_index: next.outputIndex, item });
        return item;
      },
    };
  };

  return {
    body: input === body.input ? { ...body, tools } : { ...body, tools, input },
    envelopedNames,
    bridge: { outputItem },
    streamAdapter: createStreamAdapter(),
  };
}
