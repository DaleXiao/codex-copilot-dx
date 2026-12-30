import { readFileSync } from "node:fs";
import { createRequestAbort, readJsonBody, sendJsonError } from "../http-transport.mjs";
import { CCUI_LABEL_LIMIT, CCUI_MAX_KEYS, CCUI_MAX_TOTAL_UPDATES, CCUI_METRIC_KEY, CCUI_VALUE_LIMIT } from "./panels.mjs";
import { CCUI_UI_REQUEST_BYTES, ccuiStateSchema, ccuiUiSchema } from "./ui.mjs";

export const CCUI_MCP_PATH = "/mcp/ccui";
const resourceUri = "ui://ccui/panel.html";
const mimeType = "text/html;profile=mcp-app";
const versions = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);

const label = { type: "string", minLength: 1, maxLength: CCUI_LABEL_LIMIT };
const number = { type: "number", minimum: -CCUI_VALUE_LIMIT, maximum: CCUI_VALUE_LIMIT };
const tools = [
  {
    name: "open_panel",
    description: [
      "Open a live interactive answer early when the user benefits from controls, linked calculations, charts, tables, or streaming data. Declare a composable ui tree for general answers; range and calculation remain available for simple numeric panels.",
      "Use stack/row/grid with children; slider, input, textarea, checkbox, switch, select, tabs and radio use a stable key. Charts take kind, labels and series; tables take columns and rows; diagrams take nodes and edges. Buttons can set or toggle state, explicitly share state, or request a follow-up.",
      "Use ordinary prose for one-off facts. After this tool returns, stream updates in the visible assistant reply using the exact job-specific Markdown fence from the tool result. Keep node IDs stable across updates; user choices stay local unless an explicit action shares them.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: {
        title: label,
        range: {
          type: "object", description: "Optional local numeric slider with a label, bounds, positive step, and starting value (aligned to the slider's step grid if needed).",
          properties: { label, min: number, max: number, value: number, step: { type: "number", exclusiveMinimum: 0, maximum: CCUI_VALUE_LIMIT } },
          required: ["label", "min", "max", "step", "value"], additionalProperties: false,
        },
        calculation: {
          type: "object", description: "Optional highlighted result that multiplies the range value by a named numeric row. Requires a range.",
          properties: { label, metricKey: { type: "string", pattern: CCUI_METRIC_KEY.source }, operation: { type: "string", enum: ["multiply"] } },
          required: ["label", "metricKey", "operation"], additionalProperties: false,
        },
        ui: ccuiUiSchema,
        state: ccuiStateSchema,
      }, required: ["title"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri, visibility: ["model"] } },
  },
  {
    name: "read_updates",
    description: "Read live CCUI updates after the card's last revision.",
    inputSchema: {
      type: "object", properties: { job: { type: "string" }, since: { type: "integer", minimum: 0 } },
      required: ["job", "since"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "save_state",
    description: "Save bounded local choices for a mounted composable CCUI panel. This does not send choices to the model.",
    inputSchema: { type: "object", properties: { job: { type: "string" }, state: ccuiStateSchema }, required: ["job", "state"], additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
];

export function createCcuiMcpHandler(panels, enabled = () => false) {
  let html;
  function dispatch(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: versions.has(params?.protocolVersion) ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "CCDX CCUI", version: "1.0.0" },
        };
      case "ping": return {};
      case "tools/list": return { tools: enabled() ? tools : [] };
      case "resources/list": return { resources: [{ uri: resourceUri, name: "CCUI live panel", mimeType }] };
      case "resources/templates/list": return { resourceTemplates: [] };
      case "resources/read":
        if (params?.uri !== resourceUri) throw Object.assign(Error("Unknown CCUI resource."), { code: -32602 });
        html ??= readFileSync(new URL("./panel.html", import.meta.url), "utf8");
        return { contents: [{ uri: resourceUri, mimeType, text: html }] };
      case "tools/call": {
        const args = params?.arguments ?? {};
        try {
          if (params?.name === "read_updates" || params?.name === "save_state") {
            const data = params.name === "read_updates" ? panels.read(args.job, args.since) : panels.saveState(args.job, args.state);
            return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
          }
          if (params?.name !== "open_panel") throw Error("Unknown CCUI tool.");
          if (!enabled()) throw Error("Enable CCUI in the CCDX Codex settings.");
          const { data, adjustments } = typeof panels.openDetailed === "function"
            ? panels.openDetailed(args)
            : { data: panels.open(args), adjustments: null };
          const lines = [
            "The panel is ready for live updates. Open the update fence with this exact line:",
            "```ccui " + data.job,
            `Emit one JSON object per line with fields "key", "label", and "value".`,
            `Rules: "key" must match ${CCUI_METRIC_KEY.source} (1-64 chars, up to ${CCUI_MAX_KEYS} unique keys and ${CCUI_MAX_TOTAL_UPDATES} total updates per panel; reusing a key updates its row in place); "label" must be a non-empty string up to ${CCUI_LABEL_LIMIT} chars; "value" must be a finite number between -${CCUI_VALUE_LIMIT} and ${CCUI_VALUE_LIMIT}.`,
            "Close with matching backticks (```) on its own line and keep prose explanations outside the fence. Updates stay live across intermediate tool calls until the final answer. Never claim local slider changes modified external data.",
            'To stream a composable interface, emit {"ui":[...nodes]} or {"patch":{"id":"node-id","set":{...fields}}}. Keep IDs stable; use {"ref":"key"} and safe {"op":"multiply","args":[...]} expressions for linked values. Emit {"state":{"key":value}} to update named data. Do not emit HTML or JavaScript.',
            ...(data.calculation ? [`Publish the input for the declared calculation using the exact key ${JSON.stringify(data.calculation.metricKey)}.`] : []),
            ...(adjustments?.snappedValueFrom !== undefined
              ? [`Initial range value was aligned from ${adjustments.snappedValueFrom} to ${data.range.value} to match min ${data.range.min} and step ${data.range.step}. Use ${data.range.value} in your prose.`]
              : []),
            ...(adjustments?.effectiveMax !== undefined
              ? [adjustments.adjustedMaxFrom !== undefined
                ? `Range max was adjusted from ${adjustments.adjustedMaxFrom} to ${adjustments.effectiveMax} to match min ${data.range.min} and step ${data.range.step}. Maximum selectable slider value is ${adjustments.effectiveMax}.`
                : `Maximum selectable slider value is ${adjustments.effectiveMax} for min ${data.range.min} and step ${data.range.step}.`]
              : []),
          ];
          return { structuredContent: data, content: [{ type: "text", text: lines.join("\n") }] };
        } catch (error) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
      }
      default: throw Object.assign(Error("Method not found."), { code: -32601 });
    }
  }
  return async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }); res.end(); return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      res.writeHead(415); res.end(); return;
    }
    const abort = createRequestAbort(req, res);
    abort.setTimeout(5000);
    try {
      const msg = await readJsonBody(req, { maxBodyBytes: CCUI_UI_REQUEST_BYTES, maxDecodedBodyBytes: CCUI_UI_REQUEST_BYTES, signal: abort.signal });
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string"
        || msg.id !== undefined && typeof msg.id !== "string" && !Number.isSafeInteger(msg.id)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request." } }));
        return;
      }
      if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
      let payload;
      try { payload = { result: dispatch(msg.method, msg.params) }; }
      catch (error) { payload = { error: { code: error.code ?? -32603, message: error.code ? error.message : "CCUI request failed." } }; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }));
    } catch (error) { sendJsonError(res, error, 400); }
    finally { abort.cleanup(); }
  };
}
