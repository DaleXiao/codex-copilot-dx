import { createRequire } from "node:module";

const {
  CCUI_UI_TYPES, CCUI_CHART_KINDS, CCUI_UI_OPERATIONS,
  CCUI_TONES: tones, CCUI_INPUT_TYPES: inputTypes, CCUI_LIMITS, CCUI_KEY_PATTERN: keyPattern,
  isCcuiStateKey, parseCcuiNumericValue, alignCcuiNumberInput, alignCcuiRange,
  cloneCcuiStateValue, ccuiStateValueEqual, interactiveCcuiUiKeys,
  validateCcuiUi, validateCcuiState, applyCcuiUiPatch,
  evaluateCcuiExpression, reconcileCcuiChoiceState, normalizeCcuiState, normalizeCcuiRanges, ccuiUiState,
} = createRequire(import.meta.url)("./shared-core.cjs");

export {
  CCUI_UI_TYPES, CCUI_UI_OPERATIONS,
  isCcuiStateKey, parseCcuiNumericValue, alignCcuiNumberInput, alignCcuiRange,
  cloneCcuiStateValue, ccuiStateValueEqual, interactiveCcuiUiKeys,
  validateCcuiUi, validateCcuiState, applyCcuiUiPatch,
  evaluateCcuiExpression, reconcileCcuiChoiceState, normalizeCcuiState, normalizeCcuiRanges, ccuiUiState,
};

export const CCUI_UI_NODES = CCUI_LIMITS.nodes;
export const CCUI_UI_DEPTH = CCUI_LIMITS.depth;
export const CCUI_UI_BYTES = CCUI_LIMITS.bytes;
export const CCUI_UI_REQUEST_BYTES = CCUI_LIMITS.requestBytes;
export const CCUI_UI_STATE_KEYS = CCUI_LIMITS.stateKeys;
export const CCUI_UI_TEXT = CCUI_LIMITS.text;

const valueSchema = { anyOf: [{ type: "string", maxLength: CCUI_UI_TEXT }, { type: "number" }, { type: "boolean" }, { type: "null" }, { type: "object", properties: { ref: { type: "string" }, op: { type: "string", enum: CCUI_UI_OPERATIONS }, args: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: true } } }, additionalProperties: false }] };
const checklistItemSchema = { type: "object", properties: { id: { type: "string", maxLength: 64 }, text: { type: "string", maxLength: 200 }, done: { type: "boolean" } }, required: ["text", "done"], additionalProperties: false };
const listValueSchema = { type: "array", maxItems: CCUI_LIMITS.listItems, items: { anyOf: [{ type: "string", maxLength: 200 }, { type: "number" }, { type: "boolean" }, checklistItemSchema] } };
const optionSchema = { type: "object", properties: { label: { type: "string" }, value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } }, required: ["label", "value"], additionalProperties: false };
const seriesSchema = { type: "object", properties: { label: { type: "string" }, values: { type: "array", maxItems: 64, items: valueSchema } }, required: ["label", "values"], additionalProperties: false };
const datumSchema = { type: "object", properties: { label: { type: "string" }, value: valueSchema }, required: ["label", "value"], additionalProperties: false };
const columnSchema = { type: "object", properties: { key: { type: "string", pattern: keyPattern.source }, label: { type: "string" } }, required: ["key", "label"], additionalProperties: false };
const diagramNodeSchema = { type: "object", properties: { id: { type: "string", pattern: keyPattern.source }, label: { type: "string" }, subtitle: { type: "string" }, group: { type: "string" }, tone: { type: "string", enum: [...tones] }, x: { type: "number" }, y: { type: "number" } }, required: ["id", "label"], additionalProperties: false };
const edgeSchema = { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, label: { type: "string" } }, required: ["from", "to"], additionalProperties: false };
const actionSchema = { type: "object", properties: { set: { type: "object", additionalProperties: valueSchema }, toggle: { type: "string" }, share: { type: "boolean" }, message: valueSchema }, additionalProperties: false };

export const ccuiUiSchema = { type: "array", maxItems: CCUI_UI_NODES, description: "Composable panel nodes. IDs are stable. Use children for layout and named state keys for linked controls.", items: { type: "object", properties: {
  id: { type: "string", pattern: keyPattern.source }, type: { type: "string", enum: CCUI_UI_TYPES }, children: { type: "array", items: { type: "object", additionalProperties: true } },
  label: { type: "string" }, text: valueSchema, value: valueSchema, key: { type: "string", pattern: keyPattern.source }, min: { type: "number" }, max: { type: "number" }, step: { type: "number" }, unit: { type: "string" },
  placeholder: { type: "string" }, inputType: { type: "string", enum: [...inputTypes] }, options: { type: "array", items: { anyOf: [{ type: "string" }, optionSchema] } }, action: actionSchema, variant: { type: "string" }, disabled: valueSchema, visible: valueSchema,
  kind: { type: "string", enum: CCUI_CHART_KINDS }, labels: { type: "array", items: { type: "string" } }, series: { type: "array", items: seriesSchema }, data: { type: "array", items: datumSchema }, height: { type: "number" }, columns: { anyOf: [{ type: "integer" }, { type: "array", items: columnSchema }] }, rows: { type: "array", items: { type: "object", additionalProperties: true } }, searchable: { type: "boolean" }, sortable: { type: "boolean" },
  tone: { type: "string", enum: [...tones] }, level: { type: "integer" }, gap: { type: "number" }, align: { type: "string" }, wrap: { type: "boolean" }, title: { type: "string" }, open: { type: "boolean" }, src: { type: "string" }, asset: { type: "string" }, alt: { type: "string" }, direction: { type: "string", enum: ["LR", "TB"] }, nodes: { type: "array", items: diagramNodeSchema }, edges: { type: "array", items: edgeSchema },
}, required: ["id", "type"], additionalProperties: false } };

export const ccuiStateSchema = { type: "object", maxProperties: CCUI_UI_STATE_KEYS, additionalProperties: { anyOf: [{ type: "string", maxLength: CCUI_UI_TEXT }, { type: "number" }, { type: "boolean" }, listValueSchema] } };
