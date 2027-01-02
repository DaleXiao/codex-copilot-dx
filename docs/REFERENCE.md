# CCDX reference

For installation and first use, start with the [README](../README.md). This reference covers operations and the limits that affect them. CI and prebuilt releases cover macOS ARM64 and Windows x64/ARM64. Intel Mac code and runtime paths remain available, without CI coverage or new prebuilt assets.

## Commands

`ccdx` is the only executable. Commands and help use one grammar. Use `ccdx help <path>` or append `--help`; old roots and flag aliases are not accepted. Existing saved settings remain readable.

| Group | Operations |
| --- | --- |
| `ccdx` / `ccdx start` | Start or reuse the foreground gateway |
| `ccdx web` | Open the Web UI, or start management without signing in |
| `ccdx status` | Show runtime and app configuration; `--details` expands diagnostics |
| `ccdx source import --file FILE [--select N --apply --key-stdin --yes]` | Preview API metadata; explicitly save one source without client grants |
| `ccdx source import --from cc-switch\|magpie` | Find local API configuration and preview it without saving |
| `ccdx source list` / `source add` | List sources or add an API |
| `ccdx source <id> status` | Read saved account and catalog evidence |
| `ccdx source <id> models [--refresh]` | Read cached models, or explicitly refresh the source |
| `ccdx source <id> check` | Check source access without inference |
| `ccdx source <id> access --edit` | Choose allowed apps |
| `ccdx source <id> limits [--max auto\|N] [--edit]` | Read automatic concurrency or set a ceiling |
| `ccdx source <id> enable` / `disable` | Change source access; disabling reviews affected apps |
| `ccdx source <id> edit` / `remove` | Edit an API, or remove a disabled, unbound API |
| `ccdx source github login` / `reauth` / `logout` | Manage the saved GitHub account |
| `ccdx source m365 accounts` / `account` | List local company accounts or select one |
| `ccdx app list` | Show client setup and observed activity |
| `ccdx app <id> status` | Read client configuration and scoped features |
| `ccdx app <id> models --edit` | Choose visible models and a default |
| `ccdx app <id> sync --preview` | Preview the model/configuration plan |
| `ccdx app <id> sync` | Write client settings owned by CCDX |
| `ccdx app <id> check` | Check the current desktop process and owned configuration without inference |
| `ccdx app <id> open` / `focus` / `restart` | Open or focus the desktop App; reopening requires confirmation |
| `ccdx app <id> enable` / `disable` | Change access without quitting the app |
| `ccdx app codex prediction …` | Native suggestion setup and diagnostics |
| `ccdx app codex image …` | Native image controls and model selection |
| `ccdx app codex review status` / `select` | Read or choose the review model |
| `ccdx config show [--effective]` | Read saved preferences and effective state |
| `ccdx config set <key> <value>` | Save a validated preference |
| `ccdx config privacy status` | Read model readiness, detection work, wait budget and latest reply failure |
| `ccdx config privacy enable` / `disable` / `remove` | Prepare protection, stop later checks, or delete its model |
| `ccdx config terminal` / `animation` | Choose terminal appearance |
| `ccdx config limits [--decoded MiB]` | Read or change the decoded request limit |
| `ccdx config reset --preview` / `restore` | Preview defaults or restore the pre-reset backup |
| `ccdx requests [--failed] [--active]` | Inspect retained requests |
| `ccdx requests show <request_id>` | Read one retained request |
| `ccdx requests tools [--active]` | Read observed tool-call metadata; no arguments or outputs |
| `ccdx usage [--scope all\|run] [--provider ID] [--model ID] [--purpose VALUE] [--days N\|all]` | Read filtered retained usage or current-run totals |
| `ccdx doctor [--online] [--compat] [--fix] [--json]` | Check local setup; optional access checks and repairs |
| `ccdx doctor config` / `network` / `report` | Read configuration, routing or a redacted local report |
| `ccdx doctor cache [--limit MiB\|default]` | Inspect runtime buffers or change their limit |
| `ccdx doctor cache --clean [--history] [--yes]` | Clear rebuildable data; history cleanup requires confirmation |
| `ccdx update check` / `update github` / `update npm` | Check or install an update |
| `ccdx version` | Show the installed package version |

Client IDs are `codex`, `claude-app` and `claude-code`. Source IDs are listed by `source list`. Read-only management commands support `--format table|plain|json`. They do not start an app or a gateway. Native image/suggestion status also reads local setup when the gateway is stopped; JSON includes the saved configuration flag and the same public details. Management operations need the running service; use `ccdx web` to start it without launching a client.

If Codex connection settings are interrupted during a write, the next sync checks the installed settings and reconciles CCDX's ownership record. Manual edits to the configuration stay in place.

The Codex, Claude App and Antigravity pages have a primary **Open app** action. A running App is focused, not launched again. **Reopen** requires confirmation and requests a normal exit; refusal, a changed process or multiple matching Apps stops the operation. Current desktop control covers macOS Codex, Claude App and Gemini/Antigravity, plus registered Codex and Claude installations and known Antigravity App payloads on Windows. Claude Code remains a terminal client.

On macOS, **Open app** can ask the system to open Codex when CCDX cannot confirm the installation or a native integration after an App update. The page identifies pending image or input-suggestion setup separately. If the existing Codex process already has the expected suggestion route, CCDX can bring it forward without restarting it. An App that opens without an integration can still use the main CCDX connection.

**Open Codex when CCDX starts** is off by default. It takes effect on the next service start. `CCDX_AUTO_LAUNCH` explicitly overrides the saved preference; `0` disables and `1` enables it. `ccdx config set codex_auto_launch true --yes` also enables it. Explicit image preparation and opening remain available with automatic opening disabled.

App checks read bounded integration fields, verified bundle/package identity, PID, start time and scoped loopback socket metadata. A live TCP connection alone never confirms adoption. CCDX correlates accepted existing catalog, control or inference traffic with the current process family. No synthetic model request, App restart, environment dump or binary modification is used. **Connection unconfirmed** includes inaccessible metadata or a quiet process; it does not mean a failed request. Confirmation covers only the observed local route, not every feature or model. Evidence expires after five minutes and resets after a process or relevant configuration change. Read-only checks never activate configuration. Explicit opening/sync retains field ownership and the saved automatic-sync choice.

`start` supports `--no-browser`, `--verbose` and `--show-request-id`. The normal TUI has one source summary and one app table. It labels the Web UI address directly. `Unchanged` means existing client settings were kept; `Configured` means the configuration write/check succeeded. Neither is proof that a client process has loaded that configuration. Warnings and sign-in instructions remain visible during startup. The final activity row reflects observed model work. Ctrl+C stops the foreground service.

For scripts, source access accepts `--apps codex,claude-app` with `--edit`; edits use confirmation or `--yes`. API/model edits accept `--file`. An API key uses the private prompt, `--key-stdin`, or an environment reference, never a command argument or metadata file. Source removal requires a disabled API with no client binding. Disabling an in-use source requires explicit replacement choices in scripts; `--yes` alone does not choose them.

An app model file contains `deployments: [{"source":"github","model":"<model-id>"}]`, with optional `default_model` and `auto_sync`. An explicit empty array clears the default and pauses access. A file without `deployments` is rejected. Unavailable saved selections remain visible until the user changes them.

Claude App deployments may also specify `reasoning_effort`, for example `{"source":"api_work","model":"reasoner","reasoning_effort":"xhigh"}`. Omit it to follow the App. A client can send an automatic level even without a visible selection; CCDX preserves that supplied value. The fallback applies only when the request omits the field. `app claude-app models --edit` and the TUI expose the source's declared choices for models needing CCDX control, and preserve existing defaults during other model edits. This preference belongs to that client's source/model binding, not to the source shared with Codex or Claude Code.

In **Codex → Auto review**, **Save review settings** keeps the selected model and thinking level across CCDX restarts. For a managed GitHub model plan, the page reads the saved Codex binding. This setting does not change the conversation model.
Choose **Follow conversation model** to use an observed model from the same Codex session, with the managed default as a fallback. CCDX fills in `low` when the request omitted its effort and the selected model declares support. A saved explicit review model stays pinned.

## Client setup and verification

Copilot-backed Claude routes accept inline text documents and text search results in Messages history, including in tool results. Compatible Copilot Responses models also accept inline base64 PDF documents. Use inline content for these document types. When changing source, completed tool turns can carry text search results along with the rest of the transferable history.

The app header distinguishes a detected installation, a running process and an observed gateway connection. An installed version identifies the build. Feature checks verify the local contract separately, and connection status requires accepted protocol traffic. A read-only check does not launch a client or send an inference request.

On macOS, CCDX recognizes applications in the system and user Applications directories. On Windows, it reads registered Codex and Claude packages, the standalone Claude installation, and the official Antigravity installation records. Claude Code detection follows PATH and reads known native or npm metadata without running the command. In a multiple-installation conflict, check which installation is active before reopening.

The Claude App can retain its native reasoning controls when the installed archive declares a compatible contract. CCDX checks the macOS bundle or registered Windows package and retains conservative feature settings when it cannot confirm the contract. Codex image and suggestion checks remain separate from basic routing.

## Antigravity in Gemini App

On first enablement, CCDX selects Carbon High if the GitHub catalog lists that level and GitHub access is enabled. Existing Antigravity selections take precedence.

The **Antigravity** page and `ccdx app antigravity status|models|enable|disable|open`
manage the macOS Antigravity App or Gemini App and the native Windows App launch path described below. Enable requires acceptance of this data
scope: Antigravity main answers follow the selected Google or Copilot model;
unbound summaries, searches and image generation use GitHub Copilot. A known conversation retains its confirmed source, model and reasoning level for compression. Ordinary Gemini chat
keeps its Google route. No OpenAI account or search fallback is used.

`app list` includes Antigravity before its first WebUI visit and uses observed state without waiting for native App
inspection. Use `app antigravity status` to check the signed installation explicitly.
The old `app gemini` commands remain available. Authorize Antigravity on the GitHub
Copilot source page, or with `source github access --edit --apps codex,antigravity --yes`.
Choose its exposed models on the Antigravity page or with
`app antigravity models --edit`. Each WebUI row represents one model. Compatible Gemini chat models come from the current GitHub catalog, rather than a fixed Carbon/Argon list. The Reasoning column lists advertised levels, including Hydrogen's `xhigh` when available. The model checkbox controls visibility. Save/Discard, refresh, navigation, pausing and an off/on toggle preserve an existing saved route subset. CLI model editing and model files remain available for fine-grained effort selection. Refresh on this page or run `app antigravity models --refresh` to read the upstream catalog through the existing GitHub refresh runtime. Refresh does not change saved choices, save drafts, restart clients or invoke inference; failed reads retain the last usable list.

The native catalog keeps a distinct routing alias for each level. Catalogs with a recognized native grouping contract display one Copilot model with its advertised levels in the App picker. Other catalogs keep the separate aliases visible. JSON model output retains the aliases for compatibility, with a `model` field identifying the actual model; the management status also includes `model_groups`. A model file accepts `{"models":["gemini-4-hydrogen"]}` to expose all of its advertised levels, or individual `ccdx-copilot-...-<effort>` aliases to choose a subset. Existing Carbon/Argon aliases remain valid. Models without declared reasoning levels use one plain alias.
In the **New chat default** column, choose **Set default** on a Copilot model row, or choose **Use app default** to clear the preference on save. The row action uses `medium` if selected, otherwise the first selected level. `app antigravity models --edit` can choose an exact level; a model file can add `"default_model"` with a selected base ID or route alias, or `null` to clear. The gateway changes only the agent-default field in a compatible catalog; it leaves requests, existing conversation bindings, ordinary Gemini chat and background tasks unchanged. An unavailable saved default does not silently pick another Copilot model. The page reports when the catalog still needs to be loaded. Use **Reopen** in the Antigravity page when it indicates settings need loading. CCDX never reopens the app automatically. An observed connection or fetched catalog does not prove the app adopted the new default.

On the **Antigravity** page, set **Copilot response-header timeout (s)** to 1–600 seconds and save, or leave it blank to use 180 seconds. An explicitly configured `CCDX_UPSTREAM_TIMEOUT_MS` supplies the default when the field is blank. The setting persists across restarts and applies when new Copilot generation requests send and wait for response headers. A wait already underway keeps its original deadline. When response headers arrive, the stream idle timer takes over. The same transition applies when the timeout uses its default. Set **Copilot stream idle timeout (s)** to 1–600 seconds and save, or leave it blank to use 300 seconds. Saving only timeouts takes effect on new Copilot requests immediately without syncing or reopening Antigravity; an explicit stream idle timeout applies to all Copilot models, including Neon. Queue, request-body, compaction, native Google, custom Gemini, Codex and Claude retain their own limits. If `CCDX_ANTIGRAVITY_COPILOT_TIMEOUT_MS` or `CCDX_STREAM_IDLE_TIMEOUT_MS` is set at startup, the corresponding field shows that value and disables editing.

To use a custom Gemini API in Antigravity, add an API that declares **Gemini**. Its Gemini address is the versioned model-list URL, for example `https://generativelanguage.googleapis.com/v1beta/models`. Save an API key separately, read the model list, and save the desired Gemini deployments. In **Antigravity → Custom Gemini source**, choose the source and save. Its models appear in the client catalog alongside the existing models. Generation, streaming, and token counts use the selected source's Gemini API and key. CCDX does not send the App's Google credentials or switch an existing conversation to a different source. Reopen Antigravity only if the page shows a catalog reload is needed.

The WebUI uses one authorization form for GitHub Copilot, Microsoft 365 and custom APIs. Source switches apply immediately. App-authorization and model checkboxes are drafts until **Save**; **Discard changes** restores the saved selection. Drafts survive refresh and navigation. Source authorization does not choose app models.

Pausing Antigravity Copilot access retains its saved model selection. Native Google model routes remain available; Copilot models, unbound summaries, searches and images use Copilot. Bound compression retains its source, model and advertised reasoning level. The connection indicator reports observed requests separately from enabled access, and connection activity includes discovery/control requests.

The page distinguishes enabled access from an observed client connection.

Compatible Gemini models and their declared reasoning levels appear when the Copilot account advertises them. Image-only models, incompatible interfaces and explicitly unavailable models are excluded. Google models and account controls are retained. The app default is retained unless an available preferred Copilot model can be published in a compatible agent catalog. Conversations keep their initial Google/Copilot source; start a
new conversation to change source. Unsupported PDF, audio and video inputs are refused
before Copilot dispatch. Text, inline images and native function tools are
converted to the advertised Copilot Chat interface; truncated streams report an
error rather than successful completion.

This Copilot selection does not restrict Antigravity's original Google model directory. Google wire IDs such as `gemini-3.8-flash-tiered` can therefore appear in usage without being CCDX-added model choices. The recorded provider distinguishes Google and GitHub Copilot; the ID alone does not establish a background task or a fallback. Known conversation compaction retains its recorded source and model, including after a gateway restart. CCDX retains bounded per-session routing metadata with hashed session and source identifiers. Unbound title and summary jobs prefer Carbon Low when available, then a compatible model on the authorized Copilot source. Existing owner records without model metadata retain the previous background fallback when the App supplies no usable alias.

`enable` saves CCDX settings and prepares its local source guard. `open --preview` shows the inspected application state without launching it.
`open` starts a closed, verified Antigravity App or Gemini App in `/Applications` or `~/Applications` on macOS with a process-local
Antigravity endpoint. An already running App is focused. Reopen requests a normal
exit after confirmation, through the same controller used by the page header. Existing gateway environment settings cause a
conflict instead of being overwritten. The Gemini bundle, Google credentials,
global proxy and certificates are untouched. Endpoint adoption remains
unconfirmed until an Antigravity request is observed.

