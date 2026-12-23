import { terminalCell } from "./cli-table.mjs";
import { imageSetupSummary } from "./image-setup.mjs";
import { dashboardToolRequest, pauseServiceFeature } from "./cli-tools.mjs";
import { createImageDockControl } from "./codex-image-dock.mjs";

export async function runImageCommand({ action, model, output = process.stdout, home, env = process.env,
  adapterPort = 2026, adapterHost = "127.0.0.1", request = dashboardToolRequest, dockControl = createImageDockControl } = {}) {
  const dockAction = ["dock-status", "dock-enable", "dock-disable", "dock-repair"].includes(action);
  if (!dockAction && !["status", "models", "enable", "disable", "select", "check", "repair", "open"].includes(action)) {
    throw new Error("Choose image status, models, enable, disable, check, repair, open, dock status|enable|disable|repair or select --id MODEL");
  }
  const local = { home, env }, address = { port: adapterPort, host: adapterHost };
  if (["enable", "disable"].includes(action)) output.write(await pauseServiceFeature({ ...local, ...address, feature: "image", action: action === "enable" ? "resume" : "pause", request }) + "\n");
  let result;
  try {
    if (action === "select" && !model) throw new Error("Supply --id with an available image model ID");
    const data = await request({ ...address, path: "settings", timeoutMs: action === "open" ? 210000 : action === "repair" || dockAction ? 15000 : action === "status" ? 1000 : 5000,
      ...(dockAction || ["select", "check", "repair", "open"].includes(action) ? { detailedErrors: true } : {}),
      ...(dockAction ? { body: { action: "image", operation: action } } : ["check", "repair", "open"].includes(action) ? { body: { action: "image", operation: action } } : {}),
      ...(action === "select" ? { body: { action: "image", operation: "select", model } } : {}) });
    result = data.features.image;
    if (["image", "image_dock"].includes(data.last_operation?.feature)) output.write(JSON.stringify(data.last_operation.result, null, 2) + "\n");
  } catch (error) {
    if (action === "dock-status" && error?.statusCode === undefined) {
      const localDock = await dockControl({ ...local, host: adapterHost, port: adapterPort }).action("status");
      output.write(JSON.stringify(localDock, null, 2) + "\n");
      result = { ...imageSetupSummary(local), dock: localDock };
    } else if (dockAction || ["models", "select", "check", "repair", "open"].includes(action)) {
      throw error;
    } else {
      result = { ...imageSetupSummary(local), dock: dockControl({ ...local, host: adapterHost, port: adapterPort }).snapshot() };
    }
  }
  output.write(`Native Codex images: ${!result.enabled ? "disabled" : result.configured ? "enabled" : "needs GitHub access"}\n`);
  if (result.runtime) output.write(`App host: ${result.runtime.connected ? "connected" : "unconfirmed"}; chat tool: ${result.runtime.tool_registration}\n`);
  if (result.dock) {
    const dockTool = result.dock.tool_registration === "observed" ? "chat tool registration observed in a connected host." : "chat tool loading is unconfirmed.";
    output.write(`Dock automatic host: ${terminalCell(result.dock.state)}; ${dockTool}\n`);
    if (result.dock.saved && !result.enabled) output.write("Image requests are currently paused; enable Native Codex images to generate images.\n");
  }
  if (dockAction) output.write("Affects this graphical login session (Dock, Spotlight, Login Items and App auto-update relaunches), including other processes reading CODEX_CLI_PATH. Fully quit and reopen Codex, then use a new chat.\n");
  output.write(`Image model: ${terminalCell(result.selected_model || "Automatic; catalog unavailable")}\n`);
  if (result.availability === "selected_unavailable") output.write("Saved image model is unavailable; choose an available model.\n");
  for (const item of result.models || []) output.write(`${item.id === result.selected_model ? "*" : " "} ${terminalCell(item.name || item.id)} (${terminalCell(item.id)})\n`);
  if (!result.models?.length) output.write("Read the GitHub catalog in Model sources or use source github models --refresh.\n");
  output.write("Uses Codex native host tools and the existing GitHub account. Start Codex through CCDX or enable macOS Dock automatic host, then use a new chat.\n");
  return result;
}
