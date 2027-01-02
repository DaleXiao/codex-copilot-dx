// Lightweight CCUI protocol constants and pure helpers shared across the
// adapter and Responses pipeline without pulling in the CCUI runtime or assets.

export const CCUI_MCP_PATH = "/mcp/ccui";

export const CLIENT_TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "shell_call",
  "computer_call",
  "mcp_approval_request",
]);

// Strictly identify Codex native/bridged ccdx_images.imagegen function_call items.
export function isCcuiImagegenCall(item) {
  if (!item || typeof item !== "object" || item.type !== "function_call") return false;
  if (item.namespace === "ccdx_images" && item.name === "imagegen") return true;
  return !item.namespace && (item.name === "ccdx_images__imagegen" || item.name === "ccdx_images.imagegen");
}

export function ccuiResponseOutcome(response) {
  if (!response || response.status !== "completed") return { status: "interrupted", continuation: null };
  let pendingCallIds = null;
  let pendingImagegenCallIds = null;
  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!item || typeof item !== "object" || !CLIENT_TOOL_CALL_TYPES.has(item.type)) continue;
      const id = item.call_id || item.id;
      if (typeof id === "string" && id) {
        (pendingCallIds ??= new Set()).add(id);
        if (isCcuiImagegenCall(item) && typeof item.call_id === "string") {
          const normalizedImagegenCallId = item.call_id.trim();
          if (normalizedImagegenCallId && normalizedImagegenCallId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(normalizedImagegenCallId)) {
            (pendingImagegenCallIds ??= new Set()).add(normalizedImagegenCallId);
          }
        }
      }
    }
  }
  if (pendingCallIds) {
    const responseId = typeof response.id === "string" && response.id ? response.id : null;
    return {
      status: "live",
      continuation: {
        responseId,
        pendingCallIds,
        ...(pendingImagegenCallIds ? { pendingImagegenCallIds } : {}),
      },
    };
  }
  return { status: "complete", continuation: null };
}