On Windows, install the official **Antigravity App** for x64 or ARM64 from [Google](https://antigravity.google/download). CCDX compares the executable, Electron archive and language server with the corresponding official installer payload. A scheduled Windows workflow checks both installer signatures and fills recent gaps in the compatibility catalog. CCDX fetches the catalog through its configured npm downloader when it encounters a new build. It can reuse previously verified catalog entries offline after a restart. A new build may need to wait for verification and approved GitHub access. Modified builds stay unverified. Launch gives the local route only to the new process. Existing gateway overrides and selected WSL backends cause a route conflict. If an administrator gateway is enabled on macOS or Windows, CCDX reports a route conflict before launching or closing the app. Antigravity IDE and CLI have separate setup.

For native Antigravity App 2.35 or later in the 2.x series, Copilot variants of a supported model can occupy one menu row with the available thinking levels. CCDX also recognizes compatible grouping in Google's catalog. Existing effort aliases stay available for routing. `ccdx app antigravity status --format json` reports `activity.catalog_group_count` after the app retrieves its catalog.

To verify a selected model, compare `ccdx app antigravity status --format json` before and after one answer. In `activity`, `catalog` counts successful model catalog responses and `generation` counts generation requests that reached CCDX. `copilot_generation`, `custom_generation` and `google_generation` count upstream starts, including internal generation calls. They do not count successful answers. If only the catalog counter increases, check the client's error and sign-in mode. A Google Cloud session can resolve its model and call Vertex AI directly, outside the local endpoint. The model picker alone cannot verify routing through CCDX.

If CCDX returns an internal model identifier error, reopen the app from CCDX and reselect the model. CCDX requires a named model ID and rejects ambiguous picker identifiers before sending the request upstream.

When a conversation switches between GitHub Copilot and Google Gemini, CCDX protects its existing history. Reselect the original source and model in the same Antigravity conversation to continue. Start a new conversation if you want to use the other source.

A renewed Copilot credential can continue an existing Antigravity conversation when CCDX verifies the same GitHub account. When account verification arrives after a conversation starts, CCDX keeps previously observed identifiers and their tool receipts available to that verified account. Signed reasoning and tool evidence retain their existing verification rules.

Antigravity converts history after choosing the Copilot Chat route. Moving or omitting Gemini thought signatures, or splitting or merging a model reply, preserves the same normalized history. Native Gemini keeps its signature values with their original parts.

Google sign-in in the standalone App, CCDX gateway mode, and Antigravity in the Gemini App share the continuation records for the same verified GitHub account, Copilot model, and conversation. Issued calls and submitted results survive a CCDX restart. If automatic compaction arrives after the App has collected all results of an issued tool batch, CCDX preserves that batch for the next ordinary continuation. It can restore the results even if the App replaces its history with the checkpoint. The ordinary continuation submits the results once. If some results are still missing, the checkpoint stops before dispatch. An equivalent replay is blocked before dispatch.

If an already bound conversation predates its local tool records, sending a new message can continue in the same conversation from its remaining text. CCDX omits the unrecorded tool calls and results from that older history. The first recovery reply has tools disabled. Later turns can issue and verify new tool calls. If that reply is interrupted, Code Assist can continue in the same conversation when CCDX matches the recorded history and detects a new App user message. CCDX blocks automatic retries of that recovery. If CCDX asks for confirmation, run `ccdx app antigravity recover --id CODE` and send a new message in the original conversation. Conflicting or ambiguous recorded evidence still produces a verification error. App sync on its own does not transfer local CCDX tool records.

After canceling a turn or losing the stream, send a new message in the original Antigravity conversation. If CCDX can match its confirmed history, it keeps confirmed results and continues with tools disabled for the first reply. After downstream delivery of text, reasoning, tool calls, or a finish frame, CCDX blocks retries of the interrupted request to prevent duplicate work. If the error shows a recovery code, run `ccdx app antigravity recover --id CODE` with that code, confirm, then send a new message in the original conversation. If CCDX cannot match the history, start a new conversation. Eligible Copilot recoveries are available in Google sign-in mode as well as gateway mode. CCDX interrupts partial generation streams that fail before completion so Antigravity can distinguish them from completed replies.

`ccdx app antigravity recover` lists recovery codes for the active Copilot or custom Gemini source. After arming recovery, CCDX can verify a preserved suffix of compacted native history, including its original signatures. Older recovery records require the original history. A disconnect while waiting in the source queue releases the request. After dispatch, a matching retry can reconnect before tool or content delivery, using the same response format. Usage-only frames and empty output frames leave reconnect available. If Antigravity supplies a new conversation identifier on an authenticated reconnect, CCDX retains it with the original conversation.

When Antigravity omits tool IDs, CCDX can recover them from an exact call group for the same account, source and conversation. It can also rebuild a split historical group when the issued calls and recorded results match. In standalone gateway mode, CCDX delivers a batch with repeated tool names one call at a time and verifies each result before forwarding the original batch once. A new message can interrupt an unfinished serial or parallel batch. CCDX retains matched results and answers the new message with tools disabled for that reply. CCDX rejects changed recorded results and results from retired calls. For incomplete or ambiguous results, use the recovery code shown in the request error when available.

When identical tool arguments occur in separate turns without IDs, CCDX checks the recorded position and the complete preceding history to recover the issued call group. It can restore omitted earlier IDs when their complete tool groups and submitted results match the original records. Requests with the same verified receipt and following input share the replay guard even after the earlier history changes.

After compaction shortens a legacy conversation, CCDX can also locate a completed tool group using its retained tail checkpoint and submitted results. The recovered checkpoints must identify one consistent retained sequence, and the next input must follow the latest confirmed turn. If the bounded lookup cannot establish that sequence, CCDX stops the request locally.

If the source reuses a tool ID, the gateway gives each new call a distinct ID and saves the mapping with the verified call. A pending serial batch can survive history compression when CCDX matches a unique retained suffix and the issued tool receipt. For streaming responses the gateway sends headers as soon as the source accepts the stream. Request details show the time to upstream headers, first bytes, first content, and downstream delivery when recorded. The standalone Gemini gateway allows up to 250 ms for optional trailing usage after it delivers the terminal frame. A source refusal received during a disconnect remains available to a matching retry. Copilot also retains an upstream `Retry-After` on non-streaming requests.

When a standalone Copilot or custom Gemini stream fails after response headers and before completion, CCDX records the interruption and breaks the response so Antigravity can surface the failure. For a Copilot stream that resets after upstream headers and before delivery of text, reasoning, tool calls, or a finish frame, CCDX permits up to two retries by default. Usage-only frames do not consume the delivery boundary. Copilot may already have processed or billed the original request. After the retry budget is exhausted, send a new message in the same conversation to recover from confirmed progress.

### Standalone App without a Google sign-in

Select a Copilot model and its effort, or a custom Gemini source, in CCDX. In the standalone Antigravity App, sign out of Google and quit the App. On the CCDX Antigravity page, choose **CCDX gateway** from the arrow beside **Open app**. CCDX remembers the successful choice. To switch, choose **Google sign-in** from the same menu. The main button focuses a running App. Changing the mode while the App is running asks for confirmation before reopening. Identified custom Gemini token counts check the existing conversation source. Dispatch of the first generation establishes the source for a new conversation.

After changing available models, the new-chat default, or the custom Gemini source in the WebUI, click **Save**, then **Sync settings**. The App continues to receive the previous catalog until you sync. Use the App header to reopen it if CCDX reports that its picker still needs to reload.

If the Google catalog has no free stable identifiers for some CCDX-added models, the dashboard shows how many are missing from the picker. Google models and CCDX models with valid identifiers remain available.

If an existing Gemini conversation still shows a model selected from an older CCDX catalog after an upgrade, reselect the model in that conversation. The WebUI default applies to new conversations. For an existing Copilot conversation, a request for the same model family without an explicit reasoning level keeps the last confirmed level. If that level is unavailable, choose an available level in the conversation.

Switching between available GitHub Copilot models within an existing Copilot conversation works directly without WebUI approval. CCDX keeps conversation and tool-history verification intact across Copilot models, attaches `reasoning_opaque` only for turns matching the active upstream model, and still blocks switching to a different source or account (`409`).

In standalone gateway mode, a retry can take over the original request while it waits for upstream headers, up to the original request deadline. If headers arrive while the App is disconnected, CCDX gives the App a bounded window to collect the response. A reply that could not be delivered is reported separately from a header timeout. CCDX treats transport metadata changes as part of the retry. A change to generation settings keeps the original request alive. A verified new message can interrupt a detached request and continue from confirmed progress.

A request rejected or canceled in the local source queue can be retried after the queue frees. An upstream 429 with a valid `Retry-After` stays available for this turn through its original limit, even across a CCDX restart. CCDX reports the remaining delay. A request that may have reached the source can require a new message in the same conversation for safe recovery.

Request details separate upstream headers, body bytes, the first text or tool argument, and the first usable content sent to the App. Empty events and thinking do not count as usable output. The current service keeps a small set of slow requests and failures for `ccdx requests show` after the recent request list rolls over. A retry can carry the original request ID.

From a terminal, use:

```sh
ccdx app antigravity gateway-open
ccdx app antigravity gateway-open --protocol openai
```

On macOS and Windows, the gateway launches the verified standalone App in its official Enterprise Gateway mode. The newer native picker reads model names and groups reasoning levels. CCDX keeps the default model and whole groups within the picker limit, and the WebUI reports omitted entries. Older builds can still use the explicit ID list. Check the response and its provider in **Requests**. In `ccdx app antigravity status --format json`, `enterprise_gateway_running` reports a listening gateway and `catalog_reload` reports each mode. Under `activity`, `gateway_generation` counts authenticated requests, `gateway_tool_batches` counts serial batches issued, `gateway_tool_steps` counts locally served steps, and `gateway_tool_idless_batches` counts submitted batches with every result ID missing. [Google gateway documentation](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)

The App authenticates to a loopback HTTPS listener with a key scoped to that launch. CCDX uses its existing credentials for the selected model source. Google Cloud seat usage applies in the Google sign-in mode. Existing administrator gateways take precedence and CCDX reports a route conflict. To return to ordinary Google sign-in, quit the App, run `ccdx app antigravity open --standalone` and sign in. The Gemini App on macOS continues to use its regular Google sign-in.

In the Antigravity menu, **CCDX Chat gateway** (`--protocol openai`) is recommended for Copilot-only sessions: it speaks Chat Completions directly with the selected Copilot models without Gemini-to-Chat protocol translation or serial tool-batch splitting. The regular **CCDX gateway** uses the Gemini protocol and also supports configured custom native Gemini sources. Both modes verify tool call IDs and results. A Chat continuation can reuse a recorded scope when its history, calls or checkpoint establish that scope for the same Copilot account, including across Copilot model switches. Unknown tool history prompts a fresh conversation or verified recovery before dispatch.

`disable` removes Copilot model access and refuses later Copilot/background
requests without sending them to Google. Quit and reopen Gemini through CCDX
after disabling to restore its native endpoint. This integration is separate
from the Codex/Claude source bindings and is off by default. Native-engine
replay alone does not establish parent-App adoption; observe actual original-App
requests and check ordinary Gemini chat when accepting a new App version.

## Context observations

**Usage → Context** shows reported input, declared model windows, cache reuse and observed gateway compactions from this process. It leaves missing values unknown. Input share is reported input divided by the declared window; it is not a measurement of every item currently held by the client. Reused input still occupies context.

Messages observes the selected model's effective capability snapshot after alias resolution. Legacy connections use cached catalog metadata when no snapshot is supplied. Missing or invalid windows remain unknown; no size is inferred from model names. Existing provider-applied capability observations keep their priority. This adds neither catalog refresh nor inference calls, and does not change request bodies, replies or token-count probes.

Only explicit, bounded session IDs can link requests. Local display identifiers replace native IDs and titles; account/profile, app, source, model and declared subagent identities remain separate. Unidentified requests appear individually. Concurrent observations are points rather than a connected conversation curve. Compaction records cover observed Responses compact calls and explicitly classified Claude/Antigravity compression tasks, and their elapsed time includes the whole gateway request. No before/after size is invented from summary output tokens.

Each protocol observer retains at most 64 series of 64 request points and 16 compaction records, plus 20 unidentified requests. These numeric observations are memory-only and reset on restart. The page reads them on demand and after observed request completion through the existing dashboard refresh controller; ordinary status payloads do not include them. There is no prompt storage, text tokenization, transcript scan, extra provider request, content breakdown or compression control.

## Observed tool calls

**Requests → Tool and agent activity** offers Gear clock, Vinyl turntable, Production line, Assembly line, Dual-lane sorter, Gantry transfer, Articulated robot arm, Warehouse pallet robots, Delivery rider, Wheel loader, Robot typing, F1 pit stop and Siege tank. Warehouse robots follow right-angle aisles and reserved intersection slots. The delivery rider banks through a lit bend and accelerates out of it. The wheel loader scoops coal and fills the next truck as the lane clears. Gear clock is the default for new browsers and replaces unsupported preferences. The vinyl turntable starts, tracks the spiral groove, and returns its tonearm to rest. Choose **Random** to shuffle the available styles at the start of observed activity. Random gives longer scenes time to show their main action and stays on the last style until the next activity. **No animation** collapses the panel by default. You can reopen it to see call status. The setting is per browser. The display follows observed request and tool activity. Motion stops on completion, failure, cancellation, stale evidence, hidden views or reduced-motion settings. Robot typing and F1 pit stop blend into the current theme. The F1 car keeps its red body and wings in every theme. Both styles load a transparent still on selection and play video during visible activity. Browsers without video compositing use the still. The pictures show activity and do not measure progress. Expand Call details for the full list. Recent requests show total time next to the timestamp, with details below each request.

**Requests** shows recent first-output latency by app and source for approximately the last hour. It reports separate times for the wait through upstream headers and the wait from headers to usable output, with sample counts. The window resets when CCDX restarts. Protected request details count distinct restored placeholders and distinct placeholders whose mappings were unavailable.

On the Antigravity page, the top **Refresh** reads local setup and activity. **Refresh models** fetches the upstream catalog. Returning to the page retains unsaved selections and the last focused model control while status refreshes.

Calls are correlated using their IDs and the existing app/profile/session scope. A model emitting a tool call does not prove that the client executed it. Only a matching returned result ends the wait; ambiguous name-only Gemini results stay unconfirmed. Without a reliable session, completed requests show unconfirmed tool state. After 90 seconds without observable tool or response activity, the UI pauses and shows that fresh status is needed. Late results can update retained unconfirmed observations for another five minutes. These display deadlines never cancel tools or change source timeouts.

The service retains at most 128 metadata observations per protocol observer, shows at most 32, and captures at most 32 calls per request. Finished observations remain for 15 seconds. It keeps safe tool names and local display IDs in memory, not arguments, outputs or raw conversation/call IDs. Input correlation checks a bounded recent suffix rather than scanning a transcript. It adds no provider calls, tokenization, activity connections or polling. `ccdx requests tools --format json` and the TUI Requests menu expose the same tool observations; `--active` selects preparing/waiting calls. `ccdx requests --active` reads active model requests. The motion choice is a browser preference. Restarting clears these diagnostic observations.

## Sources and client access

A fresh Codex configuration prefers GPT-6.2 Sol High when the selected GitHub catalog supports High. Existing Codex configuration keeps its saved model and reasoning effort.

When Claude App encrypts a CCDX-owned gateway key, synchronization keeps the encrypted value and can still update owned model fields. The expected local key must match CCDX's ownership record; foreign profiles, addresses, rotated keys and user edits are not adopted. The sync result can report that the key was kept encrypted without claiming verified access. No system keystore decryption or extra permission is used.

Clicking the Web UI logo plays one brief rotation and keeps its Overview navigation. System reduced-motion preferences disable this effect. The header uses a link icon for the local connection; the request-flow total uses a circled ellipsis for active requests.

Upgrades retain saved account bindings, source IDs, key references, model choices/defaults and capability overrides. Native account stores keep their existing owner; bookkeeping does not request another login. Unchanged client settings need no repeat save or synchronization. Explicit user changes and ordinary credential renewal keep their current behavior.

Sources own accounts, API addresses, keys and model capabilities. The model directory lists protocol-compatible apps; local grants and exclusion details separately show whether an app may currently use a model. Apps own visible models and defaults. Allowing an app to use a source does not select all its models. Selecting no models pauses managed Codex/Claude conversation routing. Antigravity’s Copilot switch also controls its background requests. Settings owns service preferences and appearance, not model routing. An unchanged graph save keeps the file bytes and modification time; explicit sync, refresh and credential actions still run. Existing v1 configuration is backed up byte-for-byte before its first v2 write; reads do not migrate files.

In the Web UI, **Model sources → Add API** saves the source and immediately reads its catalog. A failed read keeps the saved source and editor. Select supported models and their declared interfaces before assigning them to apps. Table details expand downward without shifting their controls or redistributing columns, including request metadata and check results. API-editor capability details open below their model row; manual overrides are separate from reported metadata.

Codex prefers native Responses when the selected API model declares both interfaces. A model that declares only Chat Completions uses the Responses bridge for text and supported function tools, including non-streaming requests. An explicit lack of hosted web search support removes optional search for that model and interface. A request that requires hosted search receives a local capability error. The Chat bridge keeps verified parallel tool results together when an image resize notice falls between them.

Manual APIs require HTTPS. Codex requires Responses; Claude requires Messages. CCDX does not invent an interface, token-count result, reasoning level or web-search capability absent from the source declaration. Returned maker/name metadata is displayed separately from the source name. Model IDs are not used to guess a maker.

A running request stays with its original source, credential revision and capabilities. Refreshing a catalog does not select models or change defaults. Failed reads keep last-good data with failure evidence; they do not trigger inference, re-login or source switching. Normal API refresh uses a 30-minute cache and a one-minute minimum interval after explicit reads or failures.

Within one source/account, repeated upstream model IDs keep their first position and existing values; later entries fill missing metadata. Explicit false values and empty capability arrays remain authoritative. Live catalogs, compatible old caches and public model details use this normalization. Source and account boundaries stay separate, and duplicate deployments in user configuration remain invalid. Existing source-model CLI/TUI commands read the same normalized catalogs.

Codex selections containing only GitHub models keep native OpenAI mode and readable names. Other selections use the client's private local gateway credential. Paused access is rejected before credential validation. CCDX does not write or clear native ChatGPT sign-in data. When models are missing after a client update, check the selected models and run `ccdx doctor`; fully quit and reopen the app before changing credentials.

Old conversations keep their recorded provider identity. Codex 0.166 requires the currently selected provider to match that identity; a per-resume override does not bypass this check. Continue a legacy custom-provider chat with its original provider selected. CCDX retains the inactive, unchanged legacy provider table and does not silently rewrite chat metadata or switch the global native default back to a custom provider.

Claude App and Claude Code use separate keys on `http://127.0.0.1:2026/anthropic`. Compatibility aliases are internal; visible model names follow source metadata. Client synchronization respects manual/managed fields and records ownership for restoration. Already-running clients may need a normal restart.

To use MAI in Claude App, allow Claude App under **Model sources → GitHub Copilot → App access**. CCDX discovers eligible MAI models from the account's Copilot catalog when it advertises an HTTP Responses endpoint and identifies the model as MAI by ID, family, or name. Legacy `avocet` listings are also recognized. New entries appear among the available models after catalog refresh. Select one under Claude App's model settings in CCDX to add it to the saved models the App can use. Compatible Claude App versions show the reasoning levels declared by the model. CCDX forwards the selected level as `reasoning.effort` and lets Copilot choose the default when the App omits a selection. The bridge supports inline images, streamed client tool calls and image results. Tool calls and encrypted reasoning state travel in Messages history for continuation on the same Copilot model. Hosted image generation and exact token counting are unavailable on this route.

If Copilot's catalog replaces a model ID, select the newly listed model in CCDX. Previously selected GitHub models that are missing from the catalog can stay saved as unavailable. If the missing model was the default, choose an available default to save the plan. Old model IDs retain their identity in existing conversations.

Claude App can continue an existing conversation on another selected, authorized source when complete Messages history is available. Unfinished tool turns, unavailable attachments and company-account isolation are checked before transfer. Opaque signed or compacted history is not transferable between services. Codex and Claude Code keep their existing continuation rules. A 409 is a history/isolation conflict; it does not by itself mean the selected model is unavailable.

Model details show exclusion reasons only when applicable: app/source disabled, source access not granted, missing interface, source restriction, missing catalog entry or no selection. These are configuration/catalog facts, not an online capability test. Expected local GET/HEAD discovery replies are listed separately under Requests → Service probes. Raw HTTP counters remain unchanged; unknown paths, security denials and actual call failures remain inspectable.

## Claude capability adaptation

When a Messages client selects Anthropic API version `2026-10-21`, CCDX reports an invalid request if generation or token counting includes `temperature`, `top_p`, or `top_k`. Remove the indicated parameter. Requests using the older version keep their existing behavior.

On macOS, CCDX reads bounded declarations and their consumers from the installed Claude App. It checks model-list fields, behavior hints, native effort options and maximum-effort handling. Installation changes trigger a coalesced background recheck; the existing refresh cadence also covers missed file events. No application code is executed during inspection and no per-request application scan runs.

Verified newer contracts keep stable source-qualified model IDs. Both the native profile and `/v1/models` publish the same behavior hint and maximum effort. Legacy conversation IDs remain accepted. Model order, 1M preferences, manual settings and the existing automatic-sync choice retain their ownership protection. Shared capability maps merge unchanged managed entries and preserve manual entries. A changed native configuration requires a normal Claude restart; CCDX does not interrupt running conversations.

Capability declarations, successful synchronization and an observed outgoing effort are separate facts. `ccdx app claude-app status --details`, sync preview and retained request details expose these facts. A missing effort on one request is not proof of missing support. An unverified contract preserves affected existing settings. A non-contiguous set such as low/high/max stays declared and is reported as limited when the native picker cannot express it exactly; CCDX does not invent an intermediate level or silently remap the selection.

CCDX renders the complete declared set independently of the native menu. When the current verified App contract can express the exact set, the existing native presentation stays in use. Otherwise, the Reasoning cell provides a native-styled CCDX selector, such as `low / high / xhigh`, without adding a missing `medium` or creating model variants. An unknown App contract can still use this CCDX-side control when source capabilities are known. Refresh and navigation keep the draft; Save and Discard use the existing form.

A saved fallback is applied as Messages `output_config.effort` only when the App omits that field. Effort and thinking mode stay separate; the gateway does not enable, disable or rewrite `thinking`. Explicit App values are retained and pass through the existing capability validation; unsupported values are never mapped to nearby levels. Existing output-format fields, model IDs, history and tool permissions are preserved. Count-token requests and other clients do not receive the fallback. If the source stops advertising the saved level, the value remains visible as unavailable and generation needing that default fails with `ccdx_client_effort_unavailable` until it is corrected or cleared. Native configuration synchronization remains independent of this request preference; changing the preference does not add native model metadata or require an App restart for the parameter itself.

Claude App's native one-token health checks share an identical request while it is in flight and can reuse a successful result for 250 milliseconds. The scope includes the effective endpoint, credential, headers and body. A reused check has zero outbound attempts of its own and does not record usage a second time. Failed responses do not enter the reuse window. Ordinary messages, token counts and other clients retain their usual behavior.

## API import and request validation

**Model sources → Import** and `ccdx source import --file FILE` preview explicitly supplied JSON. Supported shapes are CCDX API metadata/connection exports, CC Switch Claude provider JSON (`settingsConfig.env`), and Magpie `providers.json` with native API bases. Cached deployment evidence, foreign route aliases, account rotation, commands and tool permissions are not adopted. Credential values are not copied; use a private key input or `key_env` when saving. Client access remains a separate explicit choice.

Choose **CC Switch** or **Magpie** under Import to find their local API configuration. The CLI/TUI equivalent is `source import --from cc-switch` or `--from magpie`; do not combine `--from` with `--file`. This works without starting a gateway. Applying one reviewed draft still uses `--select N --apply --key-stdin --yes` and requires the running service. Foreign keys and permissions are never copied.

CC Switch discovery uses its `app_paths.json` directory override when present, then its default `~/.cc-switch/cc-switch.db` (including the known Windows legacy-home fallback). It reads Claude Code/Desktop API declarations and explicitly declared Codex Chat/Responses providers. Discovery skips Gemini-native, ambiguous and invalid configurations. Discovery and file previews both skip managed-account and OAuth-backed entries, following [ClaudeMom's managed-account check](https://github.com/BigPizzaV3/ClaudeMom/commit/fe289bc6dd5e173a07ef38ab55d2f9edd1d71f45).

Magpie reads `providers.json` under an absolute `XDG_CONFIG_HOME/magpie`, or `~/.config/magpie`; portable/custom exports can use the existing file import. Only native API bases are adopted; local proxy addresses remain subject to the existing HTTPS validation.

Discovery runs only after an explicit action, in a short separate process. It does not scan the disk, execute foreign commands, copy credential databases, refresh model catalogs or change the other tool. Missing, busy, damaged and unknown stores keep file import available. A live SQLite WAL is read through the normal read-only connection; an orphaned WAL is left for its owning tool to recover. Reads examine at most 64 candidate records and show up to 16 valid drafts. Same-name and same-address warnings require review; matching addresses never imply matching accounts. Select **Review draft**, enter the key privately and save before granting client access or selecting models.

The preview reports existing source names/addresses and fields requiring review. **Review draft** opens the existing API editor. The CLI can save one reviewed draft with `--select N --apply --key-stdin --yes`; this grants no app access. Unsupported shapes and mixed-origin endpoints fail validation without writes.

Model details can declare `max_tool_definitions` and `supported_parameters`. Catalog parameter lists apply only to their explicitly named protocol. Source input, output and context limits remain separate. Known unsupported parameters, invalid positive-integer output limits and excessive tool definitions fail before dispatch. Unknown metadata remains unknown; CCDX does not guess limits from a model name or remove requested tools.

Model settings for Codex, Claude and Antigravity use the source's effective prompt capacity when it is known. A separate input limit can lower that capacity below the total context window. Antigravity model details in the WebUI show the declared total context window.

HTTP failures retain a safe technical category, parameter path, reported numeric maximum, source, model, protocol and request ID when available. Unknown vendor explanations remain unknown. Default diagnostics do not copy vendor prose or prompts. HTTP 400 may be a parameter or context rejection; a count-endpoint 404 describes token counting separately.

For an explicit one-shot Messages HTTP 400 or 422 investigation, run `ccdx requests diagnose --source ID --model ID --yes` on the running service. It captures the first matching Messages HTTP 400/422 within ten minutes, including a failure recovered by an existing compatibility retry. It retains at most 512 characters of redacted technical explanation in process memory; an explanation can still contain an unlabelled request fragment. No request body is saved and no model call is made. Read the result with `ccdx requests diagnose --format json`; clear or cancel it with `ccdx requests diagnose --cancel --yes`. Restarting clears the capture. A missing, oversized or slow error body produces `unavailable`; successful requests and other sources/models do not consume it. This diagnoses the rejection and does not change request parameters or prove the original problem is fixed.

Two confirmed connection failures or temporary 502/503/504 replies trigger a short cooldown for that source interface. The default delay is five seconds; a reported Retry-After can extend it to at most thirty seconds. One later real request checks recovery. Parameter/auth errors, missing token-count endpoints and client cancellation do not trigger it. Other sources and interfaces continue independently. There is no background paid probe or automatic model/account switch.

New requests accept the explicit local `X-CCDX-Purpose` value `conversation`, `compaction`, `diagnostic` or `compatibility`; untagged requests are conversations. `doctor --compat` tags its checks as compatibility traffic. Usage and Requests support purpose filters; all purposes remain in default totals. Older usage without a tag stays `unknown` and is not inferred from model names or removed.

## Unified context compression

`ccdx compact status` reads the running service's native and gateway observations without sending a model request. `ccdx compact enable|disable --yes` controls automatic gateway fallback; existing source-native compression stays available. The same preference is in **Settings → Context compression** and `ccdx config set context_compaction_enabled true|false --yes`.

Applications retain their native compression triggers. Codex uses `/v1/responses/compact` or its terminal `compaction_trigger` on Responses. Claude uses its explicit `x-claude-code-request-class: compaction` hint. Antigravity uses Gemini `summarization` and `checkpoint` request types or the Chat gateway's separate summary instruction outside the authored user message. Claude synchronization enables its supported native gateway hint headers through owned settings. Running clients may need a normal reopen to adopt that environment setting.

Codex also reduces large Responses uploads by optimizing screenshots and managing materialized history. That path is specific to the Responses contract. Claude and Antigravity use the shared summary recovery described here; they do not have their tool results or signed state stripped by Codex's upload optimization.

Native compression is tried first. A missing Responses compact operation, a confirmed Codex input-item rejection or a confirmed source input-length rejection can enter bounded plain-text recovery using the same authorized source, model and reasoning controls. Explicit authentication, quota, content-policy and unrelated parameter failures stay on the original error path. An explicit credential rejection in an HTTP 404 stays on that path even when the response also reports an endpoint problem. Actual unsupported-endpoint observations are scoped to the source connection and model and expire after one minute. A source-reported limit bounds a stale larger declaration. Recovery is sized against the prompt limit and the total context room after reserving output tokens, when those limits are known. No paid discovery probes run.

Recovery preserves human messages, system instructions, tool declarations, signed/opaque state, and unfinished tool pairs. Only completed eligible historical assistant/tool records are summarized. Up to four UTF-8-sized segments and one merge job are allowed, followed by at most one retry of the original Messages/Chat/Gemini compression request. Segment sizing is a byte-based work bound, not a claimed exact token count. Recovery has a five-minute deadline and at most two concurrent gateway recoveries. An unknown window, protected-only history, oversized workload, incomplete summary or repeated rejection fails explicitly while keeping the original conversation. There is no recursive recovery or automatic source/account/model switch. Gateway recovery handles pre-output HTTP rejections; an already-started source stream is never replayed.

Codex gateway summaries use authenticated local compression states. Only CCDX expands its own states after local authorization; vendor states stay opaque and retain their connection ownership. Source-native states carrying private placeholders preserve the required restoration map in an authenticated gateway envelope. Maps are never sent upstream or stored as plaintext files. Gateway-owned states require CCDX 1.4 or later; keep the complete local transcript before any downgrade, since older gateways cannot directly expand this versioned state. Imported maps retain the existing mapping limits and are released with their request. A changed client identity or connection cannot silently reuse the state.

Antigravity compression follows its last successfully confirmed conversation source and model, in request order. Locally rejected requests and failed streams leave the confirmed model in place. Hashed source ownership also survives a service restart. When attribution is unavailable, the already-authorized background policy is retained; the gateway does not infer a Google route from a default background model name. Other title, search and image behavior is unchanged. The native Google route retains its existing privacy policy; Copilot compression stays inside the existing masking session.

Internal summary jobs record returned usage separately with purpose `compaction`, including reported partial usage before failure. The Codex aggregate response is not logged a second time. Missing counts remain unknown and genuine zero cache counts stay zero. `ccdx usage --purpose compaction` and the WebUI purpose filter show this work; every purpose remains in default totals. Observed native Claude/Antigravity compression tasks also appear in context observations when explicit session metadata is available. Summary output length is not presented as a verified post-compression context size.

## Microsoft 365

Supported company environments discover local accounts at startup. Access depends on the account, tenant, device policy and service entitlement. Optional failure does not block another source.

Choose consuming apps under **Model sources → Microsoft 365 → Allowed apps**. Read the company catalog with `ccdx source m365 models --refresh`; this sends no inference. Use `source m365 accounts` to list accounts or `source m365 account` to choose one. Existing explicit account selection takes priority, followed by an exact Windows work-account match or the single available company account. Account changes require a new conversation.

Catalog diagnostics distinguish local cached data from an online response and expose check time, service origin, HTTP status, last success and service request ID when available. Model counts can differ across environments. A 403 alone does not prove a stale cache, an expired account or a changed endpoint. Do not repeatedly sign in or probe inference to diagnose catalog failures.

## Checks and troubleshooting

- **Saved account, access denied:** use source status/check to distinguish the saved credential from current access. `source github reauth` replaces sign-in only after a successful new login. Other apps' credentials are read-only.
- **No client models:** inspect allowed sources, selected models and unavailable selections. An empty selection means paused access, not missing credentials.
- **Configuration unchanged:** CCDX kept existing settings. Preview the intended plan before syncing; do not overwrite managed settings to force success.
- **Request failure:** use Requests or `ccdx requests --failed`. HTTP status and model outcome are separate. An HTTP 200 response can still report a stream failure. Token-count and access notices are visible in the unfiltered request list.
- **Request evidence:** use `ccdx requests show ID --format json` while the request is retained. The local request ID, outbound client ID and upstream request ID identify different stages. **Recent request issues → Failures over 24 hours** groups available failure metadata by hour, app, model and phase. `ccdx status --details --format json` includes the same bounded summary under `http_errors.history`.
- **Token counting unavailable:** an observed API count-endpoint 404 is cached briefly per model/header scope. Inference and token counting are separate capabilities; no synthetic count is returned.
- **Local checks:** `doctor` is read-only by default. `--online` checks access; `--compat` sends minimal inference and consumes usage. `--fix` backs up owned configuration and performs bounded repairs. It does not enable optional features, change company policy or force-restart apps. Partial repairs exit 1.
- **App updates:** after the service is ready, CCDX observes installed App versions in the background. Checks & repairs shows the result; `ccdx doctor` can inspect it locally. On macOS this includes Antigravity (the original Gemini App) and uses known App bundle metadata and, when available, the bundled Codex CLI version. On Windows the registered Codex package and detected Antigravity App version are inspected; Claude App remains unknown if reliable metadata is unavailable. The running process may still be an older build, and a version observation does not verify images, predictions, model access or protocol compatibility. Claude capability synchronization uses the installed macOS App contract described below. An installed version alone does not establish native adoption. The compact local version record contains only App versions, builds and observation times, not credentials or conversation data. It is refreshed on startup, local checks and the existing model-refresh cadence; a reused service receives a nonblocking refresh notification.
- **Cache cleanup:** adding `--history` can break the next continuation. It does not delete client transcripts or generated images.

Request inspection covers bounded retained records, not a full conversation archive. Unidentified clients stay unidentified. Routine diagnostics omit secrets, prompts and error bodies. Explicit error excerpts use bounded, redacted collection. The usage JSON `requests` field counts recorded usage rows, not HTTP calls. Usage is returned token metadata; cache hit is reused input divided by input from records with valid counts for both. Unknown/invalid records remain in token totals but are excluded from both sides of the rate, with partial coverage indicated. It is not a request-based cache rate or a billing receipt.

Antigravity Copilot answers/background summaries and native Google generation record returned Gemini token usage for JSON and streaming responses. Each request records its latest reported fields once, including usage received before failure or cancellation. Missing upstream token/cache counts remain unknown; a real zero cache count stays zero. This starts with 1.3.26; previously unrecorded usage cannot be recovered from the ledger. Ordinary Gemini chat remains outside the Antigravity bridge.

Native records use source `google`; Copilot records use `github`. Google output includes reported candidate and thought tokens, with thought tokens also identified separately. Reported tool-use prompt tokens are included in input; cached tokens remain a subset of input. The original Google response bytes, status and backpressure remain unchanged. Observation uses the existing SSE buffer limit per event or non-streaming response; oversized/unreadable metadata is marked unavailable and the response continues normally. Only numeric usage and routing metadata are retained.

Requests and usage share the CCDX request ID; an upstream response ID is separate. Request details show the original model when it differs from the actual model, and distinguish reported, partial, missing and unreadable usage metadata. Requests waiting for body parsing show “Model pending” and “Source pending”; queue, input processing, upstream wait and response delivery have separate states. The CLI exposes the same retained metadata with `ccdx requests show ID --format json`; `ccdx requests --app antigravity` filters the native integration.

Usage source, model, purpose and time controls apply to the entire token-usage page. Select a day or an inclusive date range in the calendar to filter totals, model rows and charts in the displayed time zone. **Clear date** restores the previous period. Chart type, language and theme changes stay local. Date charts keep at most 365 daily points and combine earlier valid records into an Earlier records bucket. Invalid or future timestamps remain in all-history totals. Date filters exclude them and show the exclusion count. The model selector keeps up to 100 choices. Date range details show the first eight model rows and an expandable Other total from the same data.

CLI and TUI subcommands share the same source/model/calendar semantics:

```sh
ccdx usage --provider google --days 7
ccdx usage --purpose diagnostic
ccdx usage --model 'github / gemini-4-carbon' --from 2026-11-01 --to 2026-11-13 --time-zone Asia/Shanghai
ccdx usage --scope run --provider google
ccdx requests --app antigravity --active
```

`--days` accepts 1–365 or `all` (the default). Explicit inclusive `--from`/`--to` dates use YYYY-MM-DD and cannot be combined with a numeric `--days`. Dates use UTC by default; `--time-zone` chooses another IANA zone. An unqualified model includes matching models across sources; `source / model` narrows it to one source. Current-run totals support only the provider filter; model/date filters use retained history. The service TUI includes returned Google usage in its existing current-run totals without scanning the ledger.

For an identified conversation, hovering a point in the input-history chart shows that request's available cache-reuse ratio. Missing or invalid counts remain unknown; the bounded in-memory history and retained usage do not change.

## Shared source concurrency

In **Settings → Advanced: request limits**, **Decoded request limit** sets the inbound uncompressed/decoded request ceiling (128–512 MiB, default 128 MiB) across Codex, Antigravity and native Gemini (compressed requests still honor the 64 MiB compressed cap unless `CCDX_MAX_BODY_BYTES` or Codex's compressed request limit is set), **Shared request-body limit** sets the shared gateway reservation to 32–128 MiB (default 32 MiB; both apply at the next CCDX start), and **Copilot outbound request limit** sets the forwarded Copilot payload budget to 8–64 MiB (default 30 MiB) on Antigravity and Codex Copilot routes, applying immediately without restart (`CCDX_MAX_UPSTREAM_BODY_BYTES` overrides the saved value; raising above 30 MiB may trigger upstream HTTP 413 rejections). In **Codex → Request limits**, **Compressed request limit** sets the compressed inbound ceiling (64–256 MiB, default 64 MiB) for Codex `/v1/responses` and `/v1/responses/compact` requests, applying immediately without restart (`CCDX_MAX_BODY_BYTES` overrides the saved value; uncompressed and decompressed payloads still obey the decoded request limit). `ccdx config limits` shows the saved and running values. `CCDX_MAX_INFLIGHT_BODY_BYTES` still overrides the saved shared limit. This shared control does not change per-request size limits, the decompressed-body or response-history pools, Claude's separate Messages queue, or provider concurrency. Increasing this limit does not fix a provider timeout. Antigravity control GETs without a framed body do not enter the upload queue. Allowlisted read-only control POSTs with a known, uncompressed body of at most 8 KiB use four independent slots and an eight-request waiting limit. Other requests still use the shared body queue. `ccdx status --details --format json` reports the short queue under `gemini.activity.short_control_queue`.

`ccdx status --details` shows the longest admitted wait in the gateway's local request-body queue. `ccdx status --details --format json` retains the longest sample and up to 16 recent waits, including cancellations and timeouts. Samples record a route, request ID, wait reason and byte counts in memory; no request body or credential is retained. The request table shows the total time. Its details keep source, input usage, and the separate phases. An open request detail in view retains its place as new records arrive. If its disclosure held keyboard focus, that focus is restored. In **Checks → Service requests**, the error category table separates generation, capability and access, request method, request path, and other errors. These classify the same errors shown in the 4xx/5xx totals. The existing request details distinguish local waiting from waiting for the selected source. Local waiting ends before the body is read, and source waiting ends before sending upstream. For Antigravity Copilot Chat, `ccdx status --details --format json` reports how many body bytes were passed to the socket (`attempts[].body_written_bytes`), when the local send finished (`body_sent_ms`, measured from request receipt), the outbound client correlation ID (`client_request_id`), and any observed transport error (`transport_error`). The WebUI shows total duration, sending time, response-header wait and first usable output when available. Copy details keeps the local ID, outbound ID and upstream response ID distinct. Valid upstream retry guidance is preserved on 429 and 503; neither response triggers an automatic resend. A local timeout is not a recorded connection error. None of these markers prove the source received or processed the body.

All three Apps share admission for the same configured source and account. A slot spans the real upstream response body through completion, cancellation or error. Request-body memory is tracked separately; uploads of unknown length start with a minimal reservation and grow it by bytes read, before retaining the data for parsing. If there is not enough room, reading pauses until existing requests release memory. Only one such reader per pool may grow at a time; a reader waiting for more memory takes priority over new admissions. Once upload is complete, another reader can start while the earlier request retains its actual body reservation. Requests larger than the pool still run exclusively at the pool ceiling, subject to the existing per-request limits. Growth waits share the existing upload deadline and can appear in the body-read time; the entry queue is recorded separately. Recovery and internal summaries acquire fresh slots after the rejected response releases its slot.

Automatic control distinguishes explicit concurrency rejection, request-rate feedback and quota exhaustion. Clear concurrency feedback lowers capacity without interrupting active streams; stable successful traffic with real waiting demand slowly increases it. Explicit account-wide rate/quota evidence pauses that account; model-scoped feedback leaves sibling models available after a short spacing interval. Unknown 429s use bounded backoff. Parameters, permissions and long thinking time do not train concurrency. There are no quota probes or automatic source/account/model switches. A first upstream limit rejection can still occur before its capacity is known.

The initial internal ceiling is 128 concurrent requests per source/account. This is a local resource bound, not an upstream allowance. Each account queues at most 16 calls; all source queues together retain at most 8 MiB and wait at most 30 seconds. Runnable client queues rotate while preserving each client's order among runnable calls. Longer reported recovery times return a local 429 with Retry-After; a full or expired queue returns an explicit busy/wait error. Existing active streams are never cancelled to enforce a lower ceiling. Ordinary generation retry behavior remains unchanged.

**Model sources → Concurrency** normally stays **Auto**. Leave the optional maximum blank, or set 1–128 as a ceiling. CLI/TUI use `source <id> limits`, `--edit`, or `--max auto|N`. This does not disable automatic adjustment. Stable account capacity is saved as disposable hashed metadata beside service settings, with no request text, keys or raw account IDs; stale or invalid metadata is ignored.

## Settings and appearance

Supported local JSON readers accept an optional UTF-8 byte order mark, including Codex sign-in data and model cache, Codex configuration ownership and transaction files, and the application's conversation routing and Microsoft 365 account records.

Settings separates saved preferences from effective state. Auto-save applies changes by default; required restarts remain explicit. Restore-defaults creates a backup first and keeps accounts, keys, model plans and chats. CLI preference reset/restore uses its own service-only backup; it does not change browser appearance or replace the Web UI's backup.

Use the button beside the CCDX wordmark to collapse the sidebar to icons. Hover over or focus an icon to see its page name. Escape dismisses the tooltip. The browser remembers the layout for this dashboard address. The current page stays selected when the sidebar changes width.

**Settings → Bark notifications** is collapsed by default. Enable it and paste the URL containing the device key from Bark. Choose **Every completion** to push whenever CCDX detects an eligible completed task, or **Long tasks only** to push when a completed task meets the minimum duration. The default minimum is 30 minutes. Switching modes preserves your chosen minimum. Existing zero-minute settings use **Every completion**. Automatic titles identify the app that finished. Turn on **Include the conversation name in notifications** to add the local name to the automatic description when available. This option defaults to off, and the name may appear on your lock screen. A custom title or description takes precedence for that field. The phone retrieves the matching public PNG from [Lobe Icons](https://github.com/lobehub/lobe-icons).

New Bark URLs require HTTPS. Existing HTTP addresses remain usable with a settings warning. If a custom reverse-proxy prefix makes a copied URL ambiguous, use `https://host/prefix/push?device_key=KEY`. CCDX removes the query before sending and passes the key in the push body.

CCDX checks local Codex turns, Claude Desktop sessions in Code mode, and Antigravity sessions with a complete local transcript and a fully idle main conversation. Each source must provide matching start and completion evidence. Intermediate API responses, cancelled turns and background subagents are skipped. The notification carries the configured text and a client icon. Prompt and response content stay local, and the push URL stays in the OS credential store. Cloud-only sessions and ordinary Claude Chat and Cowork sessions lack these local completion records.

The local log scanner keeps complete entries that begin at the read boundary. When Codex rewrites an active session log in place without changing its size, CCDX checks the recent log again and uses the delivery ledger to avoid repeat notifications.

For Claude Desktop Code, CCDX sends at most one notification per human request after the main session gives a final reply and its recorded background work and queued task notifications are settled. CCDX requires a matching local transcript to confirm that boundary.

The Antigravity App can ask CCDX to check for a completed turn immediately with its [official Stop hook](https://antigravity.google/docs/hooks#stop). Merge the following entry into `~/.gemini/config/hooks.json`. Use the absolute path to the `ccdx` launcher if the App does not have it on PATH. If CCDX uses a custom `XDG_CONFIG_HOME`, set the same value in the hook command.

```json
{
  "ccdx-bark": {
    "Stop": [{ "type": "command", "command": "ccdx app antigravity stop-hook", "timeout": 5 }]
  }
}
```

Only a fully idle model stop wakes the reader. The normal scan remains available when the hook is absent or local completion records arrive later. Both paths apply the same duration threshold and deduplication. The hook stores an empty local marker and does not record its input.

Web appearance is saved in this browser. In **Settings → Web appearance**, choose **Geist** (default), **Inter**, **System Sans** or **Mono**. Geist and Inter are served by CCDX locally. Existing saved font choices are preserved. The browser uses local fonts for other scripts. The Geist neutral palette is available alongside the existing color themes. **Grid paper** gives the light theme a warm paper color and faint gray grid, with a matching dark variant. The terminal keeps its selected color and animation; NO_COLOR, dumb/non-TTY and narrow output remain supported. Reduced motion disables decorative movement. Closed tabs and hidden views stop scheduled work. Model/usage data loads on demand; the Web UI adds no inference calls.

Activity, flow and current-run counters use one visible-page SSE connection at `/_ccdx/activity`. TUI activity subscribes to the same in-process notifications. Request starts, model/provider selection, first output, retries and completion coalesce within 50 ms; ordinary output chunks do not trigger pushes. A connection starts with current memory-only state, including the existing recent-request limits. Reconnection restores current state and totals; it does not replay animations or recover arbitrary old history. No replay buffer or durable event store is added.

The stream sends a small heartbeat every 15 seconds; the browser replaces a silent connection after 45 seconds. Hidden/suspended pages and Auto refresh OFF close the stream; returning reconnects with a fresh snapshot. A lost connection means activity is unknown, not idle. The old six-second snapshot expiry applies only to manual HTTP snapshots, not healthy push state. Catalogs, accounts, retained usage and update checks keep their separate on-demand/low-frequency reads. Visible context series refresh after request completion through the existing bounded reader.

Push reads do not invoke the complete diagnostic snapshot, read usage files, refresh credentials/catalogs or send inference. Up to eight native/same-origin loopback streams are accepted. Slow streams keep at most one newer snapshot and close if still blocked at the next heartbeat. Streams are excluded from request/work counts and closed before normal service shutdown. TUI static setup/preferences retain a ten-second local read; live activity does not wait for it. Animation frames and elapsed-time updates remain local. Existing reduced-motion and terminal output controls remain.

Desktop spacing keeps existing fonts, palettes, navigation and disclosure anchors. The header is 64 px at desktop widths; its existing narrow-screen layout stays responsive. Panels use 16 px padding and ordinary rows use 7 px vertical cell padding. Standard controls are 32 px high and inline source/model actions 30 px; coarse pointers retain 44 px controls. Multi-line animation choices retain their natural height. Compact padding does not change model lists, draft fields, settings behavior or focus outlines.

## Installation and updates

Use the installers linked in the [README](../README.md) when Node.js is unavailable. They support macOS and Windows on x64/ARM64, reuse a compatible Node.js, or install verified Node 24.22.0 privately. They do not install Git, compilers or system package managers, or change company registry/proxy/certificate/shell policy.

New complete Release packages and privacy binaries are published for macOS ARM64 and Windows x64/ARM64. Intel Macs retain the source-package installation path and can reuse verified compatible privacy components or build locally; new Intel binaries and CI validation are not provided.

Complete Release packages include locked runtime dependencies. The updater verifies package identity, version and digests before installation, backs up the discovered package and launchers, and restores them on installation/runtime-check failure. A busy installation fails in place. Lock errors include the lock path; do not delete a lock held by another install.

`ccdx update github` uses the stable Release marked Latest on GitHub. GitHub and npm have separate Latest pointers, so a GitHub update can be available while npm verifies its published package. Normal source-package installation uses the configured registry. After npm EALLOWREMOTE, the updater can use a verified same-version complete platform package without relaxing npm policy. Other failures are not retried across arbitrary sources. Explicit `--allow-remote` grants URL downloads to that installation's whole dependency tree, not one hostname; use it only if policy permits. No persistent npm setting changes.

Finish active work before updating the active installation, then restart CCDX normally. The installed package version can differ from the running process. No interruption-free upgrade is promised for an ordinary foreground service.

On macOS, `ccdx service install` installs the current user's LaunchAgent. If a separate CCDX service is already listening on the configured address, stop it before running `ccdx service start`. Use `ccdx service status` to see the service and its log paths. `ccdx service stop` stops the job, and `ccdx service uninstall` removes the LaunchAgent while keeping saved settings and logs.

Overnight updates are opt-in. The supervised service checks within its local midnight window, stages only eligible patches in the same minor version, and waits for idle work before handoff. An Antigravity gateway can keep its local address and certificate across compatible versions. Open gateway connections defer the handoff. Candidates must be published for at least 24 hours. Failed preparation/handoff retains or restores the previous service. Enabling this feature requires its documented normal restart; it does not attach a supervisor to an existing ordinary process. Minor upgrades such as 1.2 → 1.3 remain manual.


Terminal palettes are green (default), Klein blue, soft pink, black & white (`mono`) and orange. Choose one in Settings → Terminal appearance or with `ccdx config terminal`. Black & white follows the terminal's default foreground without changing its background. Orange adapts to truecolor, 256-color and ANSI; an explicit light `COLORFGBG` uses a darker orange. Non-TTY, `NO_COLOR` and dumb-terminal output keep their plain behavior. Web color remains independent.

## Model capabilities and Claude synchronization

An explicitly selected default keeps its identity when its catalog entry becomes
unavailable. CCDX does not substitute the first model or rewrite that client's
existing configuration. Other authorized models remain in the catalog and can be
requested explicitly; an unavailable model produces a model error rather than a
sign-in challenge. The application page retains the unavailable selection and
asks for a valid default before saving. Catalog recovery restores the same route.

API saves complete independently of metadata reads. Catalog network work runs
outside the configuration transaction; only a version-checked result commit
holds that queue. Same-source, same-deployment reads join the active request.
Changing its endpoint/key, disabling the source, cancelling the read or stopping
the service prevents obsolete results from publishing. Failed reads retain saved
metadata and selections. Capability commits synchronize only affected clients;
shared Claude settings still respect both consumers and manual ownership.


Model sources owns source credentials, native interface declarations and model details.
Codex/Claude own the selected deployment set, default and automatic synchronization.
Claude App and Claude Code have separate segments and local keys. Settings retains
appearance, startup and updates; source/client editors are not duplicated there.

Codex catalogs and its `model` setting use an unambiguous upstream ID. Source
suffixes appear only for same-named authorized deployments; friendly upstream
names/descriptions are retained. Internal defaults and route aliases remain
source-qualified, so adding another same-named source cannot move an existing
default. Existing qualified IDs continue to resolve to their original source. During the
one-time native ID migration, a complete cache containing exactly the recognized
old selected route IDs is moved to `models_cache.json.ccdx-qualified.bak` with
private permissions. The client then reads the current directory; unknown or
partial caches and native authentication/session data are preserved.

A deployment is identified by source plus actual model ID. Its stable public route
is independent of catalog order and key rotation; its private history/evidence
identity includes endpoint, authentication and credential generation. Same-named
models from two sources remain separate. Old unqualified IDs/aliases resolve only
when unambiguous. A closed source removes its selected bindings; restoring the
source alone does not reopen model access. There is no intent router, load balancing,
model substitution, cross-source retry or automatic protocol conversion.

Each custom model accepts an optional `capabilities` object with positive token
limits (`context_window`, `max_input_tokens`, `max_output_tokens`), reasoning flags,
`reasoning_efforts`, optional reasoning budget bounds/format, `thinking_modes`, `input_modalities`,
boolean tools/parallel tools/streaming/structured output and a `web_search` array
of supported native protocols. Empty arrays mean an explicit empty set; in the
editor enter `[]`. Blank fields follow the current deployment catalog. Known
numeric limits, flags and enums are strictly validated; arbitrary JSON is rejected.

Discovery retains recognized structured fields with per-deployment timestamps.
The existing common catalog fields and Anthropic ModelInfo declarations are
supported. Anthropic `max_input_tokens`/`max_tokens`, thinking types, effort
levels, image input, structured output and native search are interpreted as
Messages capabilities. They do not automatically apply to Responses or Chat.
Effort and thinking modes remain distinct; declaring a server-side search tool
does not prove support for client tool calls. The current upstream's declarations
are authoritative for that deployment, not a model-name database or the original
vendor's published limits. See the [Anthropic Models API](https://platform.claude.com/docs/en/api/http/models/list).
Model details show values by interface, then optional manual overrides. ID-only
catalogs say that upstream did not provide capabilities; unrecognized capability
formats have a separate state. Parsed values are saved, not raw upstream JSON.
Manual fields, including false/empty arrays, take priority over API declarations.
ID-only results keep missing fields unknown. A failed refresh preserves saved
metadata and records a bounded error; a changed endpoint/key invalidates prior
catalog evidence. A listing or minimal successful reply is not a capability test.
Ordinary page reads use saved data and never probe each model. No public model-name
heuristic or original-vendor limit is applied to an arbitrary relay deployment.
The managed Codex catalog uses an explicitly declared input modality in preference
to the native template. Unknown modalities retain the existing template fallback.
For GitHub models, fast/priority tiers are shown only when the full source catalog
supports the existing priority route, including an eligible fast variant that is
not itself selected in the model picker.

For GitHub Copilot GPT-6.3 Astra, **Ultra** is a Codex multi-agent v2 preset.
Codex sends the preset's mapped effort, such as `xhigh`, to the Responses-only
route. An upstream `ultra` label alone cannot enable the preset. The picker
shares one effort list across speeds, so when Fast is selectable both routes
must advertise the mapped effort for Ultra to appear. Without Fast, only the
base route needs to support it.

If a cached selection requests an effort the Fast variant does not advertise,
CCDX drops the priority tier and keeps the effort on the base route.
**Persistent** requires a separate `disabled` or `persistent` declaration.

Claude configuration and gateway catalogs use the same compiled model plan.
Explicit App bindings use opaque source-qualified aliases and actual model/source
labels. Verified 3.x and 4.x App adapters can use a reasoning-compatible route when the
advertised levels form a client-expressible contiguous set. When a declaration has
a gap after at least two lower levels, the App can select that safe lower prefix;
the higher levels are reported as limited and remain in the source declaration.
For example, `low/medium/high/max` shows `low/medium/high` without inventing
`xhigh`. Older compatibility routes remain resolvable for that authorized
deployment. Unsupported effort requests fail explicitly.
No tool permission or safety-review setting is disabled for compatibility.

The App Code host and independent Code share some settings. CCDX plans them once,
then applies field-owned changes through the existing rollback journal. A known
managed set entirely within 100K–1M can use the largest shared host window and
per-model `modelSettings.<route>.autoCompactWindow` budgets. The shared display
window is not each model's context limit. Unknown, 64K, above-1M or unverified
consumers prevent this global context override. Existing manual/managed values
remain unchanged. Unknown client builds retain working catalogs and report the
advanced host limitation. Code package/native-path version detection is read-only;
it does not install or run a version probe at startup.

The host output override is written only when all managed consumers declare an
output limit and is capped at 128K by the adapter. The gateway also clamps each
custom Messages/Responses request to that deployment's declared maximum, records
`capability_revision`/`capability_constraints`, and never deletes conversation
history to fit a budget. Reasoning-budget conflicts and unsupported declared
levels fail locally. Native search is recorded per protocol: Responses support
does not imply Messages support. Native tool/citation/replay data remains on the
existing protocol path; no shared search executor or external search account is
added for custom APIs. GitHub Copilot's Gemini 4 Carbon uses its separate search
path described below. Exact input counting and compression thresholds are not proven by a small
reply; the upstream still enforces its actual limits.

Automatic sync can be disabled per client. Shared Claude fields are preserved
when a shared consumer has disabled automatic sync. Closing access restores owned
client connection fields; other active consumers retain shared planning. Review
sync shows declared capabilities, supported budgets and limitations. Reopen the
client after its owned configuration changes. All tests using sample capabilities
are isolated; they do not assign sample limits to a user's real models.


## WebUI and CLI controls

Normal management belongs in the WebUI. CLI provides the same backend operations plus scripting and recovery:

| WebUI task | CLI | Effect |
| --- | --- | --- |
| Accounts, APIs and models | `source`, `app <id> models` | Shared connection graph, catalogs and credential storage |
| Client access and synchronization | `app <id> enable/disable/sync` | Preview/recheck ownership; no forced App exit |
| Delete a disabled, unbound API | `source <id> remove` | Shared impact revision; selected consumers block deletion |
| Input suggestions: enable/disable | `app codex prediction enable/disable` | Synchronize bridge preference and native Show predictions |
| Prediction setup/remove/repair/open | `app codex prediction setup/remove/repair/open` | Shared control; App closure may be required |
| Images: enable/disable/select | `app codex image enable/disable/select` | Native GHC images; no independent image credential |
| Install a stable update | `update apply --yes` | Same supervisor request; download, verify and idle service handoff |
| Local masking: prepare/disable/delete | `config privacy enable/disable/remove` | Same verified model lifecycle; existing protected replies retain restoration |
| Local masking status and personal information | `config privacy status`, `config set privacy_personal true/false` | Read readiness or change the personal-information choice |
| Standalone update/recovery | `update github/npm`, `doctor` | Available when service management is unavailable |
| Local/network checks, repair and report | `doctor`, `doctor network/report`, `doctor --fix` | Existing checks and configuration repair |
| Explicit model compatibility test | `doctor --compat` | Finite Codex Responses/stream/compaction requests; supports vendor IDs; local client credential stays on loopback; WebUI confirms quota use |
| Decoded request limit | `config limits --decoded <MiB>` | 128–512 MiB; saved for next start; launch environment has priority |
| Usage, requests, appearance and backups | `usage`, `requests`, `config` | Shared service data/preferences; browser appearance stays browser-local |

CLI-only interaction forms include JSON output, file input, key stdin and shell pipelines. Initial installation/startup, a failed service and headless hosts need an external launch/recovery entrypoint. These are not prerequisites for prediction or image configuration. Full runtime-cache purges, batch/file/key-stdin input, JSON formatting and one-installation remote-download exceptions remain advanced CLI operations. Company policy changes remain outside CCDX control.

## Prediction controls

WebUI → Codex → Input suggestions is the complete enable/disable control. Setup and explicit enable write only `desktop.composer-predictions-enabled` in Codex TOML and its legacy persisted-atom equivalent; unrelated configuration/state remains intact. Writes require Codex to be closed. An open App keeps a pending display change. On macOS, the WebUI can apply it during an explicitly requested normal Codex restart; alternatively, quit the App and Continue setup. Windows retains its existing open and manual-close flow. No running App is forcibly closed.

Native configuration and startup environment checks use temporary work threads so OS/crypto work does not block the core service. Missing Apps are checked before trust/proxy setup. A normal cold startup attempts setup once when no CCDX prediction record exists, prediction access is allowed, and the App display preference is not saved off. Failed setup leaves core startup available and can be completed in WebUI. Saved off records and App off choices are preserved. Explicit enable intentionally overrides a prior App display-off setting. Repair keeps the selected on/off intent. Disable retains trust and routing; Remove setup owns trust/route cleanup and may defer cleanup until Codex closes. Visible predictions still require native App/thread eligibility and an actual returned suggestion.

Installed command launches use the existing supervisor and immutable workers. WebUI updates preserve accounts, models and request continuation through verified handoff; failure rolls back to the previous installation/runtime. Warm version handoff does not perform first-time setup or apply pending App display writes. Prediction intent/trust participates in the handoff fingerprint; port allocation and App stat bookkeeping are runtime data. Manual updates do not enable the overnight schedule, do not downgrade, and defer while requests or settings operations are active. Launches outside a writable matched installation display their limitation explicitly.

## Optional native predictions

New native next-message integrations **attempt setup by default when Codex is closed**. Existing CCDX or App off choices are retained. They use no MCP, Hook, skill,
panel, renderer injection, or client-program modification. This compatibility
feature uses the App's existing composer UI and the conversation's
selected model through CCDX. Suggestions are not sent automatically. Native
eligibility rules still apply; availability is not promised for every thread type.

App identity is verified through system installation metadata and platform trust,
without scanning internal App archives. Checks are asynchronous and leave account,
model and image settings alone. Existing prediction trust, profile and port are
reused after an App update. Known live configuration schemas determine adaptation;
unknown payloads keep their existing forwarding behavior. No configuration traffic
means unverified availability, not a confirmed incompatibility. Visible suggestions
still require an App-side check. The bridge accepts headers up to 64 KiB; larger
headers fail with bounded stage diagnostics and are not retried.

The prediction status command, `ccdx doctor` and bridge startup warn when the bridge certificate or its issuing CA expires within 14 days. Quit Codex and run `ccdx app codex prediction setup` to renew it. Setup replaces credentials within the renewal window and keeps using valid credentials outside that window. After Codex closes, `ccdx app codex prediction remove` can clear leftover incomplete credentials even when predictions are already off. Complete reusable credentials are retained.

The `0.9.40` routing revision uses the stable local PAC URL
`/proxy.pac?v=2`, independent of the package version. The primary proxy remains
`127.0.0.1` on the saved port. A secondary, time-bucketed `.localhost` name points
Chromium back to that same loopback listener after a cached proxy failure. Its
name changes every ten seconds when the PAC is evaluated, without a Node timer,
new listener, dependency, port, or background App watcher. Healthy traffic keeps
the original primary connection path. Direct/static/company-PAC fallbacks remain
after the two local entries, and unrelated hosts retain their original route.
The optional listener starts alongside GitHub auth and model initialization;
slow proxy setup does not delay the core adapter listener.

An App that loaded the old PAC must normally quit once to load this revision;
CCDX never force-restarts it or hot-writes an open profile. Subsequent upgrades
keep the revision URL, saved port and trust unchanged. An occupied saved port or
missing App route is not repaired by this retry mechanism. The installed App may
cache a failed prediction configuration for five minutes, and a subsequent
eligible turn may be needed to request another prediction. Returning configuration
traffic is not proof that native gray text is visible. Cross-platform browser
routing is tested separately from the user's native end-to-end acceptance;
the investigation report records these evidence levels without equating them.

Version `0.9.26` adds Windows platform adapters. Native gray suggestions,
adoption/sending and switching predictions off were verified on Windows with the
`.4` candidate. Windows setup
requires a current-user, Store-signed `OpenAI.Codex` MSIX registration (Store and
official offline MSIX use the same registration), an initialized Codex profile,
Windows PowerShell and .NET Framework 4.7.2 or later. Since `0.9.27`, prediction
setup and renewal do not require Git or OpenSSL. Node generates ephemeral RSA
keys; the Windows .NET certificate API signs the same scoped CA/leaf certificate
pair. Private keys travel only through a child-process stdin pipe; only the leaf
key and public certificates are saved in CCDX's private directory. No Windows
certificate store is opened. Existing valid PEM credentials are reused without
conversion or reauthorization. macOS retains its system OpenSSL setup path.
CCDX does not download a runtime or bypass company PowerShell policy; unavailable
system APIs fail the optional setup without preventing core service startup.
Git is also unnecessary for `ccdx update github` since 1.2.1; it uses a verified Release tarball.
Run CCDX using Windows-native Node, not inside WSL. The App's agent may still use
WSL independently. No administrator prompt or execution-policy change is added.
AppData may be virtualized by MSIX: setup selects an existing `Codex/Local State`
profile (also `ChatGPT/Local State` for `ChatGPT.exe`) under roaming AppData or the
package's `LocalCache/Roaming` directory. The nested `Codex/web/Codex/Local State`
layout is also recognized; trust belongs to that nested profile's `Default`
directory, not to its parent `Codex` directory. Setup does not recursively scan
App data. A previously verified profile binding is reused on reactivation;
turning predictions off removes only CCDX trust, not that directory binding.
Absent or initially ambiguous profiles are not guessed; open the App once or set the exact
`CODEX_ELECTRON_USER_DATA_PATH`. Existing App profile trust uses the same bounded
Chromium database schema. Private-key privacy is verified with NTFS ACLs, not
Unix mode bits. No Windows root/personal certificate store is changed.

Windows reads the current user's WinINET proxy configuration through WinHTTP's
query API without changing it. Static proxies/bypass rules compose with the same
environment precedence. Automatic routing uses a separate, persistent Windows
WinHTTP worker and a temporary PAC that delegates unrelated URLs to the original
company script. The script is syntax-checked but never executed in Node. Windows
handles upstream routing, proxy failover, authentication and certificate trust;
the bridge never weakens TLS checks or the OS credential policy. Requests and
responses stream through bounded private pipes; cookies are not cached by the
worker, and redirects are not followed. Only the selected HTTPS hosts use the
bridge; WebSocket PAC URLs keep the original company decision. If native WPAD
discovery reports no PAC, configured static/direct settings are retained. A
configured PAC that cannot be downloaded is not replaced with direct access.
Explicit proxy environment rules combined with automatic routing are currently
preserved and reported as a conflict, not silently merged. The
launcher pins both Chromium `--user-data-dir` and the process-only
`CODEX_ELECTRON_USER_DATA_PATH` to that verified existing profile and passes the
local PAC to the exact registered executable. This prevents a direct MSIX launch
from using another profile without the trust record. An explicit conflicting
profile override is preserved and the optional launch is skipped. There is no
shell, account replacement, new profile, `CODEX_HOME` change or forced App exit. Disabled predictions
add no Windows probe or launch. `CCDX_AUTO_LAUNCH=0` is still respected.

Since `0.9.30`, macOS and Windows remember their own loopback bridge port after
the first successful bridge start and reuse it across service restarts and
package updates. Windows already used this policy in `0.9.26`. Each user setup
gets its own port, not a shared fixed port. A busy saved port is not stolen or
silently replaced; only the optional prediction bridge becomes unavailable,
and core inference and enabled image tools can still start. Port settings are
committed under the existing file lock; a concurrent preference change aborts
and closes the uncommitted bridge. Restarting with a saved port does not rewrite
the preference or rotate certificates. Before launch, CCDX checks only verified App main-process route
metadata. A running App with an old/unreadable PAC receives an explicit quit and
relaunch instruction; it is not killed or reported as newly connected. The first
upgrade from an ephemeral-port version may require one full App quit. Successful
process creation is not proof of configuration traffic. A bounded post-launch
main-process check verifies retained PAC arguments; adapter readiness is reported
separately from App route readiness. macOS reads exact App main-process metadata
using the system `ps`, never prints complete process arguments, and polls only
for a bounded interval after a new launch, not while ordinary inference runs.
Matching running Apps are reused without relaunch. Unreadable or mismatched
routes get a warning, never a forced exit or an unverified success message.
The stable address prevents port-change failures; it does not replay interrupted
requests, clear App configuration caches or guarantee immediate gray suggestions
after every restart. Network-policy changes and App compatibility checks still
have the separate restart/setup requirements described below.

```bash
# Fully quit Codex App first.
ccdx app codex prediction setup
# Restart the running CCDX process, then launch Codex through ccdx.
ccdx
ccdx app codex prediction status
# Repair only an already-enabled bridge in a compatible running CCDX service:
ccdx app codex prediction repair

# To remove the optional setup, fully quit Codex first:
ccdx app codex prediction remove
```

Enabling explicitly adds a private certificate trust record to the selected App
profile and a process-scoped PAC route for `chatgpt.com` and `ab.chatgpt.com` only.
HTTPS traffic for **all paths on those two hosts** is decrypted and forwarded
locally; PAC cannot select HTTPS paths before TLS. Only the bootstrap prediction
flag, prediction configuration, and corresponding Statsig refresh values are
overlaid. Other paths preserve upstream status, cookies, streaming and WebSocket
traffic. Upstream TLS verification stays enabled; no OS trust, global proxy, login,
account identity or account-permission value is rewritten. Credentials are not
logged or persisted by the bridge. The local private key has owner-only permissions;
its signing key is discarded after certificate creation.

Static proxy settings are composed with the local bridge. For HTTPS targets,
`https_proxy` takes precedence over `HTTPS_PROXY`, then `all_proxy`/`ALL_PROXY`,
then the macOS HTTPS proxy or SOCKS proxy. HTTP targets follow their corresponding
HTTP setting. An HTTP-only environment proxy is not used for HTTPS. HTTP CONNECT,
TLS to an HTTPS proxy, SOCKS5 (including username/password), `NO_PROXY`/`no_proxy`,
system exceptions and simple-host exclusions are supported. Proxy credentials
remain in memory, are never included in PAC responses or diagnostics, and are
sent only to the proxy. TLS verification remains enabled for both proxy and target.
Other App domains keep the resolved original route; if a bridge fails, its PAC
fallback uses that route rather than adding an unrequested direct connection.
Bypass lists support host/domain patterns, optional ports and IPv4/IPv6 CIDRs.
CIDRs match only IP literals in URLs, not the resolved addresses of domain names,
following Chromium's manual bypass semantics. No DNS request is added to proxy
selection, and SOCKS remote name resolution is not replaced by local resolution.
IPv6 CIDRs use unbracketed notation (`2001:db8::/32`); IPv6 host/port rules use
brackets (`[2001:db8::1]:443`). Malformed rules fail explicitly without echoing
their contents. Node and the generated PAC use the same matcher. Legal unused
exceptions do not block a direct environment or change it into a proxied route.

macOS dynamic PAC/WPAD remains unsupported and is not overwritten. Windows
automatic routing is opt-in and requires the native worker; a failed worker
closes its optional bridge while core inference continues. Restart CCDX and Codex
after changing company PAC contents at an unchanged URL; this is not a live
network-policy watcher. Static/system-setting changes can be rechecked by
`prediction fix` as described below. Native composer behavior was verified on one Windows machine. Its
observed upstream route was direct; arbitrary company PAC, integrated-authentication
and client-certificate policies are not claimed as live-tested. A non-default `CODEX_API_BASE_URL` is
also preserved and reported as a custom-route conflict; setting it to the normal
`https://chatgpt.com/backend-api` does not cause a conflict. No automatic direct
fallback after upstream-proxy rejection is added. The default App profile
is `~/Library/Application Support/Codex`; an explicit
`CODEX_ELECTRON_USER_DATA_PATH` is respected. Quit the App before trust changes;
CCDX never kills it. The launcher uses the exact App that passed the compatibility
check. A changed App is rechecked once at bridge startup using the existing
signature/protocol and profile checks. The exact App/profile identity, saved port
and trust must remain unchanged; unsupported updates still require explicit setup.
Unknown client/store/configuration formats are not forcibly rewritten.
These are checked compatibility boundaries, not a promise for every future App.

The bridge changes only its own prediction fields and preserves already-enabled
official prediction configuration. A missing prediction-config route can receive
CCDX's own short JSON-suggestion prompt using low reasoning effort. Authentication,
permission, rate-limit and server errors are returned unchanged. Full and live
refresh schemas are supported; delta requests ask for complete values to avoid
merging upstream checksums with locally changed fields. Configuration bodies are
bounded at 16 MiB; larger or unknown bodies pass through without an overlay.
For a segmented desktop bootstrap, the request refreshes its four feature-gate
parts while retaining the other cache hints.
No extra inference or bridge exists for users who leave the feature disabled.
When enabled, prediction requests consume Copilot usage; the setting does not
provide a separate prediction-model picker.

`app codex prediction remove` immediately disables new local overlays. Quit/reopen Codex to
clear its cached predictions and temporary route. If the App is still running,
trust removal is deferred; quit it and use Remove setup in WebUI again. Only the exact
owned certificate record is removed, never the whole store. A CCDX-owned persistent
proxy preference is restored first, preserving all unrelated preference values.
User-replaced proxy preferences are not restored over. Failed activation
rolls back newly added trust; certificate replacement keeps old trust until the
new preference is committed. If the bridge stops, new connections can fall back
to the original route; already-interrupted requests are not replayed. An App
already using the saved address need not be relaunched just because CCDX restarts.
If its route is missing or differs, fully quit Codex and open it from its CCDX page.
`CCDX_AUTO_LAUNCH=0` keeps automatic launch disabled and never hot-attaches a
running App. An already-persisted direct-environment preference can still be read
when the App is manually opened.
Optional prediction failures never prevent the core adapter or image service from
starting. `prediction status` reports the saved preference and, when a compatible
running adapter responds, its bridge state, configuration-response observations
and bounded TLS/upstream errors. The dashboard uses the same snapshot and manual
refresh. Configuration traffic is evidence of a request reaching the bridge, not
proof of a generated/displayed candidate. Candidate visibility remains unknown;
no prompt matching, UI injection, transcript scanning or extra inference is used
to invent that status. Prediction settings are stored separately in
`~/.config/codex-copilot-dx/native-prediction/` (or under `XDG_CONFIG_HOME`).

Since `0.9.34`, an enabled bridge has a lightweight 30-second listener check.
Healthy checks do not spawn processes, call upstream, inspect transcripts or
probe model endpoints. A failed owned listener/native company-routing worker can
be recreated on the saved port, using the same checked profile and certificate.
There are at most three automatic recovery attempts per bridge lifecycle, with 30/60/120-second
backoff gates; checks themselves run every 30 seconds. Occupied ports are not
stolen or rotated. Startup failures do not gain a retry loop, and configuration
HTTP errors or missing gray text alone do not trigger transport restarts. Existing
requests can fail during an outage and are never replayed by this supervisor.
Disabled prediction startup creates no recovery timer. The existing in-memory
overlay switch still observes explicit on/off changes independently.

`ccdx app codex prediction repair` asks the running adapter for one explicit repair, without
starting another core service or forcibly restarting Codex. Disabled predictions
remain off. Healthy/current bridges with unchanged environments are kept; a failed bridge or changed App identity
reuses the saved port, certificate and verified profile. Compatibility, certificate,
company proxy and port-ownership checks are not bypassed. Certificates are not renewed
by fix; setup problems can still require a normal closed-App `prediction on` action.
An explicit successful recreation starts a fresh three-attempt automatic recovery
lifecycle; it is not an automatic retry loop for initialization failures.

Since `0.9.37`, fix rechecks system proxy settings and compares the effective
network snapshot before replacing a listener. A changed valid snapshot recreates
only the optional bridge on its saved port, retaining certificate/profile checks.
A running App may cache its earlier PAC, so `needs_app_relaunch` (exit 1) remains
until inspection observes it closed or with a different readable main PID. No App
is forced closed. A failed recheck reports `environment_preserved` (exit 1) and
keeps the previous bridge; this is not a successful application of the new policy.

Environment variables belong to the running service's process. A new terminal's
variables are not copied into it by fix. Node trust inputs, including
`NODE_EXTRA_CA_CERTS`, are startup settings, not a hot-reload interface. Changed
inputs or changed readable extra-CA content report `needs_service_restart` (exit 1)
without recreating certificates or claiming new trust was loaded. Extra-CA files
are inspected read-only up to 1 MiB; `configured` means readable PEM certificates,
not proof that they were loaded or trusted. Missing/invalid/oversized bundles are
reported diagnostically; no root is imported and TLS verification remains required.

Startup, `status`, `prediction status/fix` and a running-adapter `doctor` use the
same sanitized environment summary: source/type, exception/CIDR counts, trust-file
state and adaptation/restart status. They do not print proxy credentials, internal
rules, CA paths or private comparison hashes. Status/doctor reuse runtime evidence
instead of spawning another proxy probe. Disabled predictions perform no prediction
environment discovery, CA-file inspection or worker/timer startup. Existing App
paths, user settings, npm/PATH/prefix, permissions and terminal policies remain
owned by their existing modules; there is no global auto-configuration framework.

The command checks the adapter's advertised `prediction-fix-v1` capability before
posting bounded JSON to the native-loopback-only `/_ccdx/prediction/fix` endpoint.
Browser Origin headers, remote peers and non-JSON bodies are refused. A repair does
not count as model traffic. An older running adapter needs one upgrade/service restart
to gain this endpoint; the new CLI cannot hot-upgrade an old Node process.

Repair reports bridge readiness separately from the inspected App launch route.
If a running App has no verified route, fix returns a partial result (exit 1), preserves
its process and asks for a normal full quit followed by `ccdx`. A closed App is not
launched by fix; use the Codex page to open it. Neither HTTP 200 nor a verified route proves
that gray text appeared. Normal replies, image setup and account state are not changed.
Unavailable/ambiguous process inspection reports `route_unverified` (exit 1), not
a definite missing route or an instruction to restart an otherwise healthy App.

App compatibility inspection checks up to 16 named main candidates and 16 named
general-settings candidates, rather than assuming the first hashed chunk owns the
implementation. A forwarding chunk therefore cannot hide a later real settings
module. Reads retain a 32 MiB header limit, 32/4 MiB per-entry main/settings limits,
a combined 36 MiB source limit, archive bounds/snapshot checks and platform signature
verification. Unknown layouts remain unsupported instead of being patched blindly.

Before enabled App launch, CCDX can persist its PAC in that verified profile's
`Default/Preferences`, but only in a direct environment, with initialized regular
profile files and the App closed. Existing explicit App proxies and all company
static/PAC/WPAD routes are preserved. Ownership intent is stored in `route.json`
before changing the one proxy field; unrelated settings are retained, concurrent
edits fail closed, and matching setup is not rewritten. If an App is already
running, first-time migration is deferred until a normal closed-App launch;
CCDX does not claim it can hot-attach a missing route. A manually reopened App
with a saved preference is reported as awaiting configuration traffic, not as
launch-route verified. This preference is a prevention measure, not a guarantee
for every future Chromium profile format or OS version. Company proxy users keep
the verified launch-argument path. Core inference/image routes are unchanged.

`prediction status` and `ccdx status` also expose launch-route evidence, persistent
route state, recovery attempts and recoveries. These are independent of the
unknown candidate-visibility value. A successful recovery only means the bridge
was recreated on the original address, not that gray text appeared.


## Error delivery and conversation commits

Image and custom API HTTP errors keep their stable `ccdx_images_http_<status>` or `ccdx_api_http_<status>` code, status and validated Retry-After. A failure-only reader can retain a small allowlist of structured source codes in `upstream_code`; source messages and bodies are not forwarded. Reads are limited to 64 KiB and a 200 ms timer, with at most four concurrent readers. Unknown or unfinished bodies fall back to the existing generic error. Admission is normally released before this read; a recognized compatibility rejection may hold it through one retry. Image-generation slots are still released before the read.

An explicit source validation error for a standalone tool output without a call ID can trigger one compatibility retry. An explicit rejection of a supported root-union tool schema can trigger one Messages retry; tool inputs are checked against the original schema before delivery. Schemas that cannot be checked safely remain unchanged. Other failures, including a silent connection, are not retried by these adaptations.

For custom APIs using the Node HTTPS agent, idle pooled connections are retired after 60 seconds at most, or earlier when the server declares a shorter keep-alive period. Active streams and their existing timeouts are unchanged. Windows WinHTTP continues to use its own connection handling. A connection can still fail within the idle period; reconnecting an expired connection can add setup time.

Conversation-source admission and Messages checkpoint commits wait asynchronously for the existing cross-process locks. Cancellation ends lock waits. Checkpoint writes retain the primary/marker ordering and rollback behavior; the gateway awaits a successful commit before forwarding corresponding usable JSON or SSE output. Cached source checks keep their synchronous fast path. CLI configuration writers retain their existing synchronous behavior.

## CCUI for Codex Desktop

CCUI opens a live interactive panel as a local MCP App. The existing CCDX
Responses stream—including Chat Completions–bridged Codex models—delivers
updates to the mounted panel while the answer continues, and keeps the panel
live across intermediate client tool calls until the final answer finishes.
The model can stream interactive JSX inside a job-qualified `ccui-jsx` fence
(compiled server-side and executed in a zero-`eval`, fuel-bounded sandbox covering
66 high-level components lowered onto 14 primitives, including 11 chart kinds,
auto-layout diagrams, searchable/sortable tables, Markdown, code/diff views, and
session-scoped Codex-generated images via app-only `read_asset`) or declare a
composable JSON `ui` tree with linked controls and safe expressions.
The legacy range and multiplication declaration remain supported. If a range
starting value does not align with `min` and `step`, CCDX aligns it to the
slider's step grid and reports the effective value back to the caller.

Open **WebUI → Apps → Codex → CCUI Interactive Answers (Experimental)**. CCUI is off by
default. Enabling the switch registers the local MCP endpoint in the Codex
profile. Start a new Codex Desktop conversation to use the tools.
When both Codex Visualize and CCUI are enabled, CCDX routes structured controls,
calculators, tables, and standard charts to CCUI and freeform Canvas/WebGL/SVG
visuals to native Visualize so the model never emits both in one reply.
Turning the switch off prevents new panels. Mounted panels can finish reading
their updates. The gateway keeps panel state in memory for up to 30 minutes and
tracks up to 64 keyed metric rows and 2,048 accepted updates per panel. Existing keys update their rows in place. The card reports incomplete fences, dropped updates, or ignored lines. A failed continuation interrupts the card. A streamed completion keeps the card live for pending tool calls or completes it only after CCDX writes the terminal response to the client.

Use CCUI for interactive answers that can be opened before their data arrives.
The panel tool supplies the response format, limits, and job key. Pass
`complete: true` to `open_panel` when the initial `ui` or `jsx` is final. The
panel stops polling once its initial assets are ready or their wait expires. Controls remain usable. When CCDX can match a tool
result to the observed opening call and conversation, a plain-text final answer
can also complete a panel without an update fence.

Dynamic panels can stream a full interface or patch a stable node ID. Live
updates wait for a change or a bounded timeout. A model update can refresh a
focused field that the user has not edited. With an input
method, text is saved only after composition commits. JSON choice controls sharing
a key must have a common option. When an option disappears, the controls,
linked values, and shared state use a valid remaining option. The app-only `save_state`
tool retains declared choices with the running gateway; it does not send them to
the model. An explicit share action can send bounded state to a compatible host,
and an explicit message action can request a follow-up. Unsupported host actions
are reported locally. CCDX keeps recognized CCUI data out of both streamed chat
text and completed response items. Ordinary code examples are forwarded as written.

## Native image generation

The native image host uses the current CCDX address for separate Images API requests. CCDX serves `POST /v1/images/generations` and `POST /v1/images/edits`, reuses the existing GitHub Copilot authentication, and maps the native client’s `gpt-image-2` request to the selected available GHC image model. GPT Image 2.5 Flare is the default when advertised. The `X-CCDX-Image-Model` response header identifies the actual model. Image usage counts toward the GitHub account’s image credits; organization model policies still apply. The image model does not replace the selected conversation model.

On macOS with Codex 0.166 or later, CCDX launches the unchanged Codex CLI through a local stdio host adapter. The adapter registers `ccdx_images.imagegen` using Codex’s native `dynamicTools` interface. Codex emits native tool progress and includes image content in the chat history; display in the signed App depends on the client and requires a real-window check. CCDX saves image files under the active Codex home’s `generated_images/ccdx/` directory and uses these files for later edits, including after a host restart. No separate image address or key, image MCP registration, or CCDX image skill is required. Windows continues to expose the Images API; automatic host activation on Windows is not yet provided.

The macOS launcher locates the tool host in the installed CCDX package across service updates. If Node.js or that host entry is missing, it falls back directly to the original Codex CLI.

By default, CCDX supplies `CODEX_CLI_PATH` only when CCDX itself opens or restarts Codex. Launching Codex from the macOS Dock, Spotlight, Login Items, or an App auto-update relaunch bypasses that per-launch environment unless you enable **Automatic host for Dock launches** in the WebUI image panel or run `ccdx app codex image dock enable`. Opting in sets `CODEX_CLI_PATH` in the current user's macOS Aqua graphical login session (`launchctl setenv`) and installs a user LaunchAgent (`~/Library/LaunchAgents/com.ccdx.image-host.plist`) that restores it at login only while the owned launcher passes `--ccdx-host-check`. Because GUI-session environment variables apply to all GUI processes reading `CODEX_CLI_PATH`, CCDX asks for confirmation before enabling, preserves any existing custom `CODEX_CLI_PATH` or externally modified files, rolls back on failure, and removes only CCDX-owned state on `dock disable`. On startup and across upgrades, CCDX refreshes a saved Dock setup automatically when repair is needed without overwriting conflicts. After enabling, fully quit and reopen Codex, then start a new chat; tool registration remains unconfirmed until observed in a live chat, and CCDX must be running when a new chat opens for `ccdx_images` to register. If Codex starts before CCDX, the live host retries its initial connection report in the background so CCDX recognizes it once running.

The Web UI image panel and terminal `check`, `repair`, and `open` controls use the service's image setup and launch controls. `check` verifies the Node loopback response with a fresh nonce and checks the launcher and runtime evidence; it does not prove the Codex App's proxy route. `repair` prepares owned launch files and client configuration without opening or closing the App. The terminal `open` command opens Codex only when it is closed. Disabled image settings and custom launch routes are preserved.

On macOS, the image and input-suggestion panels use the same App state and launch control. If Codex is closed, the button opens it; if the enabled integrations are ready, it switches to Codex; if they need a restart or their route is unconfirmed, it offers **Restart Codex to connect** with a warning that running tasks can be interrupted. The restart happens only when that button is clicked. CCDX prepares enabled routes first, requests a normal App exit, waits for it to close, applies a pending suggestion display change, and opens it through the existing launcher. It does not force-quit the App or restart CCDX. If the App refuses to close, its identity changes, or preparation fails, the action stops and reports the reason. If a post-close display change fails, CCDX retains it as pending and reports it when reopening. A successful launch request does not prove that the current chat has the image tool; an older chat without the tool still needs a new chat.

The stdio host pauses each input source when its destination is blocked or an asynchronous frame operation is pending. Ordinary frames retain their synchronous path and original wire text; output batching follows the destination high-water mark. Shutdown waits for child close and queued stdout delivery, including a final frame without a newline. No arbitrary new protocol-frame byte limit is imposed.

The runtime separately reports host initialization, accepted new-chat registration and image-call outcomes. Reports contain only host PID, anonymous host/chat identifiers, event type and time, remain in bounded process memory, and are not an automatic image-generation probe. Registration evidence applies to observed chats, not every existing conversation. Dead host processes are unconfirmed. The TUI exposes the repair command; terminal image status includes the same host state. Request details show anonymous session correlation and the previous retained request's outcome when supplied session metadata allows it; missing identity stays unassigned.

The adapter uses `CODEX_CLI_PATH` only for the App launch requested by CCDX unless you explicitly opt into macOS Dock automatic host setup. It does not modify App binaries, ChatGPT authentication files, credential storage mode or account-plan declarations. All other app-server traffic, including Apps and approval requests, passes through to the original CLI. Existing custom CLI routes and unowned launcher files are preserved. A running App retains its existing launch environment. Use the image panel's explicit restart when that App has not loaded the host, then use a new chat if the existing chat lacks the tool. CCDX does not forcibly restart the App. Native built-in image tool availability still depends on the installed client and thread. A successful direct API request alone does not establish visible App behavior.

The WebUI’s image switch is on by default and pauses or resumes new requests. A previously saved off choice is preserved. Available GHC image models appear below the switch; multiple models use one radio selection. The same image purpose appears in Model sources and Codex model configuration. Image models stay out of Codex’s conversation-model picker and conversation default selection. Saved pause choices survive upgrades, and active calls may finish. The CLI uses the same preference:

```bash
ccdx app codex image status
ccdx app codex image check
ccdx app codex image repair
ccdx app codex image open
ccdx app codex image dock status
ccdx app codex image dock enable
ccdx app codex image dock repair
ccdx app codex image dock disable
ccdx app codex image models
ccdx app codex image select --id gpt-image-2.5-flare
ccdx app codex image enable
ccdx app codex image disable
```

`enable` and `disable` change only the image preference; the GitHub account and selected model are retained. `models` reads the running service's available image catalog; `select --id` saves one advertised GHC image model. `status` can fall back to local configuration when the service is stopped, without a model request. The old `setup`, `remove`, `pause` and `resume` image commands are retired. GitHub must remain enabled and allowed for Codex, regardless of which source supplies the conversation model.

The selected image model is stored as `clients.codex.image_model` in CCDX's connections configuration. Codex model configuration and sync previews include this image selection, while native client configuration retains a conversation model as its `model`. Native Images requests use the saved image selection through the existing gateway address. No unsupported image-model setting is written into Codex TOML. A saved image model that disappears from the available catalog fails explicitly rather than switching models.

Requests accept one generated image, `auto` or the three existing sizes (`1024x1024`, `1536x1024`, `1024x1536`), `auto`/`low`/`medium`/`high` quality, and `auto`/`opaque`/`transparent` backgrounds. Edits accept one to five inline PNG, JPEG or WebP images, each at most 10 MiB. Remote URLs, ChatGPT file IDs, masks, GIF output and unrecognized fields fail explicitly. Output is bounded at 32 MiB per image. Upstream capabilities remain authoritative; unsupported options fail without silently changing the requested operation or model.

Both routes require native local clients and JSON, reject browser Origin headers, share request-body admission, enforce at most two active image operations, and propagate cancellation. Prompt text uses the existing local masking policy; pixels are outside text masking’s scope. CCDX uses a 180-second deadline and never retries image inference or follows redirects. Usage and operation counts use the existing status/usage paths without logging prompts or pixels.

The old external image provider, Qwen-specific generation/editing, `/mcp/image`, adapter-held edit IDs, image setup form and skill/helper installer are retired. `/mcp/image` returns HTTP 410, including cached calls from old tasks. Startup deletes the old `image-provider.json` credential without reading it and removes recognizable CCDX-owned MCP configuration and unmodified guidance. Customized declarations and modified guidance are preserved with a warning; review them manually. Existing image files remain user artifacts and are never deleted by retirement. Core startup remains available if optional legacy cleanup cannot complete.

## Security

- CCDX binds to loopback by default. Non-loopback hosts are rejected unless `CCDX_ALLOW_LAN=1` is set explicitly.
- Enabling LAN binding exposes a Copilot-backed API to other reachable machines. Provide your own host firewall and network isolation; do not expose the listener to an untrusted network.
- Inference POSTs reject any browser `Origin` header before reading the body or contacting upstream, including simple `text/plain` requests. Native Codex/Node requests without Origin and deliberately enabled native LAN clients keep their existing access. This is not authentication or protection against untrusted local native programs.
- Explicit auth tools store GitHub OAuth credentials at `~/.local/share/ccdx/github_token`, with precedence over the compatible legacy `~/.local/share/copilot-api/github_token` store. Short-lived Copilot service tokens remain in process memory and are refreshed as needed. First-time local discovery hands its verified service token to the startup client when the saved credential and account match and more than a minute of validity remains, avoiding a duplicate exchange. Existing cached tokens, refreshes in flight and account bindings are retained. See Account and repair tools for safe replacement/sign-out behavior.
- Native image requests use the existing GitHub credential. The retired independent image credential is removed during legacy cleanup.
- Runtime status and usage records retain metadata by default; explicitly enabled HTTP error excerpts can contain private context. Diagnostic logging records status and error messages; it is not a general redaction layer for arbitrary error text. See Debug logging before sharing logs.
- Request/response bodies, request-admission queues, retained history, image work, SSE buffers, log queues, retries, and shutdown have explicit limits. These component limits are not a single process-wide memory ceiling; completed image files are persistent user artifacts, not an automatically evicted cache.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `ADAPTER_HOST` | `127.0.0.1` | Adapter host; only loopback hosts are allowed by default |
| `ADAPTER_PORT` | `2026` | Adapter port |
| `CCDX_ALLOW_LAN` | unset | Set to `1` to permit a non-loopback host such as `0.0.0.0`; this exposes the Copilot-backed adapter beyond this machine |
| `CCDX_MAX_BODY_BYTES` | `67108864` | Maximum compressed request-body size by default; overrides the saved Codex compressed request limit. An explicit value also caps uncompressed requests |
| `CCDX_MAX_DECODED_BODY_BYTES` | `134217728` | Maximum uncompressed or decoded request-body size |
| `CCDX_MAX_INFLIGHT_BODY_BYTES` | `33554432` | Per-pool byte budget for raw bodies, decoded bodies, and materialized response history; overrides the saved shared request-body setting. A larger item runs exclusively in its pool |
| `CCDX_MAX_UPSTREAM_CHAT_RESPONSE_BYTES` | `67108864` | Maximum buffered successful Chat Completions response used by the internal Responses compatibility path |
| `CCDX_MAX_UPSTREAM_RESPONSES_RESPONSE_BYTES` | `268435456` | Maximum buffered successful native Responses or compact response; streaming Responses use bounded backpressure |
| `CCDX_MAX_QUEUED_REQUESTS` | `16` | Maximum body requests waiting for shared byte admission |
| `CCDX_REQUEST_QUEUE_TIMEOUT_MS` | `120000` | Maximum wait for request-body admission before returning `503` |
| `CCDX_REQUEST_BODY_TIMEOUT_MS` | `120000` | Maximum time to receive and decode a request body before returning `408` |
| `CCDX_MAX_UPSTREAM_BODY_BYTES` | `31457280` | Strict upper limit for forwarded Responses and Antigravity Copilot Chat generation payloads. Larger payloads are adapted locally or rejected with `413` |
| `CCDX_MAX_SSE_BUFFER_BYTES` | `8388608` | Maximum buffered bytes for one unterminated upstream SSE line or event |
| `CCDX_UPSTREAM_TIMEOUT_MS` | `120000` | Per-phase timeout for Responses/Messages preparation and non-streaming upstream requests |
| `CCDX_ANTIGRAVITY_COPILOT_TIMEOUT_MS` | `unset` | Startup override for Antigravity Copilot generation through response headers. If unset, use the saved value, an explicit `CCDX_UPSTREAM_TIMEOUT_MS`, or 180 seconds. |
| `CCDX_COPILOT_CONNECT_TIMEOUT_MS` | `30000` | Copilot inference connection budget, including proxy tunnel and TLS setup. Accepts `1000`–`120000` milliseconds. Existing proxy bypass and certificate validation apply. |
| `CCDX_STREAM_HANDSHAKE_TIMEOUT_MS` | `120000` | Timeout while waiting for upstream streaming response headers |
| `CCDX_STREAM_IDLE_TIMEOUT_MS` | `120000` | Maximum idle time between upstream streaming body chunks. When set at startup, also locks Antigravity Copilot stream idle timeout (which otherwise defaults to 300 seconds or its WebUI setting). |
| `CCDX_UPSTREAM_RETRIES` | `2` | Retries for safe requests and clearly pre-connect POST failures; capped at `5` |
| `CCDX_ANTIGRAVITY_ZERO_DELIVERY_RETRIES` | `2` | Cap on retries for eligible Copilot stream resets before Antigravity receives turn content. Set to `0` to disable. Accepted range is 0–5. |
| `CCDX_UPSTREAM_RETRY_DELAY_MS` | `300` | Initial upstream retry backoff in milliseconds; capped at `5000` |
| `CCDX_AUTO_REVIEW_MODEL` | saved selection or `gpt-6.1-sol` | Copilot Responses model used for Codex Auto-review; overrides the interactive selection |
| `CCDX_LOG_PATH` | unset | Record diagnostic logs independently of quiet terminal presentation; set to `1` for `~/.local/share/codex-copilot-dx/debug.log` |
| `CCDX_LOG_LEVEL` | `info` | Set to `debug` for upstream attempts, status codes, retry causes, and timings |
| `CCDX_HTTP_ERROR_DETAILS` | unset | Set to `1` on a new service to retain redacted HTTP error excerpts (500 characters) in bounded memory; review before sharing, no file logging is enabled |
| `CCDX_LOG_MAX_BYTES` | `16777216` | Rotate the debug log at this size and retain one `.1` backup; set to `0` to disable rotation |
| `CCDX_TERMINAL_ANIMATION` | auto | Allow the selected animation in the fixed interactive status region during business activity; set to `0`, `false`, `no`, or `off` to disable |
| `CCDX_IMG_MAX_DIM` | `2048` | Maximum long edge in pixels for image downscaling |
| `CCDX_IMG_QUALITY` | `82` | Initial WebP quality for image re-encoding |
| `CCDX_IMG_MIN_BYTES` | `100000` | In-bounds images smaller than this skip re-encoding; oversized dimensions still trigger an optimization attempt |
| `CCDX_IMG_CONCURRENCY` | `2` | Global concurrent image-optimization tasks; values above `12` are capped |
| `CCDX_IMG_MAX_INPUT_PIXELS` | `40000000` | Sharp's per-image decode limit; an optimization failure retains the original image, subject to the overall forwarded-body limit |
| `CCDX_IMG_CACHE_MAX_BYTES` | `67108864` | Process-local byte ceiling for cached image transforms; set to `0` to disable the cache |
| `CCDX_DISABLE_IMG_OPT` | unset | Set to `1` to disable image optimization |
| `CCDX_AUTO_LAUNCH` | saved preference, off | Explicitly override automatic Codex opening; `1` enables, `0`, `false`, `no`, or `off` disables |
| `CCDX_CODEX_VISUALIZE` | unset | Set to `1` to enable inline Visualize guidance. A previously saved Visualize preference takes precedence. The CCUI switch controls CCUI separately. For a macOS LaunchAgent, set the environment default when running `ccdx service install`. |
| `CCDX_GITHUB_TOKEN` | unset | Explicit GitHub Copilot OAuth token to validate and import before Device Flow |
| `CCDX_GITHUB_TOKEN_PATH` | unset | Explicit file containing a GitHub Copilot OAuth token |
| `CCDX_GITHUB_TOKEN_PATHS` | unset | Multiple token files separated by the platform path delimiter (`:` on macOS, `;` on Windows) |
| `CCDX_GITHUB_LOGIN` | saved account | Require automatic discovery and recovery to use this GitHub login |
| `CCDX_DISABLE_TOKEN_DISCOVERY` | unset | Set to `1` to skip local token discovery and use the saved token or Device Flow |
| `CCDX_TOKEN_LOCK_TIMEOUT_MS` | `600000` | Maximum time to wait for another process to finish GitHub token login or import |
| `CCDX_TOKEN_LOCK_STALE_MS` | `900000` | Minimum age for stale-lock recovery; a lock with a live owner is not removed |
| `CCDX_EXISTING_ADAPTER_TIMEOUT_MS` | `500` | Timeout for detecting an already-running local adapter during startup |
| `CCDX_MODEL_REFRESH_TIMEOUT_MS` | `5000` | Timeout for Copilot model refresh or live Auto-review model lookup |
| `CCDX_MODEL_REFRESH_INTERVAL_MS` | `7200000` | Periodic model refresh interval; `0` disables periodic refresh, while startup cache/refresh behavior still applies |
| `CCDX_RESPONSE_HISTORY_MAX_BYTES` | `67108864` | Higher-precedence total in-memory byte budget for locally expanded Responses history; `ccdx doctor cache --limit` provides a persistent 16–1024 MiB setting when this is unset |
| `CCDX_RESPONSE_HISTORY_MAX_ENTRIES` | `4096` | Maximum stored incremental Responses history nodes |
| `CCDX_USAGE_PATH` | `~/.local/share/codex-copilot-dx/usage.jsonl` | Local JSONL token-usage log |
| `CCDX_USAGE_MAX_BYTES` | `33554432` | Rotate the usage log at this size; older backups enter the verified archive. Set to `0` to disable rotation |
| `CCDX_DISABLE_USAGE` | unset | Set to `1` to disable usage logging |
| `CCDX_SHUTDOWN_TIMEOUT_MS` | `5000` | Time to drain active HTTP connections before forcing shutdown |

Antigravity starts the body deadline after queue admission. One-shot Copilot generation releases request-body memory when the transport finishes writing it. Compression retains reusable input through recovery until the final response opens. Response restoration retains its own request state until completion. Queue exhaustion or timeout returns `503`; a body timeout returns `408`; upstream and compaction timeouts return `504`. Client cancellation releases queued or active reservations. An HTTP success with no Copilot stream body returns `502` before CCDX opens its response stream.

## Usage logging

When upstream responses contain usage fields, CCDX records token counts, model names, API surface, and response IDs in `~/.local/share/codex-copilot-dx/usage.jsonl`. It does not record prompts, completions, tool arguments, or image content.

```bash
ccdx usage
```

The summary reads the current log, the last rotated backup, and verified compressed archives. Rotation preserves the outgoing backup before replacing it. The archive retains up to 365 days and targets 256 MiB; an oversized latest segment is preserved. Usage trends start at the first retained date within the selected range. The activity calendar retains the full date grid and distinguishes unavailable days from zero usage. The CLI and Web UI report possible write gaps and unreadable archives.

Open **Settings → Other → 2026 Annual report** or visit `http://127.0.0.1:2026/report2026`. `/#report2026` opens the same page. The report uses only usage records retained on this device and shows the covered dates. The optional display name is saved locally and excluded from the model input.

After you choose **Generate report**, CCDX saves a one-time reservation for the local profile and report year, then sends summary statistics to the default Codex model in one request. It saves the generated text or uses a local message if the call fails or is interrupted. Opening the report again, changing models, or restarting CCDX uses the saved result. For reports generated before 1.8.10, CCDX displays revised closing messages based on the saved aggregates without rewriting the report or calling a model.

M365 preserves system instructions at their original mid-conversation position. This avoids moving each new reminder ahead of the already cached history. Other Claude App API endpoints keep legacy behavior unless the model's `mid_conversation_system` capability is explicitly true. A false override selects legacy hoisting; Responses and Chat use their existing paths. This preserves instruction priority rather than converting system messages to user text.

Messages input is the sum of Anthropic uncached input, cache-read and cache-creation tokens. Cache creation is new input, not a cache hit; output tokens, including thinking output, are not added to the cache-hit denominator. M365 follows this same protocol accounting. Cache writes are shown separately when reported; missing write counts remain unknown. Stream usage updates replace cumulative counters, preserve earlier values when a later field is null or absent, and retain explicit zero. Each gateway request writes at most one usage row; forwarded usage is unchanged.

CLI/TUI, WebUI totals and daily analytics use the same paired evidence for cache rates. Aggregate JSON exposes `cache_hit_known_requests`, `cache_hit_unknown_requests`, `cache_hit_input_tokens` and `cache_hit_read_tokens` so the rate and its coverage can be checked. `~` marks incomplete coverage; a rate without a positive known input basis remains unknown. Historical logs are re-aggregated without rewriting their records, and unknown cache values are never filled with zero.

Usage writes are asynchronous and batched under the existing cross-process rotation lock. Pending and in-flight records share a 4096-record / 4 MiB ceiling. If either ceiling is reached, new excess records are dropped with a warning and a status counter; inference does not wait or retry. Normal records and per-record rotation boundaries are unchanged. The bounded shutdown flush remains 1.5 seconds; disk failures and shutdown deadlines can prevent persistence, so usage is diagnostic rather than a billing ledger.

On Windows, asynchronous lock acquisition retries a transient `EPERM` within the existing lock deadline. It does not replay a protected write or remove another live owner's lock; persistent denial retains its original error.

Repeated plain usage summaries reuse one bounded entry when retained files are unchanged, with the existing two-second recent-write guard and 256 KiB/128-group limit. Dashboard analytics keeps up to two independent aggregate checkpoints within 2 MiB. Its first read scans the retained logs and archive segments. Later reads apply only append batches witnessed by this process under the existing write lock, with a 256 KiB pending-delta limit per checkpoint. Another process's writes, rotation, truncation, replacement, incomplete tails, warnings, future/undated records and oversized results fall back to a complete read. Queries remain scoped by source, time zone and local date; returned results are cloned and identical concurrent reads share work. The asynchronous writer supplies file-version evidence only while analytics checkpoints exist. There is no persistent index, background poll or added model request.

Diagnostic redaction removes Basic authorization payloads and URL userinfo, and consumes escaped quotes inside sensitive JSON fields. Ordinary Basic-related prose, safe host/path information and error codes are retained. These protections apply to existing failure/status/debug diagnostics, not forwarded requests or upstream response bodies. They do not make arbitrary upstream prose guaranteed safe to share.

## Debug logging

Set `CCDX_LOG_PATH=1` to record diagnostic logs independently of quiet terminal presentation to `~/.local/share/codex-copilot-dx/debug.log`, or provide a custom path. Add `CCDX_LOG_LEVEL=debug` for upstream attempts, retry causes, status codes, and timings. The adapter does not deliberately dump request/response bodies or authorization headers. File diagnostics redact common credential forms and labelled content echoes, but this cannot identify every secret in arbitrary external prose; review logs before sharing them. Leave file diagnostics disabled for routine use. Use request details or a targeted one-shot capture before enabling debug logging. File writes are asynchronous and batched with a 4096-record / 2 MiB pending-and-in-flight ceiling. Overflow drops excess file records with one warning and a status counter; terminal output continues. CLI exit paths flush for at most 1.5 seconds. `ccdx doctor config` bypasses file logging entirely.


## Large histories and images

Long computer-use sessions can accumulate screenshots that are sent again on later turns. This can increase local preparation time, upstream handshake latency, and the chance of a `413 Payload Too Large` response.

The response-history cache is process-local and byte/entry bounded. Ordinary adapter restarts discard it; verified opt-in nightly handoff is the exception described below. Without such a handoff, a `previous_response_id` stored only in that process becomes unavailable. CCDX does not persist conversation history to disk. Near-limit status diagnostics report the largest tree and actual lookup misses, but do not recover an already evicted ID or change the cache budget. Clients can still submit explicit history in the request body, subject to the same limits.

CCDX attempts to downsample inline base64 images to model-appropriate pixel bounds, with a 2048 px long-edge fallback, and initially encodes them as WebP quality 82. It never replaces an image with a larger encoding and uses one global concurrency limit across direct images and function/custom-tool outputs. GIFs and non-inline references are not re-encoded. An encoding/decode failure keeps the original image; the final request-byte limit still applies.

The final serialized UTF-8 body is measured before forwarding. Above the configured limit, unique source images are processed largest-first from their originals at quality 75 / 1600 px and then quality 65 / 1280 px, stopping when the body fits. If necessary, the forwarded view omits older duplicate images, historical tool images, other historical images, and finally old tool outputs while preserving current input and tool-call skeletons. Requests that still do not fit receive a structured local `413`.

Completed image transforms are reused from a byte-bounded process-local LRU cache, and concurrent requests for the same transform share one encode. Failures are not cached and request cancellation remains isolated.

The visual-history pressure pass does not omit images while there are at most 24 historical images and the expanded body is at most 18 MiB; normal image encoding and other limits still apply. Above either threshold, this pass preserves current-turn images and keeps up to 16 recent historical images, targeting 16 MiB. The separate image-count and total-body limits remain in force. After an eligible large-visual-history preparation, handshake, upstream timeout, or HTTP `408`, the next retry uses an 8-image, 10 MiB recovery window for ten minutes. Two successful requests or a successful compaction clear recovery mode. For full-history requests with a session identifier, the timeout recovery window is scoped to the upstream route. CCDX never transparently repeats an ambiguous timed-out POST, and it does not delete local history.

CCDX caps each forwarded request at 50 images or the model's lower advertised limit. Older duplicates and historical images are dropped first, while local history remains complete.

For Responses requests forwarded through Chat Completions, an upstream HTTP `413` on inline images can trigger up to two smaller attempts before the client receives any response. CCDX tries smaller image encodings and can omit historical screenshots. It temporarily remembers the accepted size for that route and conversation. Text-only body-size rejections retain HTTP `413`, and the configured hard limit still applies.

A confirmed upstream context overflow on a streaming Responses request reaches Codex as a terminal `response.failed` event with `context_length_exceeded`. This also applies when CCDX uses Chat Completions upstream. Codex can then compact on the next turn. Request diagnostics retain the upstream HTTP status. Non-streaming Responses errors retain their HTTP status and receive the canonical JSON error code for confirmed overflow.

A confirmed context-overflow `413` takes the context error path before image adaptation. If the source reports a prompt limit when it rejects a compression request, the gateway can use that limit to size recovery when catalog metadata is missing.

For `/v1/responses/compact`, CCDX sends one terminal `compaction_trigger`, validates completed compaction state, and preserves the complete returned window as the canonical next context. Only a validated window becomes a new local history root. Existing older branches remain available until normal history eviction.

Changing the model or transport of a continuation can require removing incompatible encrypted history from the forwarded request. A specific upstream encrypted-state verification failure can also trigger one sanitized retry, including when a nominally successful HTTP response ends with `response.failed`. CCDX withholds only the pre-output prelude of an encrypted continuation while evaluating that terminal event; it never retries after visible model output, so it cannot duplicate an already-started answer. Unrelated failures are not retried. CCDX does not decrypt that state locally.

Native Responses forwards Codex `agent_message` items unchanged. When a model requires Chat Completions, CCDX frames them as messages from another agent, not human input or approval, retaining author/recipient, typed text/refusal/reasoning and representable image/screenshot content. Content unsupported by Chat, including file, audio or opaque encrypted parts, receives an explicit compatibility error instead of being serialized into ordinary text. This projection does not introduce another model request or change native Responses, Fast, Auto-review or compaction routing.

Encrypted-state cleanup preserves complete agent messages, including their sealed task body. An upstream refusal never authorizes removing that task body to retry only its visible header.

GitHub Copilot's `gemini-4-carbon` uses Chat Completions. CCDX maps Codex custom,
namespaced and client-side tool-search calls to function tools and restores their
original identities in the reply and conversation history. The upstream receives
ordinary function tools; free-form grammar constraints are included in the tool
description rather than enforced by the Chat protocol. Other models retain their
existing routing and compatibility checks.

For Carbon, input `additional_tools` and client `tool_search_output` declarations take effect in order. A later loaded definition replaces the same type/namespace/name without changing its original offered slot or alias. Explicit tool-choice restrictions still apply; conflicting definitions inside the initial tool list remain invalid.

On the existing Responses-to-Chat route, per-model catalog flags under `capabilities.supports` control cache forwarding. `cache_control: true` preserves caller cache controls; `prompt_cache_breakpoint: true` preserves explicit breakpoints and maps caller cache controls to explicit breakpoints without inventing a TTL. `prompt_cache_options: true` separately permits caller request options. Messages keep their order, including marked system messages. Unmarked requests and undeclared fields keep their existing behavior. Native Responses and Messages retain their own cache fields. These controls do not establish a measured cache hit or latency benefit.

Carbon's standalone web search uses the current GitHub Copilot account. Only
search queries and requested constraints are sent to its search endpoint; the
conversation input and ChatGPT credentials are not forwarded. With live web
access, CCDX reads public documents from the local machine using a verified
connection address for each redirect. Page reads use the configured proxy when
applicable and carry no Copilot credentials. Cached mode returns indexed excerpts. Page reads
are limited to the first 20,000 characters, and image/literature search, PDF
screenshots, finance, weather and sports are not supported. Search references
are process-local and may expire; date restrictions are not guaranteed. A
configured domain policy that cannot be enforced is rejected. Local privacy
masking applies to the search commands when enabled.

After the stream handshake succeeds, stream liveness uses the idle timeout rather than the expired handshake deadline. Eligible HTTP-200 failure recovery acquires a bounded preparation budget and history admission before rebuilding its payload, then releases those reservations when the retry opens upstream or fails. Normal streams still release preparation admission after their response headers arrive.

Messages and token counting stop the body-upload timer after JSON is read, then
use `CCDX_UPSTREAM_TIMEOUT_MS` for preparation. A preparation timeout returns
`504 messages_prepare_timeout`; a slow body upload remains governed by its own
body timeout. Upstream dispatch starts the existing handshake/non-streaming
budget, and counting keeps its shared dispatch deadline across capability waits.
Cancelling a manual API credential waiter returns promptly without cancelling
other callers or forwarding after a late credential result. The shared OS secret
read may finish under its existing ten-second bound. No new timeout setting or
inference retry is added.

Downstream backpressure waits also observe cancellation and the stream deadline. A client that stops reading cannot retain the pending stream indefinitely after timeout; CCDX closes that connection without retrying its request. Final error-frame delivery has a separate one-second maximum drain wait.

Successful streaming responses are accepted only when the upstream body is SSE and reaches its protocol terminal event. Unexpected EOF becomes a protocol-native stream error, and repeated blank tool-argument deltas are stopped per tool call. Allowlisted rate-limit, retry, model, trace, and upstream request-ID metadata are forwarded; cookies, authorization, body-length, and encoding headers are not.

Responses stream errors, including untyped upstream error frames and interrupted streams, end in a `response.failed` event carrying the failure message. Missing response IDs and creation times are supplied locally. After a successful Claude `message_stop`, the client response ends immediately; CCDX reads toward upstream EOF to allow connection reuse. The reader is canceled after one second or when received tail bytes exceed 64 KiB; the last chunk can exceed that threshold. Errors and cancellation also close the reader.

Responses, Chat fallback, Messages and local response restoration accept LF, CRLF and CR SSE line endings. Existing comment heartbeats, upstream timeouts, retry eligibility, output and usage remain unchanged.

CCDX keeps each native Responses message on its first upstream ID when Copilot changes that ID during streaming. Message deltas, completion events, and cached history stay consistent, addressing this cause of duplicate live messages in Codex App. Tool identities, reasoning/encrypted content, message phases, and speed-tier routing are unchanged by this ID normalization. Stable events retain their original SSE bytes; changed events are rewritten with bounded, backpressured streaming.

Newer Codex App builds can advertise an `image_gen` namespace that already exists upstream. CCDX removes that exact conflicting client tool before forwarding and retries once only when Copilot explicitly reports an image namespace collision. Image input and screenshot optimization remain enabled.

## Development

Run `npm run verify` for unit tests, streaming smoke, resource budgets and package checks. Native Windows and macOS CI verifies installers, credential/configuration ownership, client protocols and the browser UI. Keep inference tests synthetic unless an online probe is explicitly requested. Release evidence stays in dated release notes; architecture proposals are separate from implemented guarantees.

## License

MIT

## Common environment controls

| Variable | Use |
| --- | --- |
| `ADAPTER_HOST` | Listener host; default loopback |
| `ADAPTER_PORT` | Main listener port; default 2026 |
| `CCDX_AUTO_LAUNCH` | Override saved automatic Codex opening; default off |
| `CCDX_M365` | Set to 0 to disable the company source for this run |
| `CCDX_USAGE_PATH` | Recorded usage file path |
| `CCDX_LOG_LEVEL` | Optional diagnostic logging level |
| `CCDX_LOG_PATH` | Optional diagnostic log path |

Internal supervisor and installer environment fields are not user settings.

## Diagnostic and usage read bounds

Diagnostic presentation omits input longer than 16,384 UTF-16 code units before normalization or credential scanning. Ordinary identifiers/messages retain budgets of 200/500 UTF-16 code units (400 for operation details), clipped only at complete surrogate boundaries. Oversized diagnostics retain structured status, error and request identifiers; original HTTP/SSE payloads are not changed. The general-purpose credential recognizer keeps its original semantics.

Usage queries share a bounded aggregate checkpoint only when file identities, filters, time zone and calendar date match. Only appends witnessed inside CCDX's writer lock can advance it incrementally. Other-process writes, rewrites, replacement, rotation and unsafe tails trigger a full read. Custom warning callbacks bypass sharing. Cancelling one waiter does not stop another waiter.

## Local masking

Settings → Local masking is off by default. Enabling it downloads the optional local component and AstrLink Guard 0.1.3, verifies their checksums and loads the model before activating protection. The npm package and ordinary installation do not contain model weights or require Go, Python or CUDA. The model and tokenizer total 38,958,270 bytes; the executable and optional macOS acceleration cache require additional space. Component upgrades stage in a separate version directory. A verified compatible older component keeps serving during a failed download; the staged component takes over at an idle detection boundary. Model weights with matching checksums are reused.

Covered text includes conversation instructions, message text, tool results, tool argument values and tool descriptions on Responses, Chat and Messages routes. Protocol identifiers, tool schemas, authentication headers, signed thinking and encrypted reasoning retain their current behavior. Masking cannot retroactively remove data already sent to a service or control an agent's file/tool permissions. Personal-information detection is a separate opt-in. Detection can miss values or mistake ordinary text.

With local masking enabled, Settings → Local masking → Mask text inside images (OCR) controls inline image redaction. It defaults to off, including for existing text-masking installations. It covers supported embedded images on Responses, Chat Completions, Messages and Antigravity routes. Remote image URLs and file IDs are passed through. Apple Silicon uses Apple Vision and Windows x64/ARM64 uses Windows OCR. Auto uses the verified PP-OCRv6 model when downloaded and otherwise uses system OCR. Intel Macs retain text masking. Strict stops the request before dispatch if a covered image cannot be checked. Balanced preserves the unread image and records the reason in local diagnostics.

Rules and a local model replace detected values with stable placeholders. Replies and tool arguments restore their values before delivery. The placeholder seed is private local configuration; original-value mappings live only with the request and are never added to CCDX logs or backups. A restart retains the seed, not the mappings. Local history keeps client-visible text rather than placeholders.

Tool data is interpreted in its own context: ordinary argument fields named `id`, `signature`, `data` or `type` are restored, while protocol identifiers and signed blocks remain unchanged. JSON-encoded Responses and Chat tool arguments retain their numeric values, including integers beyond JavaScript's safe range, when masked or restored. Streaming restoration retains SSE event metadata and restores Responses custom-tool text across fragments. Incomplete parameters are discarded when the upstream emits a failure rather than replacing that failure with a restoration error.

Each request pins its masking policy, including compatibility retries. Strict is the default. It waits up to 15 seconds for both rules and local AI to finish. A plan with at least one 16 KiB batch of uncached or in-flight text, or more than one pending native window, gets up to 60 seconds (45 seconds for Antigravity on Windows). Strict rejects a check that cannot finish before contacting the provider. Balanced always applies rules to all covered text and checks the most recent text first with local AI. It can send with rules-only protection for any text the model could not finish after 15 seconds, on queue saturation, or on a recoverable engine availability error. After a timeout, Balanced uses a two-second wait for the next minute. The settings control asks for confirmation before switching from Strict to Balanced. Submitted native batches finish and remain reusable; callers share in-flight work, and unused queued work stops. The 1.3.13 component reuses exact natural token-window predictions. Independent short CPU sequences run in bounded groups, with at most 512 total tokens including sequence markers and 16 KiB text. Each sequence keeps its tokenization, positions, attention and quantization scale; fields are not joined into a shared context. A single uncached CPU sequence uses the regular CPU path. CPU batch-group and computed-window counts are exposed in the existing status metadata. Sparse non-O labels and exact scores use a separate 4 MiB/5,000-entry memory cache; original tokenization, window overlaps and current-text byte offsets are unchanged. Up to two text batches run concurrently, toward 16 KiB or 64 entries, keeping a larger individual text whole. Exact completed texts retain hot aliases. When the last waiter leaves, supporting components finish current windows, cache them and acknowledge cancellation before releasing the native slot. A waiter joining during cancellation resumes after acknowledgement; older compatible components finish whole batches as before. Strict only uses complete checks. A native job retains its five-minute deadline and the native eight-job/16 MiB limits; the detection queue adds a 16 MiB/8,192-entry bound. Cache metadata remains within 5,000 entries/4 MiB, without storing detection history on disk. Cold-check cost and recovery are measured separately from hot reuse. Fully cached checks do not create native-work wait timers or cancellation listeners; they still honor caller cancellation before returning. CPU intermediate matrices are cleared before a workspace is reused. The 1.6.8 CoreML component uses two exclusive C-owned input slots per model. It clears used rows after a successful prediction and clears the full input buffer after a prediction failure. CoreML retains no Go input pointers.

Streaming restoration emits argument fragments incrementally with JSON string escaping, keeps protocol identities and signed state opaque, and validates completion against argument snapshots or incremental JSON syntax. Only unfinished placeholder tails and structural metadata are retained; raw argument bytes per channel remain capped at 8 MiB, retained tails/metadata/validator state at 32 MiB and active channels at 1,024. Added tail deltas preserve increasing Responses sequence numbers. An incomplete or failed upstream response does not manufacture a completed tool call. Successful frame bytes remain unchanged when restoration is unnecessary. A timeout or busy check reports that nothing was sent, with `Retry-After` for temporary waits. Model readiness, the latest check and the latest protected reply are separate. WebUI and `ccdx config privacy status` report pending detection and reply-restoration errors; the CLI retains explicit enabled/disabled values, while graphical switches omit duplicate normal-state labels; request details retain bounded error/event/channel codes and buffer quantities, never their values. A loaded model or HTTP 200 does not establish that a request or client tool completed.

Requests requiring no replacements use the original body. For large text checks, the full runtime status reports numeric scanning, detection (including queue wait), and merging durations in `local_privacy.last_check.timing`. The status contains no request text.

Turning masking off affects subsequent requests. Existing protected replies keep their restoration mappings until they finish. The downloaded component can then be deleted separately. Settings reset backs up and resets masking choices while keeping accounts, model selections, client connections, images and prediction access. Older settings backups inherit masking off.

The privacy panel displays the current version’s cache usage and reports older shared caches separately. Clear Cache removes cached detections and compiled files in the `privacy-v2` directory. The current engine can rebuild its compiled cache after clearing or on first use after upgrade. Removing the engine removes the current installation. Both actions preserve the older shared `privacy` directory for older CCDX instances. Existing model weights and components can be reused after verification. On macOS, CCDX also reclaims obsolete or over-budget managed CoreML and E5RT files. Removing a whole cache directory requires exclusive access so installations with an active shared lease remain protected.

Encrypted detection cache persistence is off by default. Set `CCDX_PRIVACY_PERSIST_CACHE=1` to enable it or `CCDX_PRIVACY_PERSIST_CACHE=0` to force it off. The bounded cache stores encrypted detection results without storing conversation text. A cache entry is usable only with the model revision and component version that produced it.

WebUI controls and `ccdx config privacy` use the same preparation transaction. While the service runs, `config set privacy_enabled true/false` and the personal-information preference use these same controls. Offline preference writes and backup restoration retain saved intent; they do not prove model readiness or download a missing model. Unavailable configured protection holds requests back. Use Enable/Retry or `config privacy enable` to prepare it.

Try locally sends sample text only to the local component. Request records show the number of replacements and elapsed local-check time, never the original values. Initial setup failures keep protection off; failed component upgrades retain verified compatible protection. Strict refuses covered requests when protection is unavailable. Balanced can continue with rules for recoverable native-engine failures. Downloads retain the selected npm's proxy, certificate and offline policy, with no automatic policy relaxation or alternate downloader.

Privacy failures have a separate local diagnostic origin. Response-restoration failures report that the response was stopped; request-check failures report that nothing was sent. When the latest Messages input explicitly contains failed tool results, request details show their count without retaining their content. HTTP success describes the model response, not proof that a client executed its tools successfully.

The optional component targets v1.7.4 on Windows and Apple silicon (including optional inline image OCR and visual redaction, advertised via worker `image_masking` capability; optional PP-OCRv6 is Windows-only while macOS uses Apple Vision natively) and v1.3.13 (text-only) on Intel Macs (`darwin-x64`). Verified older components, including 1.3.10, 1.6.16, 1.7.0 and 1.7.3, retain their existing masking behavior while an upgrade downloads or if a component upgrade cannot be completed. ABI 1 is unchanged; window reuse, advisory window plans, acknowledged cancellation and inline image OCR/redaction are advertised capabilities. Plans contain only text indices and window counts, never request text. On Apple Silicon with Neural Engine placement, the 1.6.16+ component uses a 512-token program and tries the smallest available 64-, 128-, 256-, or 384-token program that fits. Compact programs open or compile in the background. The primary program remains available while they prepare. Native CI checks cold detection, startup-plus-cold cost, legacy-to-target component upgrade and synthetic image OCR redaction. Verified 1.3.6 and 1.3.9 installations remain compatible. New component receipts bind their protocol ABI and model revision before older versioned components can be reused. On Intel Macs where CoreML selects CPU, windows below 128 tokens use the existing native int8 reader; longer windows, GPU, Neural Engine and ARM selection retain their prior policy. Its source and license notices are in `native/privacy-guard` and `src/privacy-notices.txt`. AstrLink Guard model files use their publisher's Apache-2.0 license.

Hosted CI timing comparisons report cold, startup-plus-first-check, append and hot-check observations without blocking publication. Fixed-machine paired comparisons block publication: cold/startup permits +10%; append requires its 95% paired interval upper bounds to meet both +5% and +0.5 ms; hot reuse keeps the existing zero-slowdown and A/A repeatability rule. Both append limits must pass independently; neither is waived by A/A noise. Classifier correctness, byte verification and reuse assertions remain blocking. Real-use request records expose local-check duration and errors for observation after upgrading; fixed-machine results do not establish sustained real-use performance.

Usage tables and analytics model selectors display the current saved name for a configured custom API source. Filtering and aggregation retain the stable provider/model keys. Renaming a source updates its label without merging records; a deleted or unknown source keeps its ID. Existing historical records are not rewritten.

For a JavaScript-only privacy change with unchanged native component bytes, `scripts/privacy-candidate-replay.mjs --baseline-commit FULL_SHA --reuse-component-path true` compares the complete baseline source and reuses the same verified executable path, matching the installed component lifecycle. The original workloads and paired policy stay unchanged. Both variants use production waits. Run a qualified A/A control before A/B; unqualified controls do not establish a regression or a pass.
