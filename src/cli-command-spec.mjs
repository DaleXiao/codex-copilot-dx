import { isProviderId } from "./provider-metadata.mjs";

export const CLI_CLIENTS = Object.freeze({
  codex: "codex",
  "claude-app": "claude_app",
  "claude-code": "claude_code",
});
const read = { "--format": "format" },
  confirm = { "--yes": "flag", "--preview": "flag" };
const command = (path, description, options = {}, dispatch) => ({
  path: path.split(" "),
  description,
  options,
  dispatch,
});
// Commands, option validation and nearby help share one public grammar.
export const MANAGED_COMMANDS = [
  command(
    "start",
    "Start the local gateway",
    { "--show-request-id": "flag", "--no-browser": "flag", "--verbose": "flag", "--daemon": "flag" },
    flags => ({
      command: "start",
      showRequestId: !!flags.show_request_id,
      noBrowser: !!flags.no_browser,
      verbose: !!flags.verbose,
      daemon: !!flags.daemon,
    })
  ),
  ...["install", "uninstall", "start", "stop", "status"].map(action =>
    command(
      `service ${action}`,
      ({
        install: "Install the macOS background LaunchAgent service",
        uninstall: "Stop and remove the macOS background LaunchAgent service",
        start: "Start the installed macOS LaunchAgent service",
        stop: "Stop the running macOS LaunchAgent service",
        status: "Show macOS LaunchAgent and local gateway status",
      })[action],
      read,
      flags => ({ command: "service", action, outputFormat: flags.format })
    )
  ),
  command("version", "Show the installed version", {}, () => ({ command: "version" })),
  command("web", "Open the local Web UI", {}, () => ({ command: "web" })),
  command(
    "doctor",
    "Check local setup",
    { "--online": "flag", "--compat": "flag", "--fix": "flag", "--json": "flag" },
    flags => ({
      command: "doctor",
      online: !!flags.online,
      compat: !!flags.compat,
      fix: !!flags.fix,
      json: !!flags.json,
    })
  ),
  command("doctor config", "Check client configuration without changes", {}, () => ({
    command: "doctor",
    configOnly: true,
  })),
  ...["network", "report"].map(tool =>
    command(`doctor ${tool}`, "Inspect local diagnostics", {}, () => ({ command: "doctor", tool }))
  ),
  ...["", "github", "npm"].map(source =>
    command(
      `update${source ? " " + source : ""}`,
      "Install an update; restart normally afterward",
      { "--allow-remote": "flag" },
      flags => ({ command: "update", updateSource: source || undefined, allowRemote: !!flags.allow_remote })
    )
  ),
  command("source list", "List registered model sources", read),
  command("source import", "Preview supplied CCDX, CC Switch or Magpie API metadata; apply one explicitly", {
    ...read, "--file": "value", "--from": "value", "--select": "integer", "--apply": "flag", "--key-stdin": "flag", ...confirm,
  }),
  command("source add", "Save an API and read its model catalog", {
    "--file": "value",
    "--key-stdin": "flag",
    ...confirm,
  }),
  command("source <source> status", "Show saved sign-in and catalog evidence", read),
  command("source <source> models", "Show the source catalog; refresh explicitly", {
    ...read,
    "--refresh": "flag",
  }),
  command("source <source> check", "Check source access without inference", read),
  command("source <source> limits", "Read adaptive source concurrency or set a ceiling", { ...read, ...confirm, "--max": "value", "--edit": "flag" }),
  command("source <source> edit", "Edit API configuration and model selection", {
    "--file": "value",
    "--key-stdin": "flag",
    ...confirm,
  }),
  command("source <source> access", "Show or edit client authorization", {
    ...read,
    "--edit": "flag",
    "--apps": "value",
    ...confirm,
  }),
  command("source <source> enable", "Enable a source without selecting client models", confirm),
  command("source <source> disable", "Review affected clients before disabling", {
    ...confirm,
    "--replacements": "value",
  }),
  command("source <source> remove", "Remove a disabled, unbound API source", confirm),
  ...["login", "reauth", "logout"].map(action =>
    command(
      `source github ${action}`,
      "Manage GitHub sign-in",
      action === "logout" ? { "--yes": "flag" } : { "--login": "value" },
      flags => ({
        command: "auth",
        action,
        yes: !!flags.yes,
        ...(flags.login ? { expectedLogin: flags.login } : {}),
      })
    )
  ),
  ...["accounts", "account"].map(action =>
    command(
      `source m365 ${action}`,
      "Read or select a company account",
      action === "account" ? { "--id": "value" } : {},
      flags => ({ command: "m365", action, ...(flags.id ? { accountId: flags.id } : {}) })
    )
  ),
  command("app list", "List client configuration and observed activity", read),
  ...["gemini", "antigravity"].flatMap(app => ["status", "models", "enable", "disable", "open"].map(action => command(`app ${app} ${action}`,
    ({status:"Inspect Gemini App and Antigravity setup",models:"List compatible Copilot models for Antigravity",enable:"Enable Antigravity routing and Copilot background requests",disable:"Pause Antigravity Copilot access; reopen Gemini for native routing",open:"Open the native app with its prepared route"})[action], {...read,...confirm,...(action==="models"?{"--edit":"flag","--file":"value","--refresh":"flag"}:{}),...(app==="antigravity"&&action==="open"?{"--standalone":"flag"}:{})}))),
  command("app <app> status", "Show configuration, not process liveness", { ...read, "--details": "flag" }),
  ...["open", "focus", "restart", "check"].map(action => command(`app <app> ${action}`, ({ open: "Open the native app or focus its current process", focus: "Focus the current app without relaunching", restart: "Confirm and gracefully reopen the app", check: "Inspect the current app without inference or writes" })[action], { ...read, ...confirm })),
  ...["focus", "restart", "check"].map(action => command(`app antigravity ${action}`, "Control or inspect the current Antigravity app", { ...read, ...confirm })),
  command("app antigravity gateway-open", "Open the standalone Antigravity app with CCDX gateway authentication", { ...read, "--protocol": "value", "--preview": "flag" }),
  command("app antigravity recover", "List recovery codes, confirm resuming one interrupted conversation, or dismiss stale recoveries", { ...read, ...confirm, "--id": "value", "--dismiss": "flag", "--prune-stale": "flag" }),
  command("app antigravity stop-hook", "Read a native Stop event from stdin for Bark notifications", {}, () => ({ command: "antigravity-stop-hook" })),
  command("app <app> models", "Show or edit the client's selected model plan", {
    ...read,
    "--edit": "flag",
    "--file": "value",
    ...confirm,
  }),
  command("app <app> sync", "Preview or write CCDX-owned client configuration", confirm),
  command("app <app> enable", "Enable client access with its saved selection", confirm),
  command("app <app> disable", "Disable access without quitting the app", confirm),
  command(
    "app codex prediction status",
    "Show local Codex prediction setup and observation",
    read,
    flags => ({
      command: "prediction",
      action: "status",
      outputFormat: flags.format,
    })
  ),
  ...["enable", "disable", "setup", "remove", "pause", "resume", "repair", "open"].map(action =>
    command(`app codex prediction ${action}`, ({ enable: "Enable suggestions and synchronize native display", disable: "Disable suggestions; synchronize display after App closure", setup: "Configure or renew App trust and suggestion display", remove: "Remove owned prediction trust and routing", pause: "Pause suggestions while retaining setup", resume: "Resume a configured prediction integration", repair: "Check and restore the selected prediction state", open: "Open Codex with the configured prediction route" })[action], {}, () => ({
      command: "prediction",
      action: { setup: "on", remove: "off", repair: "fix" }[action] || action,
    }))
  ),
  ...["status", "models", "enable", "disable", "check", "repair", "open"].map(action =>
    command(`app codex image ${action}`, ({ status: "Show native image status", models: "List available GitHub image models", enable: "Enable native images", disable: "Disable native images", check: "Check native image access", repair: "Repair image launch configuration", open: "Open Codex with native image tools" })[action], read, flags => ({ command: "image", action, outputFormat: flags.format }))
  ),
  command("app codex image select", "Choose the native image model", { "--id": "value", ...read }, flags => ({ command: "image", action: "select", imageModel: flags.id, outputFormat: flags.format })),
  ...["status", "enable", "disable", "repair"].map(action =>
    command(`app codex image dock ${action}`, ({
      status: "Check macOS Dock/auto-update image host activation",
      enable: "Enable macOS Dock/auto-update image host activation",
      disable: "Disable macOS Dock/auto-update image host activation",
      repair: "Repair macOS Dock/auto-update image host activation",
    })[action], read, flags => ({ command: "image", action: `dock-${action}`, outputFormat: flags.format }))
  ),
  command("app codex review status", "Show the Codex Auto-review selection", read),
  command("app codex review select", "Choose the Codex Auto-review model", {}, () => ({
    command: "auto-review-model",
  })),
  command("config show", "Show service and terminal preferences", { ...read, "--effective": "flag" }),
  command("config set <key> <value>", "Save a validated service preference", confirm),
  command("config privacy status", "Show masking readiness, detection work, wait budget and the latest reply failure", read),
  ...["enable", "disable", "remove", "clear-legacy-cache", "ocr-download", "ocr-remove"].map(action => command(`config privacy ${action}`,
    action === "enable" ? "Download, verify and prepare local masking before activation"
      : action === "remove" ? "Disable masking and delete its local model"
      : action === "clear-legacy-cache" ? "Delete legacy shared local masking caches (CCDX <= 1.6.16)"
      : action === "ocr-download" ? "Download and verify the optional PP-OCRv6 image OCR model (~30 MB)"
      : action === "ocr-remove" ? "Delete the optional PP-OCRv6 image OCR model"
      : "Disable masking for later requests", { ...read, ...confirm })),
  command("config terminal", "Choose terminal color", {}),
  command("config animation", "Choose terminal animation", {}, () => ({ command: "animation" })),
  command("config limits", "Show or set decoded-body limits", { "--decoded": "value" }, flags => ({
    command: "limits",
    action: flags.decoded ? "set" : "status",
    resetLimit: flags.decoded === "default",
    limitMib: flags.decoded && flags.decoded !== "default" ? Number(flags.decoded) : undefined,
  })),
  command("config reset", "Back up and restore service preferences to defaults", confirm),
  command("config restore", "Restore the current service preference backup", confirm),
  command(
    "doctor cache",
    "Inspect or clear runtime buffers",
    { "--limit": "value", "--clean": "flag", "--history": "flag", "--yes": "flag" },
    flags => ({
      command: "cache",
      action: flags.limit ? "limit" : flags.clean ? "clean" : "status",
      resetLimit: flags.limit === "default",
      limitMib: flags.limit && flags.limit !== "default" ? Number(flags.limit) : undefined,
      history: !!flags.history,
      yes: !!flags.yes,
    })
  ),
  command("requests", "Show bounded recent model requests", {
    ...read,
    "--active": "flag",
    "--failed": "flag",
    "--app": "value",
    "--source": "value",
    "--purpose": "purpose",
    "--limit": "integer",
  }),
  command("requests show <request>", "Show a retained request and its original diagnostic fields", read),
  command("requests tools", "Show observed tool-call metadata without arguments or outputs", { ...read, "--active": "flag" }),
  command("requests diagnose", "Capture one redacted upstream Messages error; expires after ten minutes", { ...read, ...confirm, "--source": "value", "--model": "value", "--cancel": "flag" }),
  command("compact status", "Show native and gateway compression observations without model calls", read),
  command("compact enable", "Enable bounded recovery using the current source and model; uses quota", { ...read, ...confirm }),
  command("compact disable", "Disable gateway compression fallback while keeping native compression", { ...read, ...confirm }),
  command("status", "Show service state; expand diagnostics explicitly", { ...read, "--details": "flag" }),
  command("usage", "Show all recorded usage or this service run", {
    ...read,
    "--scope": "scope",
    "--provider": "value",
    "--model": "value",
    "--purpose": "purpose",
    "--days": "value",
    "--from": "value",
    "--to": "value",
    "--time-zone": "value",
  }),
  command("update check", "Check a stable release without installing", read),
  command("update apply", "Request the WebUI's verified idle service update", { "--yes": "flag" }, flags => ({ command: "update-managed", yes: !!flags.yes })),
];

