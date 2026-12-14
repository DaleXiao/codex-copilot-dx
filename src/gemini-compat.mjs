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
const BUDGET_REFUSAL_RE = /thinking[\s_]?budget\s+is\s+not\s+supported/i;
const TYPE_LIST_REFUSAL_RE = /proto field is not repeating,\s*cannot start list/i;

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

function inferredKeywordType(node) {
  if (Object.hasOwn(node, "items") || Object.hasOwn(node, "prefixItems")) return "array";
  if (Object.hasOwn(node, "properties") || Object.hasOwn(node, "required") || Object.hasOwn(node, "additionalProperties")) return "object";
  if (Object.hasOwn(node, "minLength") || Object.hasOwn(node, "maxLength") || Object.hasOwn(node, "pattern") || Object.hasOwn(node, "format")) return "string";
  if (Object.hasOwn(node, "minimum") || Object.hasOwn(node, "maximum") || Object.hasOwn(node, "multipleOf")) return "number";
  return "";
}

export function flattenGeminiTypeListSchema(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return schema;
  const recurse = child => flattenGeminiTypeListSchema(child, depth + 1);
  let next = mapChangedObject(schema, (value, key) => {
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) return mapChangedObject(value, recurse);
    if ((SCHEMA_LISTS.has(key) || key === "items") && Array.isArray(value)) return mapChangedArray(value, recurse);
    if (SCHEMA_VALUES.has(key) || key === "items") return recurse(value);
    if (key === "dependencies" && isPlainObject(value)) {
      return mapChangedObject(value, item => Array.isArray(item) ? item : recurse(item));
    }
    return value;
  });
  if (Array.isArray(next.type)) {
    const preferred = inferredKeywordType(next);
    let nullable = false;
    let chosen = "";
    for (const item of next.type) {
      if (typeof item !== "string") continue;
      if (item.toLowerCase() === "null") {
        nullable = true;
      } else if (!chosen || item.toLowerCase() === preferred) {
        chosen = item;
      }
    }
    if (chosen) {
      next = { ...next, type: chosen };
      if (nullable && next.nullable === undefined) next.nullable = true;
    }
  }
  return next;
}

function schemaHasTypeArray(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 128) return false;
  if (Array.isArray(schema.type) && schema.type.some(item => typeof item === "string" && item.toLowerCase() !== "null")) {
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

// Google's Proto Schema accepts a single string `type` per node (with `nullable: true`
// for nullability). Returns the original reference untouched when no array types exist.
export function flattenGeminiToolTypeLists(body) {
  if (!Array.isArray(body?.tools)) return body;
  const tools = mapChangedArray(body.tools, tool => {
    if (!isPlainObject(tool)) return tool;
    let next = tool;
    if (isPlainObject(tool.function?.parameters)) {
      const parameters = flattenGeminiTypeListSchema(tool.function.parameters);
      if (parameters !== tool.function.parameters) next = { ...next, function: { ...next.function, parameters } };
    }
    if (isPlainObject(tool.parameters)) {
      const parameters = flattenGeminiTypeListSchema(tool.parameters);
      if (parameters !== tool.parameters) next = { ...next, parameters };
    }
    if (isPlainObject(tool.input_schema)) {
      const input_schema = flattenGeminiTypeListSchema(tool.input_schema);
      if (input_schema !== tool.input_schema) next = { ...next, input_schema };
    }
    for (const key of ["functionDeclarations", "function_declarations"]) {
      if (Array.isArray(tool[key])) {
        const decls = mapChangedArray(tool[key], decl => {
          if (!isPlainObject(decl?.parameters)) return decl;
          const parameters = flattenGeminiTypeListSchema(decl.parameters);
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

function mergeAdditionalProperties(parent, child) {
  if (parent === undefined) return child;
  if (child === undefined) return parent;
  if (parent === false || child === false) return false;
  if (parent === true) return child;
  if (child === true) return parent;
  if (isDeepStrictEqual(parent, child)) return parent;
  return { allOf: [parent, child] };
}

function pushSharedObjectIntoBranch(branch, shared) {
  if (branch === true) return structuredClone(shared);
  if (!isPlainObject(branch)) return branch;
  if (typeof branch.$ref === "string" || hasCombinatorKey(branch) || (branch.type !== undefined && branch.type !== "object")) {
    return { allOf: [structuredClone(shared), branch] };
  }
  const branchProps = isPlainObject(branch.properties) ? branch.properties : undefined;
  let properties = branchProps;
  if (shared.properties !== undefined) {
    const merged = structuredClone(shared.properties);
    if (branchProps) {
      for (const [name, propSchema] of Object.entries(branchProps)) {
        if (!Object.hasOwn(merged, name)) merged[name] = propSchema;
        else if (!isDeepStrictEqual(merged[name], propSchema)) merged[name] = { allOf: [merged[name], propSchema] };
      }
    }
    properties = merged;
  }
  const branchReq = Array.isArray(branch.required) && branch.required.every(v => typeof v === "string") ? branch.required : undefined;
  const required = shared.required !== undefined || branchReq !== undefined
    ? [...new Set([...(shared.required || []), ...(branchReq || [])])]
    : undefined;
  const additionalProperties = mergeAdditionalProperties(
    shared.additionalProperties === undefined ? undefined : structuredClone(shared.additionalProperties),
    branch.additionalProperties,
  );
  return {
    ...branch,
    type: "object",
    ...(properties === undefined ? {} : { properties }),
    ...(required === undefined ? {} : { required }),
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  };
}

// Gemini-backed Chat Completions endpoints reject anyOf/oneOf nodes that also
// declare sibling type: "object", properties, required, or additionalProperties
// even inside an envelope property. Push those shared constraints into branches.
function normalizeEnvelopedCombinator(schema) {
  const hasObjectType = schema.type === "object";
  const rawProps = isPlainObject(schema.properties) ? schema.properties : undefined;
  const rawReq = Array.isArray(schema.required) && schema.required.every(v => typeof v === "string") ? schema.required : undefined;
  const hasAddProps = schema.additionalProperties !== undefined;
  const hasSiblings = hasObjectType || rawProps !== undefined || rawReq !== undefined || hasAddProps;
  if (!hasSiblings) return schema;
  const unionKey = Array.isArray(schema.anyOf) ? "anyOf" : Array.isArray(schema.oneOf) ? "oneOf" : null;
  if (!unionKey) return schema;
  const shared = {
    type: "object",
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
