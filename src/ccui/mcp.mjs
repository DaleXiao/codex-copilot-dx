import { readFileSync } from "node:fs";
import { createRequestAbort, readJsonBody, sendJsonError } from "../http-transport.mjs";

export const CCUI_MCP_PATH = "/mcp/ccui";
const resourceUri = "ui://ccui/panel.html";
const mimeType = "text/html;profile=mcp-app";
const versions = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);

const tools = [
  {
    name: "open_panel",
    description: [
      "Open a live quantity and price panel before doing further analysis when users can start using a slider while real data is being computed.",
      "Use an ordinary Visualize card when data is already available for one delivery.",
      "After this tool returns, use the job-specific Markdown fence from its result in your visible answer stream. Each complete JSON line in that fence publishes one numeric row.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: {
        title: { type: "string", minLength: 1, maxLength: 100 },
        initialQuantity: { type: "integer", minimum: 1, maximum: 12 },
      }, required: ["title", "initialQuantity"], additionalProperties: false,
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
      case "resources/list": return { resources: [{ uri: resourceUri, name: "CCUI quantity panel", mimeType }] };
      case "resources/templates/list": return { resourceTemplates: [] };
      case "resources/read":
        if (params?.uri !== resourceUri) throw Object.assign(Error("Unknown CCUI resource."), { code: -32602 });
        html ??= readFileSync(new URL("./panel.html", import.meta.url), "utf8");
        return { contents: [{ uri: resourceUri, mimeType, text: html }] };
      case "tools/call": {
        const args = params?.arguments ?? {};
        try {
          if (params?.name === "read_updates") {
            const data = panels.read(args.job, args.since);
            return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
          }
          if (params?.name !== "open_panel") throw Error("Unknown CCUI tool.");
          if (!enabled()) throw Error("Enable CCUI in the CCDX Codex settings.");
          const data = panels.open(args);
          const lines = [
            "The panel is ready for data. Continue your work in the same turn. Use the exact opening fence below, then one JSON object per line, and close it with three backticks.",
            "```ccui " + data.job,
            '{"key":"unit_price","label":"Unit price","value":12.5}',
            "```",
            "Use computed values in place of the example. The key unit_price updates the total for the current slider quantity. Other unique keys add or update numeric rows. Write any user-facing explanation outside the fence.",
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
      res.writeHead(405, { Allow: "POST" });res.end();return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      res.writeHead(415);res.end();return;
    }
    const abort = createRequestAbort(req, res);
    abort.setTimeout(5000);
    try {
      const msg = await readJsonBody(req, { maxBodyBytes: 16_384, maxDecodedBodyBytes: 16_384, signal: abort.signal });
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string"
        || msg.id !== undefined && typeof msg.id !== "string" && !Number.isSafeInteger(msg.id)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request." } }));
        return;
      }
      if (msg.id === undefined) { res.writeHead(202);res.end();return; }
      let payload;
      try { payload = { result: dispatch(msg.method, msg.params) }; }
      catch (error) { payload = { error: { code: error.code ?? -32603, message: error.code ? error.message : "CCUI request failed." } }; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }));
    } catch (error) { sendJsonError(res, error, 400); }
    finally { abort.cleanup(); }
  };
}