function pathMatch(pattern, values, partial = false) {
  if ((!partial && pattern.length !== values.length) || (partial && pattern.length < values.length))
    return null;
  const found = {};
  for (let index = 0; index < values.length; index++) {
    const token = pattern[index],
      value = values[index];
    if (token.startsWith("<")) {
      const key = token.slice(1, -1);
      if ((key === "source" && !isProviderId(value)) || (key === "app" && !Object.hasOwn(CLI_CLIENTS, value)))
        return null;
      found[key] = value;
    } else if (token !== value) return null;
  }
  return found;
}
function optionsFor(args, definition) {
  const values = {};
  for (let index = 0; index < args.length; index++) {
    const option = args[index],
      type = definition.options[option],
      key = option.replace(/^--/, "").replaceAll("-", "_");
    if (!type || Object.hasOwn(values, key)) throw new Error(`Unexpected or repeated option: ${option}`);
    if (type === "flag") {
      values[key] = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`Enter a value for ${option}`);
    if (type === "format" && !["table", "plain", "json"].includes(value))
      throw new Error("Format must be table, plain or json");
    if (type === "scope" && !["run", "all"].includes(value)) throw new Error("Scope must be run or all");
    if (type === "purpose" && !["conversation", "compaction", "diagnostic", "compatibility", "unknown"].includes(value)) throw new Error("Purpose must be conversation, compaction, diagnostic, compatibility or unknown");
    if (type === "integer" && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100))
      throw new Error("Limit must be an integer from 1 to 100");
    values[key] = type === "integer" ? Number(value) : value;
  }
  if (values.app && !Object.hasOwn(CLI_CLIENTS, values.app) && !(definition.path[0] === "requests" && values.app === "antigravity"))
    throw new Error("Choose codex, claude-app, claude-code or antigravity for requests");
  if (values.provider && !isProviderId(values.provider)) throw new Error("Enter a valid usage source ID");
  if (values.source && !isProviderId(values.source)) throw new Error("Enter a listed source ID");
  if (values.active && values.failed) throw new Error("Choose --active or --failed");
  if (values.apps !== undefined && !values.edit) throw new Error("--apps requires --edit");
  if (values.file && definition.path[0] === "app" && !values.edit) throw new Error("--file requires --edit");
  if (
    (values.active || values.failed || values.edit || values.preview) &&
    values.format === "json" &&
    values.edit
  )
    throw new Error("Interactive edits do not use JSON output");
  return values;
}
export function parseManagedCommand(args) {
  const root = args[0];
  const optionAt = args.findIndex(value => value.startsWith("--")),
    words = optionAt < 0 ? args : args.slice(0, optionAt);
  const candidates = MANAGED_COMMANDS.filter(item => pathMatch(item.path, words));
  const definition = candidates.sort(
    (a, b) =>
      a.path.filter(token => token.startsWith("<")).length -
      b.path.filter(token => token.startsWith("<")).length
  )[0];
  if (!definition) throw new Error(`Unknown command path: ${words.join(" ")}. Use ccdx ${root} --help`);
  const values = optionsFor(optionAt < 0 ? [] : args.slice(optionAt), definition),
    ids = pathMatch(definition.path, words);
  if (values.login && !/^[a-z\d_-]{1,39}$/i.test(values.login))
    throw new Error("Enter a GitHub account name");
  if (words.join(" ") === "source m365 account" && values.id && !/^[a-f0-9]{64}$/.test(values.id))
    throw new Error("Use an account ID from source m365 accounts");
  if (
    words.join(" ") === "doctor cache" &&
    ((values.limit && values.clean) || ((values.history || values.yes) && !values.clean))
  )
    throw new Error("Use --limit alone or --clean [--history] [--yes]");
  for (const key of ["limit", "decoded"])
    if (values[key] && values[key] !== "default" && !/^\d+$/.test(values[key]))
      throw new Error("Enter an integer MiB value or default");
  if (definition.dispatch) return { dispatch: definition.dispatch(values, ids) };
  return { command: "manage", group: root, path: words, ids, flags: values };
}

