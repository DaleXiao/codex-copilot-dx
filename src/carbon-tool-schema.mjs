const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValues = new Set(["additionalProperties", "unevaluatedProperties", "additionalItems",
  "unevaluatedItems", "contains", "propertyNames", "not", "if", "then", "else", "contentSchema"]);
const references = ["$ref", "$dynamicRef", "$recursiveRef"];

function mapChanged(value, map) {
  const entries = Object.entries(value).map(([key, item]) => [key, map(item, key)]);
  return entries.every(([key, item]) => item === value[key]) ? value : Object.fromEntries(entries);
}
const requiredList = value => value === undefined
  || Array.isArray(value) && value.every(item => typeof item === "string") && new Set(value).size === value.length;

// Carbon rejects object-union schemas whose type/required sit next to anyOf
// while the properties are declared inside its branches. Distribute these two
// conjunctive assertions into every branch: T & (A | B) == (T & A) | (T & B).
// Keep nullable types, const discriminators and all branch-specific constraints.
export function normalizeCarbonToolSchema(schema, depth = 0) {
  if (!object(schema) || depth > 128) return schema;
  const recurse = child => normalizeCarbonToolSchema(child, depth + 1);
  const result = mapChanged(schema, (value, key) => {
    if (schemaMaps.has(key) && object(value)) return mapChanged(value, recurse);
    if ((schemaLists.has(key) || key === "items") && Array.isArray(value)) {
      const next = value.map(recurse);
      return next.every((item, index) => item === value[index]) ? value : next;
    }
    if (schemaValues.has(key) || key === "items") return recurse(value);
    if (key === "dependencies" && object(value)) {
      return mapChanged(value, item => Array.isArray(item) ? item : recurse(item));
    }
    // Literal values under const/enum/default/examples are data, not schemas.
    return value;
  });
  return distributeAssertions(result, depth);
}

const validType = value => value === undefined || typeof value === "string"
  || Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string");

function intersectTypes(outerType, branchType) {
  if (outerType === undefined) return branchType;
  if (branchType === undefined) return outerType;
  if (!validType(branchType)) return null;
  const outerList = Array.isArray(outerType) ? outerType : [outerType];
  const branchSet = new Set(Array.isArray(branchType) ? branchType : [branchType]);
  // JSON Schema integers also satisfy number.
  const intersection = [...new Set(outerList.flatMap(item => {
    if (branchSet.has(item) || (item === "integer" && branchSet.has("number"))) return [item];
    return item === "number" && branchSet.has("integer") ? ["integer"] : [];
  }))];
  if (!intersection.length) return null;
  return intersection.length === 1 ? intersection[0] : intersection;
}

function distributeAssertions(schema, depth) {
  if (depth > 128) return schema;
  let result = schema;
  const { anyOf, type, required } = result;
  const hasEmptyProperties = object(result.properties) && Object.keys(result.properties).length === 0;
  if (!Array.isArray(anyOf) || !anyOf.length || (result.properties !== undefined && !hasEmptyProperties)
    || type === undefined && required === undefined || !validType(type) || !requiredList(required)
    || references.some(key => Object.hasOwn(result, key))
    || !anyOf.every(branch => object(branch) && !references.some(key => Object.hasOwn(branch, key))
      && (type === undefined || intersectTypes(type, branch.type) !== null)
      && requiredList(branch.required))) return result;

  result = { ...result, anyOf: anyOf.map(branch => {
    const mergedType = intersectTypes(type, branch.type);
    return distributeAssertions({ ...branch,
      ...(mergedType === undefined ? {} : { type: mergedType }),
      ...(required === undefined ? {} : { required: [...new Set([...(branch.required || []), ...required])] }),
    }, depth + 1);
  }) };
  delete result.type;
  delete result.required;
  if (hasEmptyProperties) delete result.properties;
  return result;
}

// Operate only on outbound tool parameters, after the Carbon namespace/deferred
// tool bridge when present. Canonical request and history objects stay intact.
export function normalizeCarbonToolSchemas(body) {
  if (!Array.isArray(body?.tools)) return body;
  const tools = body.tools.map(tool => {
    if (tool?.type !== "function") return tool;
    const owner = object(tool.function) ? tool.function : tool;
    const parameters = normalizeCarbonToolSchema(owner.parameters);
    if (parameters === owner.parameters) return tool;
    return owner === tool ? { ...tool, parameters } : { ...tool, function: { ...owner, parameters } };
  });
  return tools.every((tool, index) => tool === body.tools[index]) ? body : { ...body, tools };
}