const extras = {
  source:
    "Status reads local/cached evidence. check/--refresh may contact the source; no inference.\nsource import --file FILE previews supplied metadata; --from cc-switch|magpie reads known local configuration on demand.\n--select N --apply saves one source using private key input; no client access is granted.\nSource access grants do not select client models. Disable previews affected clients.\nGitHub login and company-account selection are source-specific.\nChoose visible models and defaults with app <app> models --edit.",
  app: "Configured is not App adoption or process liveness. Unknown stays unknown.\nmodels shows the selected plan; Antigravity lists compatible Copilot models, selected levels and the saved default. Its --edit also sets or clears the default.\napp antigravity models --refresh reads the GitHub catalog without inference or changing saved choices.\nsource <id> models shows the upstream catalog.\nsetup/remove changes integration setup; pause/resume retains credentials.\nsync --preview shows the model/configuration plan, not a byte-level file diff.\nopen focuses an already-running app; check is read-only and sends no inference.\nrestart asks before a graceful reopen. No client program is force-restarted.",
  config:
    "Only service and terminal preferences are in scope. Browser appearance stays in WebUI.\nReset keeps accounts, keys, model plans and chats and stores a pre-reset backup.\nSaved and effective values can differ; restart requirements remain explicit.",
  requests:
    "Only retained records are available. Use requests tools to inspect observed tool metadata without model calls. Unknown clients are not guessed from an API route.\nApp filters: codex, claude-app, claude-code, antigravity.\n--failed filters failed model outcomes and request errors. Token-count and access notices stay in the unfiltered list.\nUsage records, HTTP calls and model outcomes are distinct counters.",
  status:
    "Default interactive status is brief; --details retains the complete diagnostic view.\nThe installed package version can differ from the running service.\nA listening gateway does not prove upstream model access.",
  usage:
    "Default usage includes all recorded usage. Filter it with --provider, --model, --purpose and --days 1..365|all, or --from/--to YYYY-MM-DD.\nPurpose: conversation, compaction, diagnostic, compatibility or unknown. Older records without a purpose remain unknown; every purpose stays in default totals.\nDates use --time-zone (UTC by default). Source-qualified models use 'source / model'.\n--scope run reads the running service and supports only --provider.\nGemini usage includes Antigravity Copilot and native Google responses. Missing upstream counts stay unknown; historical missing usage is not reconstructed.\nUsage records are not billed request counts. Cache hit is a token-reuse estimate.",
  doctor:
    "Default checks are read-only. Explicit online/compatibility checks and owned repairs have separate options.",
  update:
    "check does not install. Updates preserve npm policy. --allow-remote permits URL downloads for the entire dependency tree for this installation only.\nFinish tasks before changing the active installation; restart normally afterward.",
  service:
    "Manages a per-user macOS LaunchAgent so CCDX survives terminal closure (SIGHUP) and starts on login.\nOnly safe startup variables (CCDX_DAEMON, PATH, optional ADAPTER_HOST/ADAPTER_PORT) are written to the plist; credentials are never stored there.\nuninstall stops and removes only the LaunchAgent plist; saved settings, auth and logs are kept.",
};
export function managedCommandHelp(parts) {
  if (!MANAGED_COMMANDS.some(item => item.path[0] === parts[0])) return null;
  const entries = MANAGED_COMMANDS.filter(
    item =>
      pathMatch(item.path, parts, true) &&
      !(
        parts[0] === "source" &&
        ["github", "m365"].includes(parts[1]) &&
        ["edit", "remove"].includes(item.path.at(-1))
      )
  );
  if (!entries.length) throw new Error(`Unknown help path: ${parts.join(" ")}`);
  return (
    "Usage:\n" +
    entries
      .map(
        item =>
          `  ccdx ${item.path.map((token, index) => parts[index] || token).join(" ")}${Object.entries(
            item.options
          )
            .map(
              ([name, type]) =>
                ` [${name}${type === "flag" ? "" : type === "format" ? " table|plain|json" : " VALUE"}]`
            )
            .join("")}\n    ${item.description}`
      )
      .join("\n") +
    (extras[parts[0]] ? "\n\n" + extras[parts[0]] : "") +
    (parts.join(" ") === "doctor cache"
      ? "\nHistory cleanup requires confirmation or --yes. --history may break chat continuation."
      : "")
  );
}
export function rootCommandHelp() {
  return `Usage:\n  ccdx [start] [--show-request-id] [--no-browser] [--verbose] [--daemon]\n\nCommon:\n  status             Show service state; --details expands diagnostics\n  service            Manage background LaunchAgent service (macOS)\n  web                Open local management tools\n  requests           Show retained model requests and failures\n  usage              Show recorded token usage\n  compact            Inspect and control context compression\n  doctor             Check local setup; deeper checks are explicit\n\nManage:\n  source             Accounts, APIs, catalogs and client authorization\n  app                Client model plans, sync and app-specific features\n  config             Service and terminal preferences\n\nUpdate:\n  update check       Check without installing\n  update github|npm  Install; restart the service normally afterward\n  version            Show installed package version\n\nHelp:\n  ccdx <command> --help\n  ccdx help app codex prediction\n\nStart preserves owned client setup. Automatic Codex opening is off by default; enable it on the Codex page or with config set codex_auto_launch true.\nCLI output stays in English. Read-only commands do not start a service.`;
}
