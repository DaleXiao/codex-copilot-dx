# Architecture boundaries

CCDX is one local Node service with client-specific protocol surfaces and isolated
upstream providers. GitHub is the default Codex provider; Microsoft 365 and explicit manual API connections are optional.
Client integration, image tools and the dashboard are not a general plugin framework.

`bin/cli.mjs` handles short commands before it imports `foreground-service.mjs`.
The foreground service owns startup, hot-update handoff and shutdown. The
adapter dispatches the native model catalog to `adapter-models-route.mjs` on
demand. Responses request preparation applies the selected history boundary
in `responses-route-preparation.mjs`. `responses-sse.mjs` owns bounded event
framing and terminal inspection, while `responses-proxy.mjs` owns upstream
attempts, client delivery and usage settlement.

The dashboard loads its selected language before the shell. English can load
the Chinese dictionary on demand. Page scripts for usage, request visualizers,
account tools and advanced settings load at their existing navigation entries.
Styles, routes and user preferences keep their original ownership. The terminal
reuses formatted static lines across animation frames. A scan of retained usage
stops when the last reader of that scan cancels.

The 1.5 compatibility work follows the native installation discovery in
[Magpie](https://github.com/yetone/magpie/blob/567a43fff3f9efd8d675c43c191203e05ac68fad/internal/agent/desktopapp.go)
and PATH precedence in
[CC Switch](https://github.com/farion1231/cc-switch/blob/de14050163aca0d8341c0b66f25c8af2d65e268a/src-tauri/src/commands/tool_version.rs).
[Floway's Responses boundary](https://github.com/Menci/Floway/blob/56b51c2d6e3f340f0503379f283fbf6556c01f03/packages/gateway/src/data-plane/chat/openai-responses/attempt.ts)
informed the separation between a native history plan and an upstream attempt.
Requests select an eligible endpoint before dispatch and retain their private
history boundary, consistent with
[LiteLLM's affinity checks](https://github.com/BerriAI/litellm/blob/fcb456ba3b6bed163c8ec44d7b13058989401577/litellm/router_utils/pre_call_checks/encrypted_content_affinity_check.py).

| Responsibility | Ownership | Boundary |
| --- | --- | --- |
| Core inference | `adapter.mjs`, Responses modules, model catalog, history | Codex wire contracts, streaming and recovery |
| Providers | `providers/github.mjs`, `providers/m365*.mjs`, `providers/api*.mjs` | Source-owned auth, discovery, routing, capabilities and transport |
| Provider composition | `provider-runtime.mjs`, `connection-runtime.mjs`, provider/access settings | Explicit selection, lifecycle, history namespaces and snapshots |
| Claude clients | `claude-gateway.mjs`, `claude-client-lifecycle.mjs`, `claude-client-config.mjs`, `claude-models.mjs` | Native Messages relay and field-owned reversible client setup |
| Client integration | `client-integration.mjs`, Codex config, native prediction | Client setup, optional start/stop, diagnostic snapshots |
| Native images | Images routes, native SDK host tools, GHC client, preference controls and legacy retirement | Native tool progress and image content through the existing GitHub account; ChatGPT Apps and sign-in retained, no image MCP or separate credential |
| Management | CLI, dashboard, observability, package updates | Bounded metadata and explicit user actions |
| Shared foundations | Codex paths, file locks, atomic files, network routes | No dependency on inference or dashboard rendering |

## Gemini native boundary

`antigravity-usage.mjs` observes Google JSON/SSE within the original forwarding loop, with the existing SSE byte limit and no stream tee or read-ahead. Observation failures mark usage unavailable and never change response bytes. The handler coalesces reported numeric fields and settles one usage row per request, including usage received before failure/cancellation. Google candidate/thought output and prompt/tool-use input are normalized without treating missing cache counts as zero. Request ID, original model, actual model and usage availability are scalar metadata; prompts and response text are not persisted by this observer.

The management snapshot keeps native per-effort aliases in `models` and adds `model_groups` for one model row with several reasoning choices. Saved alias subsets and the native catalog are unchanged. The WebUI groups selection by model and renders supported effort levels as read-only capability text, matching the Codex/Claude tables. Existing route subsets survive a model off/on toggle; CLI effort editing and JSON aliases remain compatible.

Antigravity tool schemas are converted to Chat Completions schemas. Object schemas always include an explicit `properties` map, including zero-argument functions. The upstream Copilot service rejects native schemas that omit that map. Pausing Copilot access keeps model choices visible while generation remains gated.

The dashboard separates source enablement, source-to-app authorization and per-app model choices. Source enablement is immediate; authorization and model drafts use explicit Save / Discard actions. GitHub, Microsoft 365 and custom APIs share the same authorization form. Antigravity's source authorization and its Copilot access switch represent the same saved integration state.


`gemini-app.mjs` shares desktop launch planning with `application-control.mjs`.
`windows-antigravity-app.mjs` discovers native Windows installations and verifies the executable, application archive and language server before a launch.
The resulting plan prepares a process-local
`CLOUD_CODE_URL` launch without editing its bundle or closing a running App.
`antigravity-runtime.mjs` owns explicit enablement, source-history protection and
the native management snapshot. The adapter loads it only for its management
or `/antigravity/` routes. Existing inference routes return before that dispatch.

`antigravity-handler.mjs` preserves observed Google account/catalog control
requests against fixed official Code Assist origins. It merges advertised
compatible Copilot Gemini aliases while retaining native models and defaults. The catalog drives model names, limits, vision and reasoning aliases, including xhigh; there is no per-model allowlist. Explicit image-only, disabled, non-streaming/non-tool and non-Chat declarations are excluded. Native
Google agent requests pass through; selected Copilot agents and all unattributed
background inference use Copilot. Summaries use Carbon Low, searches use the
existing Copilot search transport, and images use the existing GHC Images API.
Ordinary Gemini chat is outside this endpoint scope; parent-App route adoption
and ordinary-chat isolation require native App acceptance beyond engine replay.

The existing Antigravity refresh control sends an explicit `refresh` operation through the GitHub catalog runtime. Status and summary reads remain cached. Refresh failures preserve the last-good catalog; selection and draft writes remain separate. `app antigravity models --refresh` shares this boundary. The capability projection also preserves explicit Copilot `vision=false` as text-only while retaining native-template fallback for unknown vision, following [CC Switch's capability fix](https://github.com/farion1231/cc-switch/commit/fc3eb797c72e054d554eea6a2e7a8b93933c6ac5).

The Chat bridge keeps lossless tool integers, explicit effort, cancellation,
stream backpressure, privacy-token restoration and terminal errors. Native
conversation labels feed the existing source guard before main-answer dispatch.
Unsupported input fails explicitly, without Google or OpenAI inference fallback.
No independent WebKit client or private WebKit SPI is included.

Antigravity reads one request settings snapshot for model selection and its Copilot header-wait budget, and reads source access at route selection. Response headers end the Copilot header-wait deadline. Streaming then uses its independent idle budget whether the header limit was saved explicitly or inherited. The Chat bridge aggregates reported usage fields once and feeds the same numeric fields to the client and ledger. Structured stream errors retain the actual HTTP status, safe failure type and validated retry guidance. No opened stream is replayed.

A Copilot turn that reaches the output limit or a safety filter keeps that terminal reason and discards tool fragments that it never issued. A Chat response that ends with `finish_reason: "error"` is reported as an upstream failure, including when its HTTP status is 200. A journaled turn settles its tool evidence before forwarding it. Custom Gemini tracks each requested candidate through completion and uses index zero when the upstream omits it. [CC Switch truncation handling](https://github.com/farion1231/cc-switch/commit/36ccf3a2cf00cae344866342ea4729c0d20c826c) · [Floway candidate tracking](https://github.com/Menci/Floway/blob/9bd8aba49f1ca52455bbe10ad04dea5c6b4712b1/packages/protocols/src/gemini-generate-content/to-result.ts)

Antigravity keeps a bounded local conversation route table with keyed session hashes, hashed owners and model aliases. Compression consults the existing conversation owner guard before using the retained model. Unbound background tasks prefer Carbon Low and may use a compatible selected model from the same authorized source if it is unavailable. Copilot Chat recovery summaries require both a successful stop reason and the Chat stream terminator. The other protocols retain their own terminal contracts.

For managed GitHub Codex model plans, Auto Review resolves an explicit startup override within the authorized deployments before consulting saved or observed session routing. The saved effort is associated with its selected review route. A different override uses the app's requested effort, or Low when omitted and supported.

Antigravity stages the model binding separately from the source authorization guard. It commits a binding only after protocol completion, using request order to prevent a later-arriving response from an older request replacing a confirmed choice. The binding store retains only the account and conversation hashes, model alias and order. Lightweight runtime status reads its counters directly before composing provider, catalog and diagnostic details. The terminal's app management commands share the existing formatting, confirmation and management API contracts through their own command module.

The Copilot Chat boundary projects Antigravity history once for Code Assist and the standalone gateway. It removes Gemini signature metadata from message parts and assembles adjacent model fragments before conversion, tool verification, and replay checks. User messages and tool results delimit the fragments. Native Gemini retains its original signature values and part boundaries. [Magpie signature ownership](https://github.com/yetone/magpie/commit/2260390a0)

Antigravity projects a completed model catalog against current settings and grants. An older catalog request cannot replace a newer successful snapshot. This follows [Floway's catalog revision handling](https://github.com/Menci/Floway/pull/779). Generation requires a stable model identity. Bare picker enums can change meaning between catalog responses, so CCDX rejects the managed enum range instead of resolving by slot.

When an authenticated Antigravity tool call omits its ID, the Copilot bridge uses the scoped continuation journal to match one complete call group. Explicit IDs reserve their issued slots. The remaining calls match by name and canonical argument digest. In consecutive tool results, explicit result IDs reserve their calls even when the client sends them later. A result without an ID can use the one remaining matching call. A conflicting ID, ambiguous result or expired record fails locally. Restored IDs exist only in the outbound Chat conversion.

For a grouped Copilot model with an explicit thinking level, the gateway resolves the variant from the current upstream catalog and checks the current grants. A flat catalog response from another client cannot remove that route. If the client omits the level, CCDX uses the last advertised group default only while that variant remains available and selected.

The process-local endpoint applies to the client's Code Assist traffic. Discovery and generation counters are independent because [Antigravity sign-in and gateway modes](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway) can use different transports. Before launching or reopening with the CCDX endpoint, the controller checks whether the operating system's administrator gateway is enabled. [Magpie's Antigravity integration](https://github.com/yetone/magpie/blob/4283f672fd643bd60a3af6836ab2234c50404525/internal/agent/antigravity.go) is a reference for separating startup configuration and endpoint behavior.

The standalone gateway launch starts an authenticated loopback HTTPS listener and supplies its public certificate path and launch-specific bearer key in the child process environment. Verified newer builds read the Gemini model directory from the listener. Model names carry consistent reasoning-level suffixes while IDs retain their existing routes. Older builds receive the allowlist in the child process environment. The preference, launched mode and authenticated catalog or inference observation are tracked separately. The Google and gateway catalogs retain independent reload state. [Magpie catalog implementation](https://github.com/yetone/magpie/blob/63f724e1880229fb5793c9919fa546f3fd7aa1dc/internal/gateway/antigravity_models.go) · [Floway catalog invalidation](https://github.com/Menci/Floway/blob/96f5a58fe13592bd38581c30210918c3430b39e8/packages/gateway/src/control-plane/shared/save-upstreams.ts)

The Gemini gateway uses the public Gemini API shape and shares the source checks, tool conversion, admission and metering of Code Assist. Custom Gemini gateway IDs derive from the source/deployment pair. A request carrying separate root and current cascade IDs uses the current cascade for model binding, replies and tool receipts. A child cascade does not claim the launch session alias that its parent or siblings may share. The standalone Chat gateway uses the same authenticated listener and Copilot request pipeline. It projects history for the journal and retains the original Chat messages on the wire. Under one Copilot account and model, an authored anchor identifies new Chat history, an issued tool group can establish a known scope, and a local verified checkpoint carries confirmed history through compaction.

The Copilot boundary uses one local SQLite continuation journal. Code Assist and the standalone gateway share a scope when the account, model, and verified conversation identifiers agree. AES-GCM protects record bodies with a dedicated local key. Issued call IDs index their complete call group. Scoped lookups verify arguments and results by digest, and only pending tools retain the arguments required for delivery. Indexed history survives listener and service restarts. A completed serial batch can survive a history rewrite when its calls and confirmed results identify a unique location. Pending batches still require their verified prefix. New attempts use a normalized history digest and readers retain support for 1.5.7 digests and checkpoint positions. Idle conversation records age out as a group. A storage cap protects disk usage and preserves live history when a new tool cannot be recorded. [CC Switch call index](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/proxy/providers/gemini_shadow.rs) · [Floway scoped batch lookup and verification](https://github.com/Menci/Floway/blob/main/packages/gateway/src/repo/openai-responses-state-sql.ts)

The continuation journal records issued tools before delivery and checks submitted results in the dispatch transaction. The standalone gateway serializes same-name calls. Already submitted results are checked by call ID and payload digest across restarts. Code Assist compaction summarizes confirmed history separately from the active tool batch. If the checkpoint contains the complete verified results of the active batch, CCDX leaves that batch out of the summary and saves it in the encrypted journal before acknowledging completion. The checkpoint carries an opaque reference scoped to the same conversation and waiting attempt. The next ordinary continuation uses the reference to recover the batch if the App dropped it. Only the ordinary dispatch transaction registers the results and consumes the staged batch. An incomplete batch stops the checkpoint before dispatch. A recorded generation failure before content or tool delivery fences the original request and permits normal tools for a distinct authored turn after a verified checkpoint. An unresolved transport outcome stays unknown until a valid terminal or user-selected checkpoint supplies a safe continuation.

A conversation already bound to the same Copilot account and model can resume before it has any local tool or dispatch records. A new user message establishes a recovery boundary. The first reply uses the surviving text with the historical tool calls and results removed and tools disabled. At dispatch, the journal stores fingerprints of the original prefix and the recovery message alongside the attempt. Later turns project only that prefix or its uniquely matched retained suffix. When a client omits IDs from the legacy prefix, CCDX can verify the retained history through the unique recovery message against the recorded canonical attempt in the same scope. The interruption cut keeps the latest framed App user request and its follow-up context after the confirmed boundary. Clients without that framing can carry a single turn in adjacent user inputs. New calls and receipts use the normal verification path. Code Assist records an additional recovery fingerprint that excludes the App's model settings notice. A distinct user message after a verified checkpoint can continue a text-only recovery. For older records, explicit confirmation can resume from a verified earlier cut when the intervening history contains only user inputs. A subsequent interruption reuses the earlier verified cut when the failed recovery tail contains only user inputs. Earlier cuts that preserve tool results remain separate. The journal rejects automatic retries of a recorded user frame. An automatic checkpoint can apply the same projection without writing a recovery attempt.

Codex model discovery checks the current source, account and catalog generation before sending a response. An older response cannot publish to the registry after a newer catalog read or a source change. WebUI Codex choices and the native model picker use the upstream availability filter.

Standalone gateway tests cover parallel calls with the same tool name, native thought signatures, interrupted streams and malformed empty results. Gemini Chat tests keep typed tool enums that the existing Copilot route accepts. [LiteLLM wire tests](https://github.com/BerriAI/litellm/blob/d7be244339175e9afcd93b2710b7a4f41e166ff3/tests/integration/providers/test_gemini_tool_result_part_reference_wire.py) · [CC Switch schema compatibility](https://github.com/farion1231/cc-switch/blob/1963028ee162ac467e1b1a641e6be876e9a191ad/src-tauri/src/proxy/providers/transform_codex_chat_gemini_schema.rs)

A null Chat tool delta leaves any in-progress tool intact. This applies the optional-field treatment from [Floway's reassembler](https://github.com/Menci/Floway/commit/edc5b07a59217fe2b01e90eae4d8ebbf76545952).

The Chat bridge gives generated Responses reasoning items a distinct local ID namespace, following [CC Switch's reasoning history correction](https://github.com/farion1231/cc-switch/commit/148c1005be). The [LiteLLM empty user turn fix](https://github.com/BerriAI/litellm/pull/53947) informs regression coverage for the native Gemini path, which passes through the last user turn.

## Composition and lifecycle

### Application control and shared source admission

`application-process.mjs` discovers verified desktop identities and reads PID/start-time and scoped loopback socket metadata. `application-configuration.mjs` asynchronously reads bounded integration fields and computes semantic in-memory revisions; inspection never writes application files. `application-evidence.mjs` retains bounded accepted protocol metadata and joins it to the current process family. An open socket by itself cannot establish adoption. Evidence expires after five minutes, and process/configuration changes invalidate it. `application-control.mjs` caches a shared process inventory for three seconds, bounds inspection, serializes explicit control actions and uses graceful exits only. The Web UI keeps newer inspection results when ordinary settings snapshots arrive late. Antigravity header and legacy launch controls share this controller, busy state and process evidence. Verified system and home Applications installations use the same path and signature checks. Claude Code remains a terminal process outside desktop launch control.

Automatic Codex opening uses the saved `codex_auto_launch` preference, default false, with explicit launch-environment precedence. Manual preparation and opening do not depend on that preference. Existing field-owned sync/restore modules retain configuration ownership; image/suggestion capabilities keep their own evidence boundaries. No App bundle patching, account changes or inference probes are added.

`source-admission.mjs` wraps each provider client once and shares account-scoped leases across Responses, Messages, Chat, Images and relevant search/native-Google calls. HTTP providers enter admission after final serialization and reuse that wire text for queued-byte accounting and sending. Upstream timing starts at dispatch, after the queue. Internal consumers settle ownership in their existing read, error and cancellation callbacks through `source-response.mjs`, retaining native Responses without another stream or facade. Unmanaged clients keep the compatibility wrapper. Lease ownership ends at upstream-body completion/cancellation, not response headers. Counting/catalog reads bypass generation admission. Request-body memory reservations remain separate and shrink only after a complete upload; compressed decoded-body accounting remains intact. Rejected response bodies release their leases before nested recovery calls, with a bounded release barrier for compaction.

Custom API admission groups retain the active and queued leases for a source and credential while the endpoint configuration changes. The deployment fingerprint covers the protocol endpoints and authentication modes. A different fingerprint clears learned cooldown and model limits, and late feedback from an earlier deployment cannot train the new one. Dashboard use of request-purpose filters captures the purpose in the refresh identity before loading usage.

Raw HTTP 429 responses without private classified evidence receive a bounded clone read before being returned, so feedback does not depend on a caller retaining the error body. The original response remains available. A timed-out inspection retains body-consumption fallback; successful classification is not repeated and Retry-After stays anchored to the response arrival. Real upstream EOF on any clone releases the source slot; cancelling only one clone does not. Unchanged request-body reservations do not drain their queue again.

Explicit concurrency rejections contract once per observed burst. Stable success retains growth eligibility through idle periods; waiting demand then grows capacity additively. Persistence notifications remain throttled separately. Model quota/rate evidence and explicit account-wide evidence keep separate scopes. Ordinary parameter errors, slow thinking and untyped output text do not train capacity. HTTP 200 stream errors enter feedback only through existing structured protocol parsers. API providers pass a private fixed-field Symbol through safe error projection; original vendor text is never persisted. Queue limits are 16 per account, 8 MiB globally and 30 seconds; the initial 128-slot ceiling preserves the existing small held-stream workload and is not an upstream capacity claim. A manual source ceiling is optional. Stable capacity persistence is asynchronous, bounded and keyed by hashes; invalid or stale metadata is discarded.

The upstream references are deliberately narrow: [Floway's model-scoped quota correction](https://github.com/Menci/Floway/commit/49813611aac1f7d0cccb10cfd343c1df7541790e) and [single Chat output cap](https://github.com/Menci/Floway/commit/63f1100af6bc2823e7f0f478fbd785aa56dc0cd7), [Magpie's quota/compaction boundary](https://github.com/yetone/magpie/issues/2725), and [LiteLLM's disconnect outcome report](https://github.com/BerriAI/litellm/issues/51978). CCDX preserves an already observed terminal result while marking delivery cancellation separately; an unfinished stream is not promoted to success. The existing CC Switch-style separation of configuration, discovery and application activation is retained. No upstream runtime, distributed queue or automatic account rotation is introduced.

A deployment epoch distinguishes a newly applied configuration from an earlier activation with the same revision. Old leases still release their slots, while their feedback cannot train the current deployment. Privacy settings read failures are reported within the activity snapshot without dropping other activity.

Antigravity's management views group per-effort catalog entries only when the record declares a valid `base_model_id` and `reasoning_effort`. Group selection continues to store the existing individual aliases. Requests keep the original model IDs and capabilities.

### Manual connection graph

`provider-runtime.mjs` composes built-in lifecycle with `connection-runtime.mjs`,
which owns grants, switches, versioned model-deployment bindings and lifecycle. `access-settings.mjs`
validates strict versioned metadata and locked atomic writes; stale cross-process
saves are rejected. Accepted inputs and public snapshots do not share mutable
objects with the live graph. The built-in registry does not load external code.
One Codex access-mode calculation distinguishes disabled, paused (no selections),
native GitHub and gateway bindings. Sync and request authorization share that
calculation; paused access is rejected before credential checks without expanding
model visibility or changing sign-in.

Manual API setup uses abort-aware shared waits for credentials and transport.
A cancelled caller releases its wait independently; a late shared result cannot
resume its request. Messages keeps body upload, preparation and upstream budgets
separate using the existing request-abort boundary.

Explicit source import can discover known CC Switch/Magpie configuration through `source-discovery.mjs`. It is dynamically loaded by the control plane, not by inference dispatch. `source-discovery-probe.mjs` reads and parses JSON/SQLite separately, returns sanitized drafts through the existing import validator, then exits. The service shares identical reads and permits at most two pending discovery tasks, each bounded to five seconds. The helper uses read-only SQLite, a short busy timeout and fixed projected queries; it does not migrate, checkpoint, copy or repair foreign stores. Directory overrides and normal live WAL reads are retained. Output contains no foreign key, permission, command, route alias or account policy. File import remains independent. The minimum implementation follows the mechanism of [CC Switch discovery](https://github.com/BigPizzaV3/ClaudeMom/blob/cd5e69a7b654f7191b0d96ae1ebc306929d9254e/apps/claude-mom/src-tauri/src/upstreams.rs), with independently implemented multi-protocol projection and CCDX's existing private-key/grant boundaries.

`model-capabilities.mjs` owns neutral limits, reasoning/tool/input/search fields,
strict manual values, per-field evidence and deployment revisions. It reads no
credentials or client files. Explicit manual values override the current API's
structured declarations; absent or generation-mismatched fields remain unknown.
`client-model-plan.mjs` compiles immutable authorized catalogs and source-qualified
routes. `clients/codex-models.mjs` projects native Codex catalogs and
`clients/claude-models.mjs` owns desktop compatibility aliases. These adapters do
not read upstream credentials, and API providers do not import client projections
or configuration writers. Same-named models never collapse into one deployment.
Legacy null bindings retain their original single-source catalog; explicit arrays
expose only selected models. A v1 file is backed up byte-for-byte before the first
atomic v2 write. Source grants are not silently promoted to model grants.

Compiled plans are cached by immutable binding/source/catalog identities and
generation, not serialized on each request. The control plane refreshes metadata;
the data plane resolves a model once after its admitted bounded body read, then
pins the real provider, history namespace and capability snapshot through the
stream. Responses and Messages keep their existing admission, cancellation,
backpressure and history paths. A shared Messages admission pool spans client
handlers. Failed calls do not select another provider.

`claude-capability-config.mjs` plans shared App Code/Code host fields once for all
managed consumers, then uses `claude-client-config.mjs`'s existing field journal.
Per-model compact budgets are distinct from the largest shared host window.
Unknown/unsupported consumers prevent unsafe global context overrides; unowned
Code base settings, explicit environment values and manual fields are preserved.
Shared operations have a separate restore selector, so pausing Code cannot tear
down active App budgets. Sync work coalesces and reruns once for newer control
state rather than letting concurrent App/Code writes race. No permission or
safety-review field is owned by this adapter. Native version/schema limitations
are public data, not fabricated capabilities. Output constraints are recorded as
bounded revision/constraint labels in existing request context observations.

`providers/api.mjs` owns configured native clients, model capabilities,
configuration/key history identity and bounded discovery. Its protocol-specific
capability snapshots feed both request validation and application projections.
`providers/api-model-metadata.mjs` interprets declared common/Anthropic catalog
schemas without a model-name registry. Native thinking and effort stay distinct;
Messages declarations do not leak into other protocols. `connection-runtime.mjs`
serializes automatic refresh on save/start/existing refresh ticks, coalesces
refresh batches and retains last-good data on failure. Normal reads use a
30-minute cache; explicit reads/failures have a one-minute minimum interval.
Catalog-only changes preserve grants, source identity and running requests;
endpoint/credential changes create a new private revision. Environment credentials
are captured per provider instance so an active request cannot adopt another key.
It uses no
Copilot/M365 retry or request-body policy. Its lazy transport is retained per
configuration, not rebuilt or serialized against the whole catalog per request.
`providers/api-network.mjs` preserves enterprise routing/TLS and pins exact HTTPS
targets, with a GET-only validated catalog cursor exception. The WinHTTP API mode
checks the same allowlist/cursor boundary in JS and C#; prediction/M365
retain their original host restrictions. A failure before response headers marks
the transport unhealthy. The next request replaces it without replaying the
failed call; retirement waits for unrelated active responses to drain. Shutdown
still closes all current/retiring transports. HTTP error statuses and intentional
cancellation do not invalidate the transport. Node response streams are pulled
on demand to avoid eager delivery into an already-cancelled Web stream.
For the API's Node HTTPS agent, idle sockets expire after at most 60 seconds,
or earlier when the server supplies a shorter keep-alive hint. The idle timeout
is removed on reuse, before an active request is attached. WinHTTP keeps its
existing OS-managed transport. Neither path retries an ambiguous sent request.
`operation-error.mjs` projects fixed transport phases, a local error-code
allowlist and socket-reuse evidence. API errors preserve their private cause,
but client diagnostics/logs expose only those bounded fields, not raw causes,
addresses, credentials, headers or prompts.

The API editor separates catalog candidates from selected models. Only selected
models enter the strict saved graph, with a required native protocol; unused
ID-only catalog entries cannot invalidate a save. Client grants remain separate from model visibility and protocol reachability. Source CRUD/capability details live on Model sources; application pages select deployments/defaults and review synchronization; Settings retains common preferences. The App and Code use separate segments and keys.

`api-secrets.mjs` owns OS-protected credentials and a private-pipe cache; no
command argument contains an upstream key. Failed metadata commits remove their
candidate key. Retired keys/transports wait for pinned requests. An environment
reference provides headless operation without plaintext files or a new npm
dependency. `private-helper-environment.mjs` retains OS credential-service and
company-network inputs while omitting unrelated credentials and Node hooks.

`client-gateway-keys.mjs` separates caller identity from display hints and upstream
credentials. `codex-api-config.mjs` reconciles an owned provider/model/table with
paired writes. Native sign-in material/store policy keeps OpenAI authentication
enabled for account operations; the static local bearer still takes precedence
for model requests. No native credential writer is added. GitHub-only bindings
retain legacy loopback callers but expose only selected models; any mixed or
non-GitHub binding requires the private Codex key. Bound catalog reads use their
compiled facade even when the default source is GitHub, without a live refresh.
Claude uses its existing mounted relay and field journal with
independent app/code lifecycles. M365 beta policy is not imposed on API clients;
adding a source alone never migrates old client credentials. Configuring clients
does not patch/restart their binaries or override managed settings.

`claude-models.mjs` owns deterministic desktop compatibility routes for manual
Messages sources. The same mapping feeds the App field writer, authenticated
App catalog and gateway resolver; Code/Codex and M365 do not adopt these aliases.
Standard Claude IDs retain their native family identity. Other model routes use
opaque digits with the real ID as `labelOverride`, without asserting Anthropic
capabilities. The gateway canonicalizes the request before history validation
and upstream dispatch, then projects the requested alias only into the returned
JSON model field or SSE message-start model field. Bounded SSE observation
retains other frames and applies client backpressure without a separate tee.
Usage and performance continue to identify the upstream model. A route cannot
authorize a model outside its source's Messages catalog.
For this same manual App boundary, system-role text is collected into the native
top-level system field in order; conversation blocks and their order are retained.

`conversation-source-guard.mjs` retains bounded HMAC correlations for observed
managed histories. Codex and Claude Code retain their existing conflict checks.
Claude App explicitly supplies the protocol-level `messages-history-transfer.mjs`
policy after resolving an authorized model/source. The policy has no application,
provider or model-name rules. It rebuilds only the forwarded Messages prefix,
removes source-private thinking from that prefix, preserves native completed tool
pairs and available media, and rejects unfinished tools or unrecoverable source
handles. New-source thinking after the checkpoint stays unchanged. Changed
prefixes can be rebuilt only at a completed tool boundary. It adds no automatic
retry, summary inference, routing fallback or conversation database.

Transfer records are bounded to 1024 hashed keys per 512 KiB versioned file;
they contain owner hashes, prefix hashes and counts, not transcripts.
`conversation-prefixes.json` adds protocol-equivalent block fingerprints beside
the unchanged legacy `conversation-transfers.json` shape. Strings and single
text blocks compare equally; adjacent same-role messages can be combined without
changing the proved block prefix. Text/code whitespace, arrays and tool argument
values remain significant. Only protocol cache hints are excluded. The semantic
receipt is anchored to its legacy owner/count/hash so an older writer invalidates
stale proof. Both files commit under the existing lock and atomic file-pair
rollback. Legacy receipts upgrade only after their prefix is proved; unmatched
old history is never guessed. Old versions can still read the legacy receipt.
Count/model-validation requests do not rebind. A per-conversation request lease
pins active source work; the gateway commits a checkpoint immediately before
delivering usable output/tool/private state and releases every lease on failure
or completion. Pre-output errors preserve the earlier checkpoint, while partial
output keeps the actual source's provenance. A matching private request grant
allows first association with the selected M365 account; known foreign account
owners are still refused. Native Responses recovery/configuration is unchanged.

`dashboard/connections.js` owns settings forms; application source/review and
account/catalog views keep their existing scopes and use the same backend graph.
M365's `source_access` action changes client grants without choosing a source or
model. Only revoked active routes and necessary shared-key migrations synchronize
client configuration; unrelated clients and empty sync targets are untouched.
Unchecked routes are removed from runtime authorization while other deployments
remain selected. Fresh discovery without owned legacy configuration grants no
automatic M365 consumers; existing graph/legacy ownership is retained. Explicit
CLI source selection remains an intentional grant for Codex only. Shared native
Claude capability settings are preserved when an unaffected consumer is not yet
checked, until normal reconciliation can verify both consumers.
Its binding draft retains selected identities independently from current catalog
availability. Missing selections stay visible and cannot be silently dropped on save.
Full configuration is on-demand; ordinary status uses compact cached summaries.
Disabled sources and clients have separate restore lists inside their owning
Settings cards, hidden when empty.
Shared Messages observation includes all sources, while M365-specific status
projects M365 counts. Bounds cover two built-ins plus 16 APIs without unbounded
labels, request histories, body logging or a new refresh loop.

### Provider boundary

Each provider supplies its client, model registry, route plan, model/request policy
and compatibility opener. The existing GitHub implementation remains the default;
its Fast mapping, retries and recovery are not applied blindly to M365. Protocol
adaptation belongs to the client boundary. There is no generic intermediate message
format that would erase native Responses or Anthropic semantics.

`provider-registry.mjs` declares the bounded internal source metadata used by selection validation and dashboard source choices. It loads no external code; GitHub and M365 remain built-in sources. `access-settings.mjs` validates up to 16 user-defined API records; `providers/api.mjs` is their first-party implementation, not a third-party code loader. Client grants, selected deployment sets and defaults remain in composition.

`provider-runtime.mjs` owns source selection, not the providers themselves. Each
request pins a provider before admission. An explicit change affects later requests;
it does not reroute an in-flight stream or retry it through another account. Core
`providers.json` stores Codex selection separately from the optional M365 profile.
History lookup keys include source/account namespaces; the existing global byte
budget remains shared. Explicit source transfer can restore visible history but
cannot silently discard encrypted tool or compaction state. Existing verified local
plaintext recovery is attempted at that boundary; failure remains explicit.

M365 discovery is background-only when GitHub is selected. On supported platforms,
a bounded short-lived Node helper loads the official optional Microsoft broker
runtime, discovers an unambiguous/matching account and requests a token silently.
Private pipes carry the result; no token is saved or logged. Cached tokens refresh
within two minutes of expiry, with single-flight cancellation and bounded failure
backoff. Device management is not inferred to be sufficient authorization.

The fixed Loki target, account-bound catalog and dedicated network agent belong
to M365. No GitHub token, image credential or browser Cookie is reused. Windows can
use a separate OS WinHTTP worker for M365 company routing; macOS preserves static
system/environment routing and reports unsupported dynamic PAC. Native runtime
absence and policy refusal do not disable GitHub.

`network-route.mjs` canonicalizes abbreviated IPv4 CIDRs only while adapting system `ExceptionsList` input, before merging it with the unchanged strict `NO_PROXY` input. `network-bypass.mjs` remains the shared strict Node/PAC matcher; it performs no DNS lookup. This fixes no-proxy and static-proxy macOS configurations without dropping exception rules or weakening unsupported dynamic-PAC protection.

`providers/m365-endpoint.mjs` declares the fixed production origin and path shared by Node transport and the Windows parent whitelist. A regression checks the C# worker’s matching fixed-host policy. Catalog publication and history namespaces include the service origin and company account; legacy/different-origin caches stay on disk but do not publish as the new catalog. No cross-environment retry or implicit source switch is introduced.

`providers/m365-network-diagnostic.mjs` is a small pure projection of fixed proxy failure codes, source and stage, shared by transport, provider state, protected dashboard routes and CLI. Raw error chains/settings never cross that boundary. M365 retains existing outer error categories; the source runtime forwards the bounded diagnostic, and existing bilingual renderers expose a readable explanation with technical details. Startup uses the same fixed English explanation. Refresh failures retain last-good catalogs and never change the selected provider; successful transport creation clears the setup diagnostic. No new service, storage, dependency, route fallback or provider retry is introduced.

`claude-client-config.mjs` treats only the typed App-owned `prefer1m` flag as a
mutable preference during ordinary model-list synchronization. The generated list
keeps that flag per exact model name and defaults declared 1M entries to one 1M
choice. Structural comparison tolerates JSON formatting, but not changed managed
fields or model ordering. Already-desired manual recovery can refresh an existing
ownership record only when surviving recorded entries remain unchanged apart from
that preference. Its original `before` value stays intact; it does not claim an
unowned field or broaden restoration, route, key or organization-policy authority.

`claude-client-lifecycle.mjs` owns configuration reconciliation and restore state, independently from source auth/catalog code. It checks lifecycle/profile validity after asynchronous policy inspection and preserves the existing field-ownership writer.
Claude handler/configuration readiness is also separate from M365 provider
readiness. A Claude setup failure or a GPT-only catalog cannot block the explicitly
selected Codex backup; a catalog without Claude models does not install Claude settings.

The Claude gateway is mounted at /anthropic in the main listener, independently requires a loopback socket/Host and its private local key, and
rejects browser-origin requests. It preserves native Messages/SSE bytes, observes
bounded usage/terminal metadata and honors downstream backpressure. The client
writer records field-level ownership before applying changes and restores only
fields that still match its own values. Foreign gateways and managed desktop
policies are not overwritten. Removing M365 does not remove shared management,
GitHub auth, prediction, image configuration or historical usage.

Company-account discovery and selection are separate from token acquisition. `providers/m365-accounts.mjs` normalizes/deduplicates broker identities, excludes consumer accounts and applies saved binding → unique exact system UPN → single-company-account selection. A bounded Windows system `whoami.exe /upn` lookup runs only for unbound multiple-account discovery; failure never guesses an identity. The short-lived native helper's `accounts` operation performs no token acquisition. `provider-runtime.mjs` owns explicit account changes: admission is paused for M365, a separate candidate validates one account/catalog, then the locked binding writer commits before provider/gateway replacement. GitHub is unaffected; failed candidates are discarded. CLI and the same-origin dashboard use this composition boundary rather than invoking authentication themselves.

`providers/m365-conversation-accounts.mjs` bounds account ownership metadata to 1024 hashed conversation keys, writes only on first association, and refuses cross-account or unknown old history after account changes. Response-history transfer between M365 account namespaces is disabled. Binding metadata retains selection provenance and history isolation across restarts; it contains no token. Catalogs remain account-fingerprinted. These controls do not establish Windows enrollment, model entitlement or successful inference, and no account is tried merely because another was refused.

### Existing service composition

The CLI composes the service. Client integration owns its `configure`, `start`,
`snapshot` and `close` operations. It does not forward inference requests or
render the dashboard. The adapter exposes integration snapshots and keeps
management/MCP routes separate from the Responses path.
`management-routes.mjs` owns status, health, cache control and prediction repair
HTTP checks. It receives a snapshot callback and the existing explicit repair
action, not a model client or a second recovery lifecycle.
`optional-routes.mjs` owns lazy WebUI/API dispatch and the retired image-MCP HTTP 410 response. `native-images.mjs` owns separate Images API validation, admission, prompt masking, cancellation and operation stats.
The adapter remains the HTTP composition root; neither extracted route module
imports it. Native prediction belongs to client integration, WebUI to management,
and terminal animation to presentation. Input-image optimization remains core
multimodal inference, distinct from optional image generation. This is a module
boundary, not a plugin framework, daemon, IPC protocol or package split.
The HTTP dispatch boundary rejects browser Origin-bearing inference requests
before body admission, credential use or provider dispatch; native LAN opt-in is unchanged.

Manual package installation is an explicit management operation in `package-update.mjs`,
not part of inference or optional client integration. Windows uses the system
command interpreter only for the fixed `npm.cmd` installer command; stable-tag
validation remains upstream of launch. macOS uses direct npm argv. There
is no generic shell runner or package-manager framework, and npm's configured
registry/proxy environment remains owned by the user.
Readonly npm policy discovery is update-only and uses the same global context as
the installer, not an unrelated working project's `.npmrc`. It queries version,
`allow-remote` and registry only, never the complete credential-bearing config.
Default installer argv preserves the saved download policy. The boolean
`--allow-remote` opt-in adds one fixed permission argument only when supported;
it applies to that installation's entire dependency tree, not selected hosts.
Unknown support fails before an explicitly requested override. npm stderr is
forwarded unchanged while a bounded scanner recognizes only EALLOWREMOTE.
A confirmed GitHub dependency-policy refusal rolls back the first installation,
then permits one same-version complete platform package attempt offline. Other
failures do not trigger a retry. There is no npm policy write or public-registry
fallback. Explicit npm-source updates retain their original source.
The source lock retains exact versions/integrities without binding smol-toml to a
developer's corporate feed; omitted registry resolution is delegated to npm.

`release-install.mjs` owns complete-asset names, platform selection and bounded
SHA-256/version/target/bundled-root validation. Manual GitHub updates and nightly
candidate preparation reuse this contract. Complete installs disable network
dependency resolution and scripts; existing installation protection and native
runtime verification remain required. Bootstrap prefers a manifest-listed complete
asset and retains the old path for source-only releases. `runtime-package.mjs`
builds each complete package from the exact standard source tarball plus its
locked runtime dependencies, pruning only unrelated Broker OS/architecture files.
The npm artifact remains unchanged in form. Native target CI installs complete
packages using empty caches and strict npm12 offline policy. No runtime component
cache, new loader, inference route or background process is introduced.
Readonly update preflight reports Node/npm, the running package and npm's selected
global target. A different target warns, but never changes PATH or prefix. Its
bounded npm probe is limited to explicit update/full doctor commands and opted-in supervisor startup, never inference.
Its stdout/stderr are captured separately; npm configuration warnings do not
leak into doctor output. The real installer's inherited streams are unchanged.
After installation, the updater verifies bounded package metadata at that same
selected target, with exact-version verification for GitHub. It never equates
installation with replacement of an already-running service.

Authentication keeps its public facade in `auth.mjs`. Device-code polling and
cancellation live in `auth-device-flow.mjs`; local discovery and transactional
credential storage live in `auth-credentials.mjs`. These modules do not depend
on the CLI, dashboard or service composition root.
`auth-sources.mjs` isolates known external credential contracts: legacy OpenCode
Copilot OAuth and noninteractive GitHub CLI token retrieval. Provider-specific
readers do not validate or write credentials. The auth facade enforces bounded
GitHub/Copilot validation, account matching and ambiguity handling. Saved-token
startup does not scan sources or make new validation calls.
An optional `ensureAuth` import callback hands verified discovery results to the
startup client's `reuseVerifiedAuth`. The session rechecks the saved credential
and identity, expiry and existing cache/flight/account binding before using the
existing cache writer. Rejected handoffs leave normal refresh behavior intact.
No service-token file, shared global handoff cache, new endpoint or configuration
field is introduced; the auth facade still imports no runtime/client module.

`windows-command.mjs` owns exact npm-generated CCDX PowerShell launcher cleanup.
Best-effort Windows startup, the verified updater target and explicit doctor
repair share it. No install-time lifecycle script is added. It never edits
profiles, aliases, execution policy or npm's own shim.
Custom launchers and unverifiable installations are preserved.

Doctor composition stays in `doctor.mjs`; inference probes live in
`doctor-compat.mjs` and explicit bounded repairs in `doctor-repair.mjs`.
Repairs reuse the startup config transformation and prediction management API;
they do not start another adapter or implement a second prediction lifecycle.
Configuration repair takes the existing lock and commits the previous-file
backup transactionally. Disabled optional features stay disabled. JSON reports
separate before checks from final repair evidence; HTTP 200 alone is not success.

Native prediction has a separate loopback transport and an isolated HTTPS agent.
The opted-in listener starts in parallel with auth/model initialization,
independently of Copilot credentials. A slow optional start cannot block core
listener setup, and fatal
startup cleanup closes any optional listener that was already started.
Only its two selected hosts use the App-specific route. Non-configuration requests
on those hosts are forwarded unchanged. The bridge does not replace Copilot or
image-provider networking, modify client program files, or install system trust.
App identity checks use system metadata and asynchronous platform verification,
without reading an App archive or renderer implementation. Only recognized live
configuration responses receive the existing prediction overlay.
Static upstream proxy routes and bypass rules are preserved. IPv4/IPv6 CIDRs
match URL IP literals, without DNS. macOS dynamic PAC/WPAD remains unsupported
and is reported rather than discarded.
The Windows adapter isolates registration, process, proxy and NTFS
interfaces in `native-prediction-windows.mjs`. The bridge, overlay, model selection
and lifecycle remain shared. Windows discovery requires verified registration
and an existing unambiguous profile; no generalized OS framework is introduced.
Windows certificate issuance is a separate one-shot helper
(`windows-prediction-certificate.mjs` / `.cs`), not part of the network worker.
Node generates RSA keys and sends them through stdin to the system .NET
`CertificateRequest` API; only public certificates return through stdout.
The existing PEM reader, App-profile trust schema and transactional activation
remain shared. Issuance requires neither external OpenSSL nor a Windows
certificate store. Valid existing credentials skip issuance; default-off startup
does not invoke it. macOS keeps the existing system OpenSSL implementation.
Windows automatic-proxy support uses an isolated native WinHTTP worker
(`windows-http-network.mjs` / `windows-prediction-network.cs`) for company routing, authentication and
TLS trust. `windows-prediction-network.mjs` preserves the existing prediction
interface. Each worker is restricted to one fixed target group: prediction hosts
or M365 Loki, never an arbitrary URL supplied by a client. Its private,
credit-based pipes stream data without transcript files.
The existing C# filename and entry class remain available for an older running
prediction bridge during package replacement; there is no duplicate worker source.
The App PAC delegates unrelated URLs to the company script; Node never executes
that script. Prediction and M365 never share a worker or its lifecycle. GitHub and
image networking are unchanged; disabled prediction does not start its worker.
M365 starts its own worker only after successful authorization when explicit
environment routing does not take precedence.
Bridge-port ownership is shared across macOS and Windows in the existing
prediction lifecycle, with locked first-start persistence and no replacement
on conflict. OS process inspection stays in the launcher/platform boundary;
it runs only for explicit prediction-enabled launch/reuse, not per model request.
macOS uses bounded system `ps` reads and Windows retains its existing registered
process checks. No process is stopped and no App-process watcher or dependency is
added. Core inference keeps its existing service port and lifecycle.

`native-prediction-recovery.mjs` supervises only the enabled optional bridge,
using a low-cost listener check, same-route restart, single-flight recovery and
a three-attempt budget. It does not watch App processes, modify proxy policy or
replay inference. `native-prediction-route.mjs` separately owns the closed-profile
preference transaction and its rollback metadata. It accepts direct environments
only, preserves company/user routing, and never treats a saved preference as
proof of a running route or visible candidate. App compatibility is rechecked only
when its recorded identity changes, before existing trust/port checks are reused.

`native-prediction-app.mjs` owns asynchronous installation identity checks. On
macOS, `codex-macos-app.mjs` resolves the bundle and executable and checks the
OpenAI signing identity. When a missing optional helper fails the full bundle
check, a limited fallback verifies the signed resource manifest, core runtime
files, and nested code against the parent seal. A bundle fingerprint invalidates
reused results when the measured execution chain changes. Windows uses the
official Store registration and executable stamp. Concurrent macOS checks share
a bounded verification cache. Older macOS identity records are reverified on
first use while preserving the certificate, port and profile. A Store update may
change its install path only when the official package family and selected profile
remain the same. Known configuration schemas
remain the overlay boundary; unknown payloads retain the existing pass-through rules.
The optional TLS transport has a 64 KiB header budget for requests, replies and
upgrades, with bounded stage/target diagnostics rather than header contents.

`prediction-pac.mjs` is the pure shared format boundary for direct, static and
Windows company-PAC composition. Its stable revision URL makes a one-time old-PAC
migration observable without coupling routes to package versions. The unchanged
primary endpoint comes first; a clock-bucketed `.localhost` secondary lets
Chromium retry the same restored listener despite its per-endpoint failure cache.
The original company/direct fallback remains afterward. This adds no Node DNS
lookup, timer, listener, process or inference-path work. Browser route recovery
and the client's independently cached prediction configuration remain distinct;
neither is a visibility guarantee.

Explicit `prediction fix` uses the optional integration's serialized lifecycle,
not a second adapter or detached predictor. Startup, repair and shutdown cannot
create overlapping owned listeners. Healthy/current bridges are retained; explicit
recreation preserves the saved port and existing trust and starts one new supervised
lifecycle. The supervisor delegates health/route checks to its current bridge after
recovery, not a closed initial transport. The health endpoint advertises repair
capability only when the composition root supplies that operation.
`native-prediction-fix.mjs` is the bounded local management client; the adapter
enforces loopback/Host/Origin/method/media/body boundaries before dispatch. No new
inference-path work, watcher, runtime dependency, forced App restart or unverified
hot-attachment mechanism is introduced.

`network-bypass.mjs` compiles static host/IP/port/CIDR rules. The exact pure
address/matching functions are embedded in the PAC and called by Node, with no
DNS or system calls. Matching IP literals instead of resolving domains preserves
Chromium's manual bypass semantics and SOCKS remote DNS. Existing domain matching
and per-protocol source priority are retained; unused lower-priority static proxy
addresses do not override selected routes.

`native-prediction-environment.mjs` owns bounded, read-only discovery for the
optional feature. Only enabled startup, explicit fix and failed-listener recovery
read system policy. Private comparison hashes include effective proxy settings
and Node trust inputs; public snapshots contain source/type/counts and diagnostic
states, not addresses, credentials, file paths or hashes. Trust-file inspection is
diagnostic, not loading or modifying certificate trust. Changed trust inputs need
a service restart. A changed network snapshot reuses the port but marks a running
App for PAC reload until it is observed closed or with a different readable PID.
Failed rechecks preserve the existing bridge and return a non-success result.
There is no new watcher, global environment owner or inference/image dispatcher.

`startup-ui.mjs` is pure terminal presentation: a static A atom, aligned checks
and the common new/reused-service footer. It depends only on terminal/status
utilities, not on inference or platform probes. The CLI feeds existing lifecycle
results into it; presentation does not run doctor, call models or wait for optional
background tasks. All status tags share one fixed-width column.

Connection-ownership replay rejection is a provider-owned retry policy. It
removes only unavailable reasoning once, preserving visible history and tools.
Opaque compaction cannot be assumed equivalent to remaining plaintext. The
`0.9.28` injects a lazy, asynchronous local recovery capability
at the HTTP boundary, while preserving the synchronous provider-selector API.
`local-compaction-recovery.mjs` owns source lookup, readonly decoding and verified
reassembly; it is not a general transcript service or startup scanner. The
provider policy decides whether to retry. HTTP and pre-output SSE/JSON failures
share the single-use policy, byte admission and cancellation boundaries.
Without a complete verified local source, rejection still returns
`ccdx_history_rebuild_required`, without modifying stored history. Diagnostic
metadata cannot reconstruct unavailable encrypted memory. LAN/browser callers
and referenced/split histories do not gain filesystem recovery access.
The recovery module reuses the existing abort-aware singleflight for equivalent
source reads, not prepared requests or reservation handles. Caller validation and
admission remain independent. Only bounded snapshot-bound failure codes survive
settlement for two seconds; no successful plaintext cache or transcript index exists.

## Dashboard reads

`account-tools.mjs` is the shared explicit GitHub sign-in/check/sign-out boundary for CLI and WebUI. It reuses bounded device polling and `auth-status.mjs` access checks, isolates candidate credentials until verification, compares the original credential under the existing cross-process auth lock, and atomically commits to the CCDX-owned store. It does not own Microsoft SSO. Public snapshots project fixed stages/codes and omit token material. A cancelled or failed candidate is never persisted; the service keeps one sign-in controller and one connection-check flight, with bounded lifetimes/cooldowns. Explicit cache invalidation aborts a pending token refresh while preserving the runtime's account binding. The CLI notifies a compatible local service after changes; account changes require a restart.
The verification view starts one deferred ClipboardItem write in the explicit
sign-in gesture, resolves it only to the short public user code and retains an
explicit writeText/selectable-text fallback. Fixed-URL native link activation
retries copying without awaiting a popup-blocking task. Flow/account generations
ignore cancelled or obsolete completion; unchanged polls do not rewrite or
reannounce the clipboard feedback. No clipboard read or token projection is added.


`local-tools.mjs` reuses doctor and the existing config writer. It projects redacted local checks and a revision-bound config preview rather than wrapping arbitrary shell commands. The config writer validates the revision again inside its own lock, then preserves unmanaged settings and backs up changed originals. `dashboard-tools.mjs` owns the small strict action schema and bounded request-body transport; `optional-routes.mjs` creates these tools lazily per handler and disposes sign-in work when the listener closes. `dashboard/tools.js` owns the source-specific account view, user-triggered checks/preview and local progress polling; source selection does not change routing. `dashboard/icons.js` supplies fixed local circle SVGs and separate localized text nodes, preserving language changes without replacing the icons. No runtime dependency or per-stream instrumentation is added.

`cli-web.mjs` provides an unauthenticated management bootstrap. It opens an existing compatible listener or composes the management listener and provider controls without app writes/launch, prediction setup or automatic M365 start. It is deliberately separate from normal launcher side effects; normal app startup follows after stopping this management-only process. CLI feature pause/resume delegates to the existing preference gates; full removal/setup remains in the original integration commands.

`provider-descriptors.mjs` projects plain source/client evidence without transport, configuration writes or lifecycle ownership. `provider-runtime.mjs` supplies its existing snapshots and composes these descriptors separately from
source-selection actions. `provider-metadata.mjs` projects bounded model metadata
without transport or credential dependencies. `dashboard-api.mjs` sanitizes public
fields and keeps local credential validity separate from authorization evidence.
A requested catalog Provider must be registered; unavailable sources never fall
through to another source. The unchanged CLI model selector retains its GPT scope.

`dashboard/refresh.js` owns one visible-page timer, in-flight deduplication,
freshness, cancellation and last-good snapshots. `animation.js` owns terminal animation selection, preview timing and saving, with injected view helpers and the shared refresh controller; it does not select providers. `time.js` formats local 24-hour timestamps in both UI languages.
`ui.js` generates Provider tabs
and source filters from descriptors and retained history, with per-tab snapshots
invalidated on profile generation/account changes. It cancels obsolete reads and
prevents stale apply across tabs. `status.js` renders source-neutral authorization
and client evidence; `usage.js` renders usage and date selection. View state remains
page-local; only existing preferences and the viewed model Provider are saved in
the browser. Expanded sections read on demand. The directory and Codex selectors share the same catalog resource, freshness and single-flight read. Changing sources cancels an obsolete waiter; generation checks reject late results. Account changes clear old-source drafts and snapshots; ordinary refreshes retain pending choices. There is no Node data watcher.
The sidebar controller reads view-scoped process-local status snapshots every two seconds
while visible/automatic, and source/settings evidence every eight status ticks.
Catalog and retained-log reads retain their slower, view-scoped policy. Animation
frames still load once per page when opened.

`settings-preferences.mjs` owns the explicit settings-page allowlist, normalized
defaults, revision checks and the single private pre-reset snapshot. Reset uses the
existing file-pair transaction with the backup written first; unrelated config
keys stay in the original file and never enter the backup. `service-control.mjs`
keeps its existing serialized action boundary and applies terminal/update effects
after the saved preferences commit. It never routes this operation through client
setup, account recovery or connection migration.

`dashboard/preferences.js` owns page-local drafts, coalesced writes, manual saving,
revision conflicts and browser-local appearance backup. The existing theme and
animation views expose small explicit preview/selection hooks. Settings writes
invalidate only animation/settings evidence, without model or account refresh.
Summary and complete status have separate refresh resources. `status-summary.mjs`
projects the optional lightweight response; full status stays the default public
contract. Hidden status regions defer DOM updates, and summary rendering never
replaces the full request/history cache.

`usage-query.mjs` defines provider/model and inclusive calendar-date selection for the WebUI and CLI. `usage-analysis.mjs` keys its existing bounded cache by that selection and applies the same predicate to full scans and witnessed appends. Model choices are collected before the predicate so changing a filter does not lose the other options. Tables, totals and charts consume one filtered snapshot. Up to 365 daily points remain bounded; older valid records share an earlier bucket, preserving all-history totals without unbounded DOM growth. Chart type and language changes remain local; changes to source, model or period invalidate only usage.

`dashboard/usage.js` owns bar/curve geometry and viewport-gated, one-shot Web Animations. The two views share retained analytics and accessible day buttons; their paths never connect unavailable history or overshoot adjacent values. View-only changes leave the calendar nodes intact. The UI lifecycle cancels motion on hidden/suspended views and reduced-motion changes; no animation timer or chart dependency is added. `usage-store.mjs` shares cache-evidence validation between retained summaries and process-local totals. It keeps paired input/cache-read sums and known/unknown record counts separate from full token totals; CLI/TUI, WebUI and daily analytics use those same sums for the weighted rate and partial-coverage flag. Aggregate snapshots expose that basis without new persistence or log scans. The Overview renderer formats that snapshot and preserves unknown/invalid values.

`dashboard-updates.mjs` is loaded only by the protected update-information route. It projects bounded public stable-release metadata and publication dates, with process-local single-flight, five-minute success and one-minute failure caches. Its asynchronous npm network-configuration read reuses the installer's existing policy-preserving downloader; it adds no runtime dependency, credentials or synchronous child process on the service event loop. Metadata has a four-second per-request deadline and 128 KiB decoded-body bound. It never installs or restarts anything and does not alter startup's independent web-redirect lookup. `dashboard/updates.js` renders current/available/unknown states and validated, pinned installation command text; `refresh.js` owns its visible Settings refresh cadence. Failed checks preserve explicitly labeled prior metadata. No provider authentication or inference is involved.

`claude-models.mjs` owns exact ID spelling and capability-cap projection shared by
configuration and model discovery. M365 resolves both canonical and existing raw
IDs to the same catalog entry and checks explicit effort lists without modifying
signed blocks. Successful refreshes schedule a coalesced client reconciliation;
it checks current lifecycle/profile after policy inspection, preserves ownership
and does not write in the inference serialization path. The Messages gateway uses
its injected Provider ID for diagnostics/usage. App model knowledge remains under
Anthropic's signed catalog and installed-client protocol, with its existing policy.

`upstream-body.mjs` is the shared bounded response reader. The transport retains
its existing exports; live model lookup uses the same 8 MiB catalog limit as
core model discovery, without importing the request lifecycle or UI layer.
Overlapping live queries with the same credential fingerprint, home, fetch
implementation and lookup parameters share one in-flight lookup. A waiter can
cancel independently; the last cancellation aborts the lookup. Completed results
are not cached as live, and each waiter receives its own snapshot.


### Shared listener and service controls

The main adapter counts each HTTP request once. /anthropic dispatch strips only
the protocol mount prefix and preserves its query; the mounted handler retains
native authentication, admission, Messages timing and response ownership. Closing
Claude cannot close the main listener. Provider credentials/history namespaces and
protocol-specific timing stay independent; the UI names the scope rather than
summing incompatible counters. Root legacy Messages routes remain retired.

`service-control.mjs` composes explicit preference/Provider/cache/integration
actions with serialized writes and effective-state readback. It has no transport,
UI or shell dependency. `dashboard-api.mjs` supplies the local/same-origin HTTP
boundary. Client configuration migration reuses field ownership and its original
before-values, preserving foreign or edited fields. Saved allow gates are separate
from provisioning; pausing never deletes the Provider key or prediction trust.

`terminal-console.mjs` owns a bounded TTY status region and activity only.
Its region has wrapping source/Claude summaries, a responsive line-framed table,
then separate notice and activity rows. Snapshot data is read about once a second;
animation ticks reuse the table and write only changed rows. Small viewports (under 40 columns / 16 rows, or unable to fit the full region) retain plain output. Failed snapshot/preference reads preserve the last successful view with an explicit stale marker and timestamp; initial read failure is distinct. Client-originated cancellations
are informational; timeouts and actual failures remain notices and file diagnostics.
`log.mjs` routes terminal presentation independently from existing opt-in,
redacted rotating file records. Returned usage accumulates bounded process-local/source
totals in `usage-store.mjs`, without a historical-log scan or per-token callback.
`browser-launch.mjs` makes one bounded local desktop-open attempt after readiness;
no headless/SSH launch, browser dependency, generic shell or background tab watcher
is added. Neither terminal nor WebUI rendering is required for inference.

Dashboard messages have stable IDs independent of English and Chinese display text. Static HTML carries IDs and readable English; dynamic rendering uses the same catalog. Compatibility keys remain for runtime state/diagnostic messages. The synchronous catalog preserves language/theme initialization without an extra fetch.

`serviceSettingsSnapshot` projects flags, animation and the history preference from one strict file read per update; no new persistence cache hides external edits or corrupt configuration.

## Configuration ownership

`CODEX_HOME` selects Codex configuration. App profile/trust paths have their own
selection and are not inferred from that directory. CCDX writers use a shared
per-file lock, reread current contents and preserve unrelated values. Locks do
not coordinate editors or other applications that ignore them. Read-only status
and doctor commands do not write configuration.
Small local reads use one open file descriptor with byte limits: 1 MiB for
settings/auth metadata, 64 KiB for token files, and 9 MiB for cached model data
(including metadata). This does not change session/history limits or symlink
semantics. Full doctor checks credential permissions without reading secrets:
POSIX mode bits or Windows allow entries are review evidence, not a complete
effective-access calculation. It never rewrites ACLs or blocks startup.

Core inference interfaces remain unchanged. This change adds a concrete
composition boundary; it does not relocate every file or add speculative APIs.

## Evidence and verification

Prediction preference, bridge readiness and observed configuration responses are
different states. None proves that a candidate appeared in the App. The dashboard
keeps that result unknown. Integration diagnostics retain bounded, redacted
metadata, not conversation or image contents.
HTTP failures retain the original 20-entry metadata ring (`http_errors.recent`)
plus independent 20-entry inference/other and eight-entry image-MCP method rings.
Fixed categories distinguish inference, image-MCP HTTP 405, unmatched routes and
other failures without treating every 404/405 as harmless. Status, safe technical
code/type/parameter, method, allowlisted target, request IDs and numeric/enum
request options survive; body/query/prompt/tool/schema values do not. Optional
error prose requires `CCDX_HTTP_ERROR_DETAILS=1` at service creation, is redacted
and capped at 500 characters, and still needs review before sharing.
Original error responses are preserved. Per-request attempt timings retain only
the first and last two provider calls, not unbounded stream events. All data is
process-local and cleared on restart. The dashboard uses the independently
retained actionable HTTP errors rather than letting route noise erase them.
Model terminal diagnostics and HTTP counters retain their original meanings.

Tests cover module dependency direction, default-off behavior, concurrent writers,
proxy handshakes, TLS validation, streaming, history isolation and release lookup.
Performance measurements distinguish request preparation from model latency.
Actual loopback HTTP tests gate first-delta delivery before provider completion
and cancellation propagation for both native Responses and Chat translation.
Empty-stream diagnostics are additive scalar metadata, not a new retry policy.
Release reports describe a specific environment, not an SLA or a guarantee of
compatibility with every future client or corporate network policy.
CI runs Node 22.15 and 24 on Windows and macOS. The owned temporary-prefix
package smoke installs its 1.2.33 baseline (or an explicit local artifact), upgrades to the packed candidate and exercises
installed sharp without provider calls. It does not claim a live Codex UI test
or the GitHub updater's network installation; the Windows command chain has a
separate actual-process fixture. Direct runtime dependencies are exact versions;
the lockfile fixes CI transitives, not consumers' future transitive resolution.

### Source-level observations

Stream performance retains existing route totals and adds `by_route.<route>.by_provider`. Each source has started/active/finished counts, terminal totals, bounded model outcomes, request-to-first-output timing and preparation histograms. Source assignment is pinned once. There are at most 18 source labels (two built-ins and 16 APIs) plus `other`, and 32 model labels plus `other` per source. Unassigned finished requests can use `unknown`. Local validation rejections before source resolution are counted only at route level. Request IDs, accounts and URLs never become metric labels. Recent requests remain capped at 20. `runtime_usage.by_provider` has at most 18 labels plus `other`; unknown usage stays partial and persisted historical records retain their source.

`operation-error.mjs` distinguishes client cancellation, unspecified abort, timeout, network/TLS/proxy, authentication and access denial. HTTP 403 is not proof of credential expiry. Claude and Codex cancellations are informational; request-body timeouts use 408, upstream/idle timeouts 504, and local client cancellation diagnostics 499. Upstream HTTP error status and body retain their existing path. Responses SSE failures use a complete `response.failed` event, including locally supplied metadata when the upstream did not provide it.

After Claude `message_stop`, the downstream response ends before an upstream drain. A complete drain permits connection reuse; cancellation, failure, one second or more than 64 KiB of tail bytes closes the reader. The last received chunk can exceed the byte threshold. Privacy masking preserves numeric literals in JSON-encoded tool arguments while restoring only mapped string values.

Responses compatibility only rewrites a standalone tool output after an explicit
missing-call-ID HTTP validation failure; the Chat bridge represents it as marked
untrusted context. Valid paired outputs are unchanged. Tool-search, deferred and
namespaced functions use native Responses when confirmed; Chat-only routes reject
them instead of discarding those semantics, except that GitHub Carbon maps its
client tools through a dedicated Chat bridge. Its Copilot search and page reader
load only when requested. Allowed function lists retain their
restriction and returned Chat calls are checked before completion. Chat cache
fields are forwarded only when the catalog explicitly advertises each field.

Loaded Carbon tool declarations use last-value replacement by type/namespace/name while retaining the first offered Map slot and alias. The initial list keeps its conflicting-definition check; input-carried additions and search results resolve against the effective inventory. This adopts the narrow dynamic-declaration behavior from [Floway](https://github.com/Menci/Floway/commit/2e5a4bed646f02e1054e71089232c63036c21f2f).

`model-catalog.mjs` normalizes one source/account list at ingestion and public projection. Unique lists retain their original reference. Duplicate IDs retain order and explicit first values, including false and empty arrays; copy-on-write nested merges fill only absent/null/empty-string metadata. Copilot live reads, old cache reads/writes, M365 directories and serial API discovery use this rule. API limits still count raw entries and repeated pagination cursors fail. Credentials, configured deployments and cross-source lists never enter the merge. The bounded catalog change follows [Magpie's directory normalization](https://github.com/yetone/magpie/commit/97e6ac36c9704455e2505d58f673308c0611edad).

The cache-preservation principle from [LiteLLM](https://github.com/BerriAI/litellm/pull/51796) applies to CCDX's existing Responses-to-Chat direction, without adding a reverse bridge. Catalog-advertised cache fields gate block conversion, optional caller cache options remain separately gated, and leading system order remains unchanged. Native source protocols retain their fields. Mixed thought/answer and HTTP-200 terminal-error cases remain explicit stream-contract coverage. Following [Magpie's sealed-task protection](https://github.com/yetone/magpie/commit/c747ecfa68eb095a2269771f1b6382205e9facbd), encrypted retry cleanup never strips agent-message bodies; Chat rejects opaque task content before a request is sent.

For an explicit root-combiner schema validation failure, the custom Messages
provider may send a bounded, model-facing object schema while retaining the
original validator for the response. Guarded tool frames are buffered until the
complete input passes that validator; invalid or numerically unsafe input is not
delivered as a tool call. Unsupported, complex or regular-expression schemas are
left unchanged. Ordinary accepted requests and streams bypass this adaptation.

Byte-weighted request admission is not a simultaneous-stream limit. The 1.2.0 load replay exercises 16/64/128 small-body held streams, management responsiveness and downstream cancellation against 1.1.1. It does not establish a universal safe concurrency maximum. Existing defaults remain unchanged; see the release receipt for measured bounds.

Antigravity retains its shared body reservation while reading, decoding, masking and performing compaction recovery. Once the final upstream response opens, it drops the native request, converted Chat payload and privacy-session body references before releasing both raw and decoded reservations. Response restoration mappings remain alive until completion or cancellation. Search and image operations retain their input reservation through completion. Queue waiting uses the admission deadline; the body deadline starts only after admission. Admission/body preparation timings and fixed abort codes distinguish local queue failures (`503`), body deadlines (`408`), upstream or compaction deadlines (`504`) and client cancellation (`499`), without changing budgets, queue fairness or product timeouts.

Responses streaming drops temporary request and masked-body references when retry eligibility ends. The Chat bridge drops its temporary outbound body once the upstream attempt is final. Retained history and the response restoration map remain available for the active turn. CCUI keeps its projection through a pre-output Responses retry so it can finalize the card if the retried HTTP response fails or cannot open as SSE. The streaming proxy uses completion for card state only after it writes the terminal frame to the downstream response. An upstream completion parsed before a timeout or failed write interrupts the card.

CCUI binds a local MCP App to its existing Responses projection. `ui.mjs` exposes shared validation, state normalization and expression evaluation from `shared-core.cjs` to the server. The panel loads the same rules. `compiler.mjs` compiles streaming `ccui-jsx` blocks (with implicit tag closure and error-boundary preservation) into a compact validated Program IR (`catalog.mjs` defines 66 components lowered onto 14 atomic primitives in `sandbox-runtime.js` and `primitives.js`). Client execution runs without `eval`/`new Function`, prototype access, or ambient network/DOM access under deterministic fuel and node budgets, gating host actions (`actions.share`/`actions.message`) to user clicks. `panels.mjs` commits validated updates, wakes long-polling `read_updates` waiters when revisions or completion change, and serves session-scoped Codex generated images (`<codexHome>/generated_images/ccdx/`) through `assets.mjs` and the app-only `read_asset` tool. When both Codex Visualize and CCUI are enabled, `responses-visualize.mjs` routes interactive controls/charts/tables to CCUI and freeform Canvas/WebGL/SVG visuals to native Visualize.

## Installation and release delivery

`release-install.mjs` is a standalone helper with built-in static imports, shared by the updater
and no-Node bootstraps. It bounds downloads/decompression, verifies the exact
release package and checksum, backs up only this package/commands under an
exclusive lock, restores on failure and validates the version/sharp/broker.
The lock records its PID, timestamp and backup path; existing/legacy locks remain
explicit recovery barriers, while unrelated I/O failures keep their own cause.
It reuses the selected npm's bundled downloader with named proxy/CA/TLS/offline settings and no retries; no new download dependency is added. No network installation runs on ordinary startup or inference paths. Opted-in supervisor startup copies/verifies its current immutable runtime; its separate night scheduler is described below. `package-update.mjs` keeps
source choice, named npm-policy probes and fixed platform launch arguments;
verified filenames enter cmd.exe, while paths enter cwd. Private-runtime commands
are regenerated before committing a successful update. This provides error
rollback, not power-loss atomicity; failed restore retains a named backup/lock.

The platform scripts reuse Node/npm or verify pinned official Node 24.22.0 inside
a private prefix, without system installation or automatic Git/compiler setup.
They verify the standalone helper before execution. `scripts/release-artifacts.mjs`
builds one npm tarball plus checksummed platform scripts/helper; the npm publish
workflow and GitHub Release must deliver those same package bytes. WebUI source
selection and Auto Review remain under Codex; M365 lifecycle stays in source
management. CLI and UI share advertised effort filtering and preference writes.

## Independent appearance settings

Web color (`green` / `klein` / `pink` / `mono`) and dark/light mode are browser-local presentation state applied before CSS in `dashboard/theme.js`. CSS semantic roles keep errors/warnings separate from theme accents. Terminal color (`green`, `klein`, `pink`, `mono`, `orange`) uses a distinct `terminal_color_theme` config field; animation continues to use `terminal_animation`. `terminal-colors.mjs` owns terminal color capability checks and escaping, while the existing layout runs on plain text first. The one-per-second coherent settings snapshot carries terminal color; animation frames introduce no additional settings reads. No inference, provider-routing or installer dependency is added.

The existing same-origin bounded settings action saves terminal color through the strict locked atomic writer, then applies it to the live console. Read or save failures retain existing files and controls revert to the last confirmed choice. Model-list check errors project only bounded public diagnostic fields; UI associates them with the selected source and its last successful snapshot. Existing generation checks, cancellation and deduplication prevent late results from replacing another source's data.

## Activity presentation and Messages timing

The existing status payload projects `model_activity.active` from the three fixed inference route counters plus actual image-generation activity, never total HTTP activity or image MCP calls. It adds no history store, provider request or listener. `dashboard/activity.js` consumes this metadata through the existing refresh path, expires stale evidence after six seconds and pauses offscreen animation. Idle, active and unknown remain distinct; CSS owns six theme-colored dots and the idle-only halo. Terminal Cache hit reads the existing raw runtime aggregate rather than deriving a ratio from rounded display numbers.

The Claude gateway still relays original native SSE bytes. `stream-performance.mjs` classifies only nonempty text, thinking and tool-argument deltas as first output; empty and signature-only deltas remain transport metadata. Sparse/interleaved blocks are not reordered or translated. Existing provider generations, locked atomic settings writes, cancellation and route ownership remain the composition boundaries.

## Dashboard layout and information scopes

The existing CSS grid reserves explicit header/body/footer tracks; the body owns spare space from the full-height sidebar. The header uses an opaque themed sticky surface, stable action slots and a deliberate compact toolbar. Scrollbar space is stable, with an always-scroll fallback for older engines. `console.js` owns route titles, scroll reset and main-content focus; refresh code does not navigate or reset scroll.

The eight existing views remain. `status.js` groups Overview clients by application using explicit selected-source evidence, retains all registered sources and projects separate Claude setup rows without inventing per-app Messages metrics. Account controls, catalog and access rows share the selected source in `ui.js`; source-management shortcuts browse without switching inference routes. Existing resource generations, cancellation, last-good snapshots and refresh cadence remain unchanged. Timestamps follow their own status/source/catalog/usage resources. Animation reads also check that Settings is visible.

HTML owns grouping: Codex buffer maintenance is separate from request performance, usage filters sit with the data they actually control, Requests prioritizes recent records and folds bounded technical fields into each row, and Checks & repairs owns runtime diagnostics. Settings owns preferences and updates. Request expansion is preserved by bounded request keys, and literal upstream values still use text nodes. Existing settings transactions, same-origin protections and confirmations remain in use; action failures target the affected controls. No framework, runtime dependency, endpoint, log scan, model call or installer policy is added.

## Catalog failure evidence and controls

`providers/m365-catalog-diagnostic.mjs` classifies model-list HTTP failures using
fixed causes. The one known Entra-disabled message is recognized exactly; other
403 responses mean access denied, without inferring tenant-policy changes. Only
cause, HTTP status, check/last-success timestamps and a bounded service request ID
survive. The server body, credentials and account details are not retained in that
diagnostic. CLI and protected dashboard routes share its projection. Successful
refresh clears both source and composition failure state; delayed closed-source
results cannot clear a newer source's state. Discovery still sends no inference.

The eight WebUI views retain their scope, palettes, atom and circle status icons.
Selection uses an opaque theme fill and centered text, without a check or radio
mark; hover retains the selection. Native selects use square borders and retain a
visible square keyboard focus outline. Model names and metadata use readable text
roles rather than accent colors. The catalog's technical fields remain available
in per-model details. Usage trends and summaries are peer panels, still loaded on
demand. Saved/effective preference differences are shown only when relevant.


## Active request projection and restrained motion

`stream-performance.mjs` remains the timing/outcome owner. Each metrics instance
retains at most 64 active snapshot closures; `finish` removes them idempotently.
The exact active total and omitted-detail count remain separate. Snapshots copy
only allowlisted application/source/model labels, request IDs, phase, elapsed
values and up to three attempt records. No body, headers, credentials or account
identity enters this projection. Existing recent records remain capped at 20.
`request-application.mjs` shares pure presentation-only hint normalization between
the adapter and Claude gateway. Hints are not authenticated identity or routing
inputs. Unmarked Claude traffic is not assigned to a specific Claude app.

The existing status snapshot carries this metadata; `dashboard/flow.js` adds no
poller, model call or routing controller. It groups up to 128 active detail rows
from the two metrics instances, initially shows at most 12 model groups, and
keeps counts outside name selections. Selection filters only active details;
source totals and finished records retain their scope. Rounded SVG path geometry
is rebuilt only for meaningful group/state/layout changes. CSS packets indicate
observed first output, waiting attempts are static, and idle has one breathing
lamp. Hidden views pause motion, reduced-motion stays static, and six seconds
without a fresh snapshot stops animation and labels retained data as last observed.
There is no perpetual JavaScript animation loop.

P50/P95 reuse existing fixed histograms. Estimates use the nearest-rank bucket
upper bound capped by the observed maximum; the open-ended bucket uses that
maximum. Empty histograms return null. Samples and the approximation label remain
visible; partial-output failures are included in first-output timing. No raw
sample list, new scoring, automatic failover or affinity policy is introduced.

The eight views keep their established palettes and controls. Page-opening
instructions are removed; operation scope, effect timing and privacy remain near
the relevant controls or in details. Tables retain header/interior separators;
the last row and following details use whitespace. Programmatic main-content
focus has no frame; interactive keyboard focus remains visible.


## Flow layout and client-hint correction

`request-application.mjs` normalizes bounded scalar hints using an explicit map.
The map now recognizes `Codex Desktop`, observed in local desktop session metadata
and replayed through the bundled official app-server, as well as existing compact
names. A bounded, anchored, versioned Codex User-Agent is a fallback only. Generic
Codex evidence maps to a new `codex` family label; the existing `api` value remains
the unknown fallback. No raw hint is stored, and this classification does not
participate in routing, security, credentials or provider affinity.

Flow sources/status notes sit outside the name's layout height; both node columns
share the same header track. The hub shares that track offset. SVG anchors use
measured name-button centers, replacing fixed pixel assumptions. This keeps single
and shared concurrent routes straight across locale/wrapping changes. Branches
reuse the existing rounded-path geometry. Model counts are inline siblings of the
name, with reserved narrow-layout space; singleton counts and duplicate hub totals
are removed. Existing caps, freshness, pause/reduced-motion behavior, selection
scope and global summary semantics are unchanged.

The toolbar measures its longer localized on/off text with an inaccessible,
visually hidden grid sibling; only its visible label is localized dynamically.
Language controls have intrinsic width and no-wrap/no-shrink. Shared button-link
styling keeps the M365 navigation link semantically a link while matching the
existing GitHub shortcut; wording describes navigation rather than a silent check.
No new polling, framework, runtime dependency, setting or endpoint is introduced.

## Catalog transactions and default identity

GitHub dashboard catalog reads use the existing `profile-model-runtime.mjs` single-flight through an injected refresh callback, rather than a second independent directory request. Successful publication updates the shared provider registry/endpoint cache, and the dashboard rereads connection candidates while preserving drafts. Explicit reads report refresh failures instead of presenting the last-good fallback as fresh success. Credential changes during a read reject publication; catalog browsing never synchronizes client files or changes selected deployments, defaults, grants or native authentication.

`api-catalog-refresh.mjs` owns bounded catalog I/O, same-source single-flight,
existing success/failure cooldowns, cancellation and deployment-version checks.
It receives source/config/commit callbacks; it does not write configuration or
client files. `connection-runtime.mjs` serializes only management changes and
result publication. A cancelled or obsolete read cannot publish; pinned source
instances drain through the existing reference tracking. The existing refresh
cycle remains the scheduler; no extra timer or background process is added.

Metadata commits merge only matching configured model IDs into the current
configuration and sync affected clients. Shared Claude capability projection
continues to consider both consumers and ownership journals. Metadata never
changes the selected model set, grants, default identity or native sign-in.

`client-model-plan.mjs` distinguishes an unspecified default from an unavailable
explicit default and indexes each source catalog once per compilation. Native
catalog projection does not depend on finding a default provider. Request
resolution still checks the selected source-qualified model before opening an
upstream call; no substitute model, cross-source fallback or auth recovery is
introduced. Builtin raw capability structures pass through normalization only;
validated manual fields belong to manual API configurations.

The existing dashboard connection controller owns one draft per client and
local operation feedback. Source browsing is one shared selection for management,
account and catalog. Presentation retains existing palettes, motion and native
controls; it adds no runtime UI dependency or protocol abstraction framework.

## Native Codex provider identity

GitHub-only managed bindings use the built-in OpenAI provider and a journal-owned
`openai_base_url`. Non-GitHub bindings retain the private keyed provider. Provider
identity is a client UI/auth boundary, not merely a transport setting; a native
app-server catalog does not establish the App's custom-provider rendering path.
The Codex reconciliation journal migrates v1 entries, records/restores root base
URLs, shares the startup configuration lock and protects user edits. Startup
leaves journal-owned base URLs to that writer. An unchanged inactive legacy
provider table remains available to sessions that recorded its ID; session files
and native authentication are not migrated or rewritten.

Codex exposes unambiguous upstream IDs and friendly metadata. Qualified defaults
and legacy route aliases stay internal and source-bound. Same-named deployments
remain distinct, with suffixes only where needed. Native replay covers a legacy
session, first model/list after cold/warm/old-cache starts, authMethod, effective
provider, model visibility and synthetic inference. Real App UI acceptance remains
separate from this RPC evidence.

A complete recognized qualified-ID model cache can be retired to a single private
backup during native reconciliation, before the config transaction commits.
Unknown/partial caches are not claimed. On config commit failure, the old cache
is restored only if the client has not created a new cache. This is a bounded
schema migration, not a periodic cache purge or a credential/session reset.


## Optional supervised nightly updates

`nightly-update.mjs` owns local-window/version eligibility, bounded public Release
lookup, policy-preserving staging and real runtime checks. It reuses
`release-install.mjs` package transactions, checksum checks and private command
writers. Rollback restores launcher symlinks by link text; it never follows a
relative symlink from its backup location. Completed rollback is idempotent and
cleanup errors do not conceal a successful restoration.

`service-supervisor.mjs` is loaded by normal `start` only after an explicit saved
opt-in and recognized/writable npm preflight. It keeps a foreground controller
and one active gateway worker, briefly warming a second candidate on an internal
loopback port. It stages beside the active immutable tree and serializes
one version transition. The controller carries no request-forwarding hot path.
Manual startup and all other commands retain their existing process model.
An unsupported copy/verification setup falls back to ordinary startup.

`service-worker.mjs` is the version-one private process protocol. It is enabled
only on an inherited IPC channel plus the worker marker, not by a WebUI request.
It exposes bounded inspect/quiesce/import/release/promote/resume/commit operations
to its parent and
forwards preference changes and notices; notices use the worker's existing
terminal sink. Source/model defaults, client files and sign-in fingerprints are
compared around the transition. Maintenance startup defers client synchronizers,
skips interactive login and client writes, checks selected GitHub discovery
without inference, and imports history before taking the original public port.
The old instance retains its provider state until the warmed replacement passes
validation; rollback resumes it rather than rebuilding a cold directory. GitHub
identity comparisons ignore refreshed verification timestamps.

`response-history.mjs` validates complete acyclic source-namespaced history and
its byte/entry budget before publication. Retired image handles are discarded; saved image files remain user artifacts. `api-secrets.mjs` permits private transfer only of cached references still allowed
by the unchanged configuration. Those plaintext in-memory values remain confined
to inherited IPC; they are never written to a checkpoint, UI snapshot or log. The snapshot is consumed and released during
private handoff; no plaintext disk checkpoint or key-store rewrite is added.
`optional-routes.mjs` also counts pending optional requests so management/sign-in
work cannot be mistaken for an idle gateway. Ordinary shutdown drains HTTP
requests before closing providers. User stop/disconnect takes precedence over
updates; fallback is attempted once, not an unbounded restart loop.

The schema and failure limits, local schedule, install-owner checks and recovery
boundaries are normative in REFERENCE.md. Future patch releases accepted by this
channel must preserve private protocol v1 and the native client contracts.

## Incremental Web rendering and cold-start sharing

`dashboard/view-boundary.js` contains optional view failures without introducing
a plugin runtime. Only a fixed set of view methods is wrapped; a failed view
keeps the latest arguments per method for explicit retry. Shared refresh
generation checks and request cancellation remain in `refresh.js`.
`dashboard/flow.js` retains active detail rows by request ID. CSS alone rotates
the theme ring, with visibility/staleness and reduced-motion gates.

`dashboard.mjs` snapshots the static bundle lazily, checks its package version,
stamps HTML resource URLs, and computes byte-specific ETags once. Sensitive and
dynamic endpoints remain uncached. No shell/provider dependency is added to
rendering, and no content-bearing response is reused across credential scopes.
Language and theme still load before rendering. The remaining scripts share one
deferred entrypoint in dependency order, so shared view globals and their
consumers arrive and execute together. Individual asset URLs remain available.

`api-secrets.mjs` joins concurrent reads of one reference and prevents late
reads from republishing after clear/set/remove. `providers/api.mjs` reuses the
existing cancellation-aware single-flight for transport initialization: one
waiter cannot abort another, while the last cancellation or provider closure
stops the shared setup. Existing native stream validation, byte admission,
connection reuse, bounded metrics/logging and pinned source semantics remain.


## Request evidence and optional counting

The existing AsyncLocalStorage request context owns safe requested model and
client evidence before model resolution. Claude keeps the outer HTTP context,
while its generation metrics stay separate from count operations. Selected
source/model, logical upstream calls and fixed resolution reasons reach HTTP
diagnostics; no alternate route is chosen to improve a diagnostic result.

`providers/api-token-count.mjs` is owned by one immutable manual-API
configuration. It joins bounded identical count operations with independent
waiter cancellation and keeps only bounded, short-lived 404 observations.
It does not implement a general circuit breaker, protocol translation,
inference fallback or tokenizer. Counts have their own diagnostics category;
generation failure totals do not include this auxiliary capability.

Flow rendering caches geometry until observed element size, topology, model
labels or language change. Phase-only updates retain SVG path/circle nodes.
Hidden pages stop the two-second status timer and refresh on visibility return;
foreground freshness and the existing CSS motion remain unchanged. Catalog
failure backoff is source-revision scoped and never holds the configuration
transaction during network work. Existing body serialization ownership is
retained: the ordinary manual Responses path serializes its final body once.


## Display evidence and native memory dependency

Manual upstream identity declarations live in `api-model-display` cache owned
by the connection runtime, separate from strict connection v2 configuration and
capability values. `apiCatalog` no longer stamps Unknown as a maker. Public API
catalog projection decorates display data; native model IDs, auth, source/key
identity and capability constraints are unchanged. Catalog publication guards
also guard display evidence; failures cannot introduce an empty successful
catalog or extra upstream permissions.

The token counter separates unknown capability coordination from identical
result sharing. The first real admitted count owns the capability operation.
Different inputs may consume a 404 observation, but never another input's
successful count. Waiter cancellation is independent. Known support restores
normal parallel counts; state is bounded and source/configuration owned.

`codex-memory-model` owns optional extraction-role evidence. It reads explicit
native config and uses a separate bounded read-only SQLite helper only when
needed. It reports configuration, observation or uncertainty; it never selects
a model for Codex. WebUI owns the dependency notice/confirmation. The runtime
continues to reject requests outside selected deployments, including native
background jobs. Optional evidence is excluded from service handoff business
contracts and never modifies the client files.

Request observations retain scalar output budgets, usage and fixed stop/network
fields across protocol adapters. Generation, explicit access restrictions,
capability absence and protocol discovery remain distinct. Dashed flow motion
uses CSS stroke offset on retained paths; model nodes share the same left edge.
Geometry and SVG identity reuse from 1.2.23 remain in place, with hidden/stale/
reduced-motion behavior and summary tables preserved.


## Model presentation and shared source impact

`model-display.mjs` is a pure presentation fallback. `api-model-display.mjs` retains bounded upstream names beside maker declarations in the existing revision-bound, rebuildable cache. `providers/api.mjs` exposes that evidence to `client-model-plan.mjs`, which disambiguates presentation independently of route identity. Claude uses labelOverride for client aliases regardless of the default source. No connection-schema or routing-ID migration is introduced. Existing client-file ordering and manual ownership remain authoritative.

The connection snapshot's read-only source_impacts reports actual selected consumers, removed/remaining selection counts, and default-replacement needs. Both source-close validation and the WebUI use that result; the default source alone never represents every selected deployment. An optional impact_revision protects new WebUI confirmations while preserving existing programmatic command compatibility. Settings writes remain serialized and revision checked. Source identity changes also invalidate confirmation.

Unknown client capability adapters preserve existing shared settings and report their limitation. The presentation schema and protocol capability evidence do not share an enable gate. HTTP-200 error envelopes and native SSE errors feed the existing bounded diagnostics as model.error; transport bytes and retry policies remain unchanged.

Table disclosure metadata blocks use inline-size containment: their natural height remains, while long IDs, timestamps and diagnostics do not change the table columns' intrinsic widths. Rows with details stay top-aligned so their time/source/model text remains at its original vertical position. This shared rule covers request metadata, checks and nested capability details without adding fixed empty column space. The API capability row uses the same containment boundary. Global browser replay checks each disclosure's trigger/text x coordinate, peer-row text y position, column widths and horizontal scroll at opening, mid-animation, open and closed states.

`dashboard/disclosure.js` is optional progressive enhancement of native details/summary. It uses cancellable opacity/transform animations, CSS chevrons independent of translated DOM text, and no polling/height animation. Reduced motion and hidden documents finish immediately. A resource integration test covers every script/style referenced by the shell. Flow regression measures layout reads and DOM identity under elapsed-only updates; existing geometry caches, list limits and visibility gates remain the performance mechanism.


WebUI-only appearance remains browser-owned. The `mono` palette reuses existing
semantic CSS tokens and the light/dark toggle; it does not extend terminal or
service settings. Chinese font fallback is shared through the page's font-stack
CSS variable, without remote font I/O. Flow layout aligns application node right
edges and model node left edges; existing ResizeObserver/geometry caching and
visibility-gated dash animation retain their ownership.


### CLI state and management

`terminal-state.mjs` projects existing request/source/client evidence for the live
terminal and canonical CLI views. It does not own model selection, credentials,
provider health, files or requests. TUI snapshots stay on the one-second cadence;
animation updates only its final row. `model_activity` provides actual inference
and generation activity; tool discovery is not work. The core Codex startup writer
returns observed configured/preserved metadata, which the integration snapshot
exposes only as last-checked setup evidence. Managed binding setup keeps priority.

`cli-command-spec.mjs` defines canonical paths, validated options, nearby/deep help
and handler dispatch. `cli-management.mjs` formats bounded public
snapshots and orchestrates existing loopback actions with normal prompt/private-key
input. The CLI entry exits before service startup for these commands. The single
public grammar rejects removed command roots before startup. Shared feature
handlers keep their existing behavior. Saved configuration remains readable.

The full connection snapshot exposes a management capability and per-client
binding revision. CLI connection mutations require this capability; older running
services are not silently upgraded or mutated. Source authorization uses the same
source-impact revision as closing previews. A client access-only action retains
legacy source and deployment representation; it does not migrate a GitHub-only
binding or change Codex auth mode. Explicit one-shot client sync reuses serialized,
targeted ownership writers while retaining `auto_sync=false`. Shared Claude settings
retain existing peer/manual-support protections. Disabled, unbound APIs can be
removed; in-flight credential retirement uses the existing secret lifecycle.

CLI service-preference backups use the existing bounded validator, file lock and
atomic backup/config pair with a separate backup filename. WebUI's appearance-paired
backup and version-one format are unchanged. No new history store, daemon, client
restart controller, transport policy or production dependency is introduced.


### 1.3 scope and state orchestration

CI and prebuilt releases cover macOS ARM64 and Windows x64/ARM64. `scripts/release-targets.mjs` limits publication asset collection and verification to those three targets. Intel Mac runtime, installer, updater and manual build paths remain unchanged; CI no longer tests Intel Macs or builds their runtime/privacy assets. The macOS bootstrap still rejects unsupported operating systems before downloads. `ccdx` is the only package command; old CLI roots and aliases are removed without resetting accounts, keys, selected models or client-owned files.

Startup presentation classifies each formatted line independently. Normal checks are transient; mixed-message warnings and sign-in instructions remain visible. The live region labels the Web UI address and renders enabled sources once. `preserved` remains an internal configuration result and is displayed as `Unchanged`.

Source-catalog tables keep fixed column geometry while native disclosures expand, preventing metadata width from moving the disclosure control. The API editor places its capability panel below the selected model row. Neither path adds network reads or inference.

`connection-runtime.mjs` retains one serial mutation queue and its existing synchronization coalescer. Named preparation/selection handlers separate branch-specific validation/mutation from the shared credential-write, client-sync and retirement sequence. Codex sync, Claude preparation/writing and shared App/Code capability reconciliation have local boundaries. Desktop inspection remains at the existing await point; clients are not synchronized in parallel.

A full snapshot keeps a local map of compiled client plans, including reuse during source-impact projection. Public data remains cloned and contains the same revisions/route identifiers. No persistent or global cache is added. `updateAccessSettings` retains strict validation, the lock and original-byte v1 backup, then skips an atomic rewrite only when serialized bytes already match. Skipping a file write does not skip an explicit control action or client sync.

The CLI keeps only command/version/status fundamentals before its early command dispatch. Existing tool implementations are imported in their branches; startup composition loads afterward in its previous dependency order. Native account stores, source/key identity, model projections and image/prediction behavior are unchanged.

### Context observations

`context-metrics.mjs` owns a bounded, process-local numeric projection. After ordinary provider/conversation validation, request handlers observe only bounded explicit session/subagent metadata. A process-salted HMAC includes the pinned source profile; raw IDs, prompts and credentials never enter the view. Missing identity never falls back to prompt matching. The projection neither calls nor changes the conversation source guard.

`stream-performance.mjs` feeds one terminal record to this projection, separately from its unchanged ordinary status context shape. Existing Responses/Messages usage observations supply reported input and cached input; declared window observations retain unknowns. Compaction calls are separate from regular-input series. Per observer: 64 series, 64 input points and 16 compact events per series, plus 20 unassigned requests. Snapshot sorting detects overlapping requests outside the request path; it does not infer a linear branch from parallel work. No persistence or background task is introduced.

The optional read-only `/_ccdx/ui/context` endpoint reuses loopback/Host/dashboard-header checks and rejects a conflicting Origin. It combines independent Responses and Messages observer snapshots only when requested. `context.js` owns the Usage subview and consumes the existing refresh controller; hidden views issue no context reads. Ordinary status and TUI snapshots do not serialize the retained series. Existing usage/history, auth/config ownership, prediction and image paths retain their behavior.

Messages window observation belongs to `claude-gateway.mjs`, independently of the source. It consumes the resolved route's capability snapshot first; legacy paths reuse the model already selected for alias resolution or look up cached model metadata through the existing capability interpreter. An explicit unknown snapshot does not fall back to another catalog value. Provider-applied observations may still report the actual request policy, as before. Optional metadata failures do not reject inference, and count-token probes do not create context observations. No additional network call, body scan, global cache or client configuration write is introduced.

### Protected App keys and bounded control-plane work

`claude-client-config.mjs` recognizes the App's versioned encrypted representation only for an expected local key already owned by its journal. It does not decrypt, compare encrypted bytes with plaintext as authentication proof, adopt a foreign key or rewrite the encrypted field. Model operations continue through the existing per-field journal checks, preserving user edits and restore behavior. A transient `credential_state` accompanies the corresponding App sync observation, is cleared on the next targeted sync, and is shown only in the existing sync result. No storage schema or configuration template is added.

`boundedDiagnosticText` is a presentation-only boundary: a fixed input budget precedes terminal normalization/redaction, then UTF-16 surrogate boundaries are preserved at the existing output limits. `redactDiagnosticText` itself is unchanged because validators also use its exact result. Protocol bodies and retry classifiers do not consume the bounded diagnostic copy.

`usageSummaryVersion` retains its default settled-file semantics. Its explicit unsettled read mode exposes only an observed file identity for in-flight coalescing. Usage summary and analytics readers reuse the existing abort-aware singleflight and release completed flights; they do not add a persistent ledger/index. Filters and, for analytics, time zone/calendar date scope the key. Each caller still gets an isolated aggregate. HTTP usage readers forward cancellation to active-query waiters and avoid writes to cancelled responses. The underlying bounded scan may finish; it publishes no active-file cache entry.


### Live activity

`activity-events.mjs` owns a process-local presentation channel and bounded SSE subscribers. Request counters and Responses/Messages observers expose change subscriptions; they remain the sole owners of request state. The channel subscribes only while a TUI or browser is present, coalesces changes for 50 ms and takes one lightweight snapshot for the fan-out. It reads active/retained scalar metadata, outcomes and current-run usage, without provider/configuration snapshots, file reads, catalog refreshes or inference. Per-token activity publishes only its first phase transition.

`management-routes.mjs` protects `/_ccdx/activity` with loopback/Host checks and rejects conflicting Origin or cross-site browser requests. Management streams do not enter model counters, work/drain decisions or the inference data path. At most eight streams are retained. Write backpressure replaces one pending snapshot rather than accumulating events; a blocked heartbeat closes that stream. `closeHttpServer` closes owned activity streams before waiting for ordinary HTTP shutdown.

`dashboard/live.js` owns one EventSource, liveness and page/Auto refresh lifecycle. Each connection receives a current snapshot; there are no cursors, replay storage or cross-restart history claims. A 15-second heartbeat and 45-second silence deadline replace the six-second manual-snapshot expiry for push consumers. Healthy events update only activity/counters/request tables and visible context evidence. Animation frames and elapsed time stay local. `refresh.js` retains low-frequency diagnostic, account, model, retained usage and update resources. TUI consumes the same channel directly; static setup/preferences are sampled locally every ten seconds and existing callers without subscriptions keep their previous cadence.


### Compact dashboard spacing

`dashboard/ui.css` retains the existing color/type system and grid/navigation boundaries. Shared `--control-height` and `--inline-control-height` values align controls at 32/30 px, with 44 px coarse-pointer targets; multiline choice cards keep intrinsic height. Existing narrow-header rules still own reflow. Panel/header/table/form spacing is adjusted in its existing rules rather than adding a second layout mode. Request-flow geometry continues to measure actual anchors after resize and disclosure changes. Browser replays assert actual sizes and unchanged header anchors alongside bilingual themes, model details, drafts and reduced motion.

The Auto refresh button overlays its visible and width-measuring labels in one centered grid cell. Browser acceptance measures the visible text range against the button on both axes, including ON/OFF in both languages; the outer control height alone is not alignment evidence.

In 1.3.5, expected local GET/HEAD MCP discovery replies retain their HTTP counts
and a separate bounded probe history; they do not animate model activity. Unknown
paths and security failures remain inspectable. Source catalog details explain
client exclusions from current grants, interfaces, policy and selections. They
perform no inference or automatic model selection. Removing an owned Claude
source-only flag shares the existing configuration/journal rollback transaction.

Dashboard usage analytics keeps two aggregate checkpoints within 2 MiB. A passive
listener exists only while checkpoints are retained. The existing asynchronous
writer reports before/after file versions inside its rotation lock; only witnessed
non-rotating appends queue delta lines (at most 256 KiB per checkpoint). Queries
apply those records without rescanning history. Other-process writes, unknown
changes, rotation, incomplete tails, warnings and oversized results rebuild through
the original full scan. No persistent index, polling or per-token work is added.
### Local masking boundary

`local-privacy.mjs` owns explicit consent, per-request policy snapshots, a private placeholder seed and bounded shared detection metadata. It wraps provider calls after authorization/model resolution without changing the prepared request used by local history. Completed history records restore client-visible values while signed and encrypted state stays opaque. `privacy-transform.mjs` projects supported text fields, including Responses Lite inline tool descriptions. Tool data has its own recursive restoration context, so field names and values that resemble protocol state do not exempt ordinary arguments. Restored SSE fragments retain their wire metadata; Responses custom tool input shares text's cross-fragment restoration. `privacy-stream.mjs` restores argument fragments with a value-free incremental JSON validator, original event frames and bounded placeholder tails. Complete snapshots are authoritative; initial partial snapshots seed the same channel, and output indices correlate variant item IDs without rewriting opaque identities. Error terminals release unfinished state and do not manufacture tool completion. Inserted literal-tail deltas maintain increasing Responses sequence numbers. It does not take ownership of credentials or select providers.

`privacy-model.mjs` owns verified, optional downloads and a stdio-only child process. The production npm dependency graph is unchanged. Model files are revision/SHA256 pinned; the executable is verified against the fixed component Release's checksum manifest. The downloader reuses the selected npm's network policy. Startup retains the existing preflight for already-downloaded, explicitly enabled protection; opening Settings never downloads a model. On Apple Silicon, the primary CoreML program opens or compiles when the native component loads. Compact Neural Engine programs open or compile in the background once an eligible window uses the model. Cold and startup-plus-cold performance are independently reported. A native plan is capability-negotiated and carries only a text index and pending/total window counts. It cannot resolve a native job or release its admission slot. Shared waiters receive plans independently, including callers joining an existing flight.

Disabled calls keep their original provider function and body. Strict requires complete rule and model checks before dispatch. Its wait is normally 15 seconds, with up to 60 seconds for plans with a 16 KiB pending batch or more than one pending native window (45 seconds for Antigravity on Windows). Balanced runs rules for every covered field and prioritizes the newest text for local AI. After a 15-second wait or a recoverable engine error, it retains any completed model findings and uses rules for the remaining text. A timeout reduces the next minute’s wait to two seconds. `privacy-detection.mjs` owns complete-text aliases, shared in-flight entries and two bounded native turns. Larger text entries remain whole; the new native component caches its exact token-window predictions by token IDs, without additional byte-piece overlaps. Non-O labels and exact scores stay within a separate 4 MiB/5,000-entry cache, without retaining text or token IDs. Original offsets and natural-window margin decoding remain unchanged. Supporting components acknowledge cancellation only after current windows are cached; a waiter joining a canceling job resumes after its acknowledgement. Older verified components retain their prior completion behavior. Submitted native work retains its completion promise, admission slot and valid cache result even after the last waiter leaves. Entries without waiters are skipped before submission, and retries share in-flight entries. Results are validated before entering the cache. Native input, jobs, cache and reply buffers have finite budgets; no prompt or mapping database is introduced. The child inherits only required system environment fields, not API keys or sign-in tokens.

`privacy-image.mjs` inspects supported inline image fields only when the request's saved image policy is enabled. It deduplicates identical images within the request and passes recognized text through the existing detector and replacement rules. The native worker draws replacements before the image is sent upstream. Antigravity applies masking before outbound image compression. Strict rejects an unread covered image before dispatch. Balanced preserves that image and records a bounded reason. The image OCR and optional PP-OCRv6 download use the existing component lifecycle. Worker capabilities gate OCR on Apple Silicon and Windows, and an older verified text component retains text protection during an unsuccessful upgrade.

The Magpie-derived Go tokenizer/INT8 classifier retains build support for four macOS/Windows targets; CI builds, native inference checks and publication cover macOS ARM64 and Windows x64/ARM64 only. macOS can use CoreML and otherwise falls back to CPU; Windows uses CPU. Same-host Intel measurements found native int8 substantially faster for short fields but slower for long windows than the padded CoreML CPU program. Only amd64/CoreML-CPU windows below 128 tokens use native int8; longer windows and all unmeasured devices retain the previous cutoff. CPU inference allocates its intermediate matrix workspace once per window and overwrites it across layers without changing quantization, attention or residual arithmetic. The 1.6.8 CoreML component leases up to two exclusive C-owned input providers per compiled model. On Apple Silicon, Neural Engine inference can process independent windows and texts concurrently. Each slot clears its input buffers after success or error. CoreML retains no Go input pointers. The model remains a separate download. The fixed component version and protocol are independent of a client's model ID and of future CCDX code-only updates.

Progress and readiness share the existing coalesced activity SSE. The settings controller only reads status while visible and uses a bounded-action fallback when event updates are absent. Main-page preference revisions are refreshed after masking choices change. Protected request details add replacement count and local-check duration; other request rows retain their current layout.

Local privacy failures carry a separate origin. Request-check and response-restoration messages state different outcomes. Local wait duration and checked/failed/cancelled state are bounded request metadata; the latest check and effective model readiness also feed controls. Temporary waits alone receive Retry-After. Explicit failed tool results in the latest Messages input add only a count to request metadata, without retaining their content or changing a successful model response into a claim of tool-workflow success. SDK tests use independent client parsers. Native CLI replays execute a local MCP fixture in temporary homes, return its result and require continuation; the native-detector variant additionally exercises an injected wait deadline and cached recovery using the actual component.

Stream restoration discards delivered text state and retains metadata without a second full delta copy. Incremental UTF-8 byte accounting handles surrogate pairs split across deltas without rescanning accumulated tool arguments. Per-channel raw argument data is capped at 8 MiB; retained tails, event metadata and incremental validator state share a 32 MiB budget with at most 1,024 channels. Failed or incomplete tool streams release their buffers without manufacturing completed arguments.

Claude passthrough now holds incomplete SSE frames and validates complete data before forwarding. Malformed tails do not precede the terminal error; valid final JSON without a newline remains deliverable. Capability restoration and replacement writes use the existing ownership journal in one transaction, preserving both files and ownership on failure.

## WebUI feature controls

`service-control.mjs` serializes management actions and projects saved/effective state. WebUI and CLI prediction/update commands call this same boundary. `prediction-control.mjs` coordinates existing native setup, bridge lifecycle and App launch; `prediction-preference.mjs` owns the closed-App display-setting transaction across desktop TOML and legacy state. A pending display write is explicit and never reported as visible-suggestion proof. Fresh default setup runs only before App launch and preserves saved off choices.

`image-setup.mjs` projects native GHC image availability and selection; `service-control.mjs` serializes toggle and model-selection changes. `image-retirement.mjs` removes the independent image credential, recognizable old MCP declarations and unmodified guidance. Customized files are preserved with a warning. Codex’s native image extension sends separate JSON generation/edit requests through its configured provider, saves the resulting pixels and emits image items to the App; CCDX reuses GHC authentication and maps the native alias to the saved GHC image selection. `image-models.mjs` interprets declared image capabilities independently of conversation picker flags; `clients.codex.image_model` is the canonical selection shared by controls, model configuration and the Images route. Image-only selection does not change conversation bindings or history isolation. The browser has no image API address/key form. The model compatibility action uses `doctor-compat.mjs` through local tools and requires explicit quota confirmation.

On macOS, the owned Codex launcher supplies the stdio host adapter to a new App process without changing the signed App or account. The wrapper checks that Node.js, the host entry and the bundled Codex binary are present (`--ccdx-host-check`) and falls back directly to the native Codex binary if Node.js or the host entry is absent. The host reads the loopback dashboard settings route with its required dashboard header before registering the image tool; disabled or unreadable settings leave it unregistered. A running App retains its old environment, so startup explains how to activate a missing host without restarting that App.

`codex-image-dock.mjs` adds opt-in macOS Aqua GUI-session activation (`launchctl setenv CODEX_CLI_PATH` plus an owned `~/Library/LaunchAgents/com.ccdx.image-host.plist` and `restore-dock.sh`) so Dock, Spotlight, Login Items and App auto-update launches also load the owned launcher. Ownership hashes in `dock.json` protect externally edited files and custom `CODEX_CLI_PATH` values; setup rolls back atomically on failure; `client-integration.mjs` defers saved Dock refresh to normal startup and post-commit handoff activation (`retireImages()`) so warm-worker promotion and rollback never mutate fingerprinted Dock files before commit; `doctor.mjs` performs read-only inspection only; and `service-worker.mjs` includes Dock files in `clientStateFingerprint` only when present so existing non-Dock upgrades preserve identical fingerprints.

The existing supervisor accepts a bounded manual update request as well as its optional nightly scheduler. Both use the same staged package verification, immutable worker, state-transfer, installation commit and rollback path. Manual and scheduled updates are mutually exclusive; settings operations contribute to busy state and stable prediction intent/trust participate in the state fingerprint; the legacy image credential path remains in this fingerprint for old-worker compatibility, and legacy image cleanup runs only after activation; native port allocation and App stat bookkeeping do not. Warm handoff suppresses first-time prediction setup and pending display writes. Explicit prediction reconfiguration replaces the old bridge after committing trust. An unowned installation falls back to the existing standalone launch and exposes that self-update is unavailable. No inference protocol, privacy transport or native authentication path is changed by these controls.

Native discovery, configuration and startup environment inspection run in bounded temporary `prediction-operations.mjs` workers. PowerShell, certificate and filesystem work do not block the gateway event loop. Registered-App discovery precedes default trust/proxy setup; missing Apps leave core startup available. Private environment results feed only bridge initialization and are not returned by WebUI actions.

### Stable Messages prefixes and bounded privacy work

`messages-system-policy.mjs` selects transformation from the resolved endpoint capability, separately from client alias mapping. M365 declares native inline system support: only leading system messages join the top-level system field; later messages, cache-control blocks and signed history remain in order. Other Claude App API endpoints retain the prior legacy transformation unless their model explicitly declares `mid_conversation_system`; ordinary API passthrough is unchanged. History ownership validation accepts only text in inline system messages and fingerprints conversation turns independently of instruction placement, as it already does for top-level system text. Canonical and legacy journals therefore retain current signed tool continuations across this upgrade; tool and signature checks remain enforced. This is a protocol capability, with no App version or model-name pattern.

M365 count-token capability probes use the existing bounded API count coordinator before privacy detection. One source/model/header scope shares its initial probe; real 404 responses suppress further count probes for 60 seconds. Generation is independent and no estimate is fabricated. Long-text rule detection caches hashed keys and span metadata within 1 MiB/2048 entries. Neural detection uses its separate bounded cache, committing valid completed batches even after callers leave. Cancellation skips work not submitted, while a non-interruptible native job retains its shared completion and physical admission slot until reply/deadline. Numeric neural secret predictions require an adjacent secret label; deterministic secret rules remain effective.

Responses records retain explicitly reported zero token counts and derive totals only when both input and output are known. Native cumulative Messages counters merge across sparse events. Identical cache aliases within one report count once; contradictory aliases are excluded from paired cache-rate evidence and marked invalid. Historical raw logs remain unchanged; summaries retain unambiguous observed counts and mark conflicts. Plain/table CLI output and daily analytics distinguish absent counters from explicit zero. Usage recording remains independent of response delivery.

Native components stage under `components/<release>` without replacing a running executable. Receipts bind the release, SHA256, protocol ABI and model revision; verified older versioned components are considered in descending version order within a bounded set. Known pre-metadata 1.3.6/1.3.9 receipts retain explicit compatibility. A staged component is adopted on the next load only after all physical jobs finish; in-flight work is never killed for an upgrade. The model download contains three pinned portable files. CoreML caches its locally compiled output separately under the model directory. No model mapping or request text is persisted.

### CI and release evidence

Unit suites are automatically discovered on macOS and Windows with Node 22.15 and 24. A temporary HOME and an OS-variable allowlist keep developer credentials and configuration out of unit fixtures. Installer/network replay jobs retain their explicitly configured proxy and certificate policy. Browser theme cases run in four parallel palette groups without reducing the language/theme/viewport matrix. Independent checks continue after another check fails, and any failed check keeps the result failed. Native client versions are pinned; compatibility baseline coverage remains separate.

Each native platform build also exercises the actual classifier with fixed Codex and Claude Code clients against an isolated synthetic provider, including timeout/cached recovery and real tool continuation. Simulated-classifier replays remain separately named coverage.

Publication requires the explicit complete platform/Node/browser CI matrix on the exact tagged commit. It reuses that run's three runtime and three privacy artifacts and records source commit/CI provenance beside the single source tarball. Existing shipping assets are validated before writes; matching assets are preserved and mismatches stop recovery. npm first receives a version-specific verification tag. After that upload and the byte-for-byte public GitHub asset check, the workflow sets GitHub Latest for the verified version. A newer GitHub Latest prevents promotion of an older release. Public npm package bytes, a fresh native installation and the public receipt are checked before npm latest is promoted without re-uploading. Temporary-tag removal follows verification; an explicit 403 is recorded as denied cleanup without invalidating the verified version or changing permissions. Other unexpected cleanup errors remain failures. The final npm receipt is downloaded again. Public npm processing has a finite ten-minute verification window. Recovery selects the original publication artifact and skips npm upload and rebuilding. Recovery preserves the Latest status of an already-public release. The generated release receipt does not checksum itself.

WebUI copy keeps its existing layout, controls, fonts and icons. Redundant branding and Codex-only tags are omitted in their existing contexts. Switches retain pending/error and saved-versus-effective distinctions; applicable scope, restart prerequisites and operation consequences remain visible. Local-masking sections use localized accessible names after the redundant category heading is removed. TUI/CLI commands retain explicit states and share the same control service.

Performance comparison is separate from runtime logic and reports paired timing without blocking publication. Each paired sample runs its JS detector and native helper in fresh processes, with copied model files at the same owned path. An exact binomial interval on paired medians retains uncertain and regressing observations. Classifier-result and reuse assertions remain blocking. The separate qualification workflow is manual only. Completely cached detection bypasses waiting machinery; uncached work retains its original bounded wait and physical acknowledgement.

The 1.3.13 native helper groups uncached short CPU sequences under the existing shared core budget. Groups retain at most 512 total tokens and 16 KiB text. The existing core budget is divided between sequence workers, including its remainder, instead of repeatedly creating a full-budget partition for every short field. Tokenization, position IDs, attention scope and dynamic quantization remain per sequence. Already-known windows and single uncached sequences retain their previous paths; long and accelerator-eligible windows use the existing reader. Cancellation waits for physical acknowledgement, completed windows remain reusable, and the complete check still precedes upstream calls. Status advertises cpu_short_batch and reports cpu_batch_groups/cpu_batch_windows without retaining values.

`claude-app-contract.mjs` reads bounded installed macOS archive declarations and consumers, extracts native effort profiles, and caches by installation identity. Lightweight file hints and the existing refresh path coalesce revalidation outside inference. `connection-runtime.mjs` replaces the capability snapshot and clears compiled plans before owned synchronization. Profile entries and discovery replies carry identical `behavesAs`/`behaves_as` and effort caps. Neutral route identity stays source-qualified; previously published aliases remain resolvable. Legacy inspected adapters remain available when a newer native contract cannot be checked. Non-contiguous effort sets are declared as limited instead of remapped. Shared capability-map reconciliation preserves manual entries and unchanged original restoration state. Native profile loading may require a normal client restart; requested and sent effort observations do not establish unobserved picker adoption.

`client-effort.mjs` separates declared source effort sets from native menu presentation. Exact native contracts remain preferred; otherwise the existing client-model form offers source-declared values without model-name cases or level remapping. The optional Claude App deployment `reasoning_effort` is compiled into an internal route-record default, not native model metadata or provider configuration. Authenticated client/source/model resolution pins it with the capability snapshot. The gateway shallow-copies only a generation request missing `output_config.effort`, preserving its history and output-format fields. Explicit App values retain the existing validation path. Count-token requests and other clients never receive the default. Removed defaults remain configured for correction and fail before forwarding when needed. Drafts, revisions, source isolation and Save/Discard retain their existing boundaries. App inspection remains read-only; the signed model-catalog channel, binaries, trust roots, session-host mode and tool permissions are not changed.

Usage presentation maps configured api_ identifiers to current provider labels after aggregation. Rows, chart filters and historical statistics keep their original keys. Provider-label changes refresh only the table/model labels, preserving the selected raw model key, day and existing chart nodes. The native capability replay disables usage persistence and gives its process a temporary usage path; no production filter recognizes test model names or response IDs.

## Native image recovery and request correlation

`image-control.mjs` owns explicit check/repair/open operations for WebUI and terminal commands, reusing client configuration, host preparation and the existing prediction-aware launcher. Repair cannot kill an App or start another service. `image-host-state.mjs` retains bounded, process-local host evidence; the stdio bridge reports initialization and successful new-thread registration through the protected same-origin settings channel without blocking model traffic. Reporter work is bounded and aborted when the original CLI exits. Runtime evidence never contains prompts, images, paths or raw chat identifiers and cannot establish registration in unobserved chats. Manual loopback checks echo a nonce and explicitly identify their Node-only scope.

The existing salted session observation is projected into request metadata. Active requests can reference the previous retained request from the same anonymous session, application and provider; this does not change request routing, history or tool caches. Chat endpoint recognition accepts both `/chat/completions` and `/v1/chat/completions`. Bare JSON error lines in a Messages event stream terminate with an explicit protocol diagnostic rather than waiting for message_stop; normal SSE frames retain their bytes.

## Boundary reliability

Native image failures cancel the vendor response and project safe JSON; API Responses compatibility consumes the existing sanitized error once and retains its metadata. Image history collection records whether the current container appended references instead of rescanning previous containers.

The stdio host uses a paused-source line pump only while a destination is blocked or a frame requires asynchronous work. Passthrough stays synchronous. Both directions serialize destination writes; output batching is bounded by the destination high-water mark plus one complete frame. Child close, input cancellation and stdout drain are coordinated before removing listeners. Host-tool registration, image return items, account/approval traffic and App launch ownership are unchanged.

`bounded-file.mjs` and `atomic-file.mjs` provide asynchronous bounded reads and durable single/paired writes for request-path state. Other synchronous configuration callers retain their APIs. Conversation admission and company-account guards use abortable asynchronous lock waiting with their prior timeout/stale policy. Messages transfer plans reserve in-process ownership while committing; primary and marker writes retain rollback behavior. JSON/SSE delivery awaits the applicable commit, and settled source checks keep a synchronous cached path. No new cache, file format or provider-selection policy is introduced.

## Shared Codex App restart and source reliability

The image and input-suggestion panels share `codex-launch-control.mjs`. On macOS the WebUI can use system bundle launch if optional integration checks fail. It tracks system launch or activation, image-host readiness and the suggestion route independently. The image path carries the verified executable into process inspection even when suggestions are disabled. `codex-app-control.mjs` associates live host reports with the verified macOS App by process ancestry and checks its prediction PAC argument without treating another process's host or an unobserved chat as proof. Its AppKit control targets only the verified bundle path and PID. A restart requires an explicit user action, prepares enabled routes, asks the App to quit normally, waits for exit, applies any pending prediction display setting and then uses the existing launcher. A refusal, unknown identity, multiple Apps or timeout stops the action without force-quit. A failed post-close display write stays pending and is reported after the App is reopened. Host evidence is accepted independently of serialized settings operations so a restarting App's short-lived report is not lost behind its own restart. When Codex launches before CCDX starts, `codex-image-host.mjs` schedules bounded unreferenced retries for an undelivered `connected` report (cancelled on exit or first successful report), and later host tool events also re-establish evidence if CCDX restarted while the host remained live.

The managed Codex catalog projects explicit source input modalities ahead of native templates and checks GitHub priority eligibility against the full live source registry. Unknown modality metadata keeps the prior fallback. Source identities, selected models and routing remain unchanged.

`safe-upstream-error.mjs` reads only failed image or custom API responses, with a 64 KiB size bound, a 200 ms timer and four concurrent readers. Default evidence exposes only fixed categories, validated parameter paths, numeric maxima and local messages. Original status, stable CCDX codes and validated Retry-After remain intact. Error-header callbacks normally release request admission before the optional body read; an eligible explicit compatibility rejection retains admission through its one retry. Image processing slots are released before their error read. Count-token singleflight forwards callbacks only to the appropriate waiters. Successful requests never invoke the reader.

## Client updates and streaming boundaries

`client-versions.mjs` inspects bounded local App metadata asynchronously after service readiness. It coalesces checks, preserves a corrupt observation file, and atomically records only installed versions, builds and change times. A timed-out inspection cannot block service startup or inference. The current App process and actual capability adoption remain unverified. Version changes also trigger Claude contract revalidation. A changed installation identity invalidates contract and compiled-plan caches, while unsupported controls preserve their owned fields. The existing model-refresh timer, manual checks and a nonblocking service-reuse notification schedule observation; a disabled timer leaves startup and manual checks available.

The Codex catalog retains at most two previously verified bundled catalogs in memory when the client supplies an exact prerelease/build version. A binary identity change during extraction, or two binaries reporting the same exact version, prevents that retained fallback. Requests containing only a core version keep their existing matching behavior and report its limited precision. No catalog is fetched from the network and no new persistent model cache is introduced.

Responses and Messages parsers, Chat line reading and the privacy restoration layer accept LF, CRLF and CR SSE lines. Existing output ordering, retry eligibility, error handling, comment heartbeats and backpressure remain. Source-lock cancellation signals reach both Responses handlers without changing ownership rules.


### API diagnostics, request purpose, cooldown and import

`safe-upstream-error.mjs` reads failure bodies within existing time/size/concurrency bounds. Only fixed categories, allowlisted parameter paths and bounded technical maxima leave the reader. The API wrapper adds source/model/protocol and local request identity, retaining a safe upstream request ID. Default failure evidence excludes vendor messages and payloads.

`upstream-error-capture.mjs` owns explicit, process-local one-shot consent shared by API instances. The existing same-origin settings action and `requests diagnose` command arm an enabled Messages source/model for ten minutes. The first matching 400/422 claims the capture before reading its body, using the existing reader bounds. Explicit diagnostic text removes the actual source key and common credential/content echoes before the 512-character bound. State retains the result even if an existing compatibility retry succeeds; cancellation invalidates in-flight completion. Capturing does not write settings, request bodies or transcripts, add timers or make model calls. Success paths do not scan diagnostic text.

`model-capabilities.mjs` validates explicit limits and protocol-scoped supported-parameter lists. Unknown declarations remain absent. `provider-cooldown.mjs` holds three bounded interface states per API instance. Two confirmed transport failures or temporary server failures open a five-second cooldown, extended by bounded Retry-After. One real request becomes the recovery attempt; client cancellation leaves recovery available. Credential/config instance replacement resets this state. No traffic is switched or replayed by cooldown.

The API provider reuses a cached healthy network directly. Its Messages alias table is validated and built lazily once per provider instance. Configuration changes replace that instance and its table; ambiguous catalogs retain their original rejection behavior.

The request context validates a scalar purpose enum. New usage rows and bounded request metrics carry the purpose; the query layer treats missing legacy tags as unknown. Default totals retain every purpose and existing failure/partial/unknown accounting. Compatibility doctor requests set the local purpose header, which is not a vendor credential or payload field.

`source-import.mjs` interprets only supplied bounded JSON shapes and returns metadata drafts. It invokes existing API validation, removes foreign cached evidence and credential values, reports conflicts, and grants no client access. WebUI draft review reuses the API editor; explicit CLI application reuses the existing save transaction and private key input. No foreign account discovery, executable config loading or multi-source automatic application runs.


## Shared context compression

`context-compaction.mjs` owns native-first execution, source/model-scoped support observations, two-operation admission, bounded recovery and internal usage attribution. `context-compaction-plan.mjs` preserves user/system content, opaque blocks and connected tool-call/result components while selecting completed assistant/tool history. Chunk work uses a UTF-8 byte bound. The planner uses the smaller applicable limit from the prompt cap and the total context window after reserving output. An upstream-reported limit tightens the corresponding bound. Four chunks and one merge are followed by at most one original-operation retry. Unknown limits and incomplete outputs fail closed, without editing client transcripts.

`context-compaction-wire.mjs` builds source-local summary requests with unchanged model/reasoning controls and no executable tools. Its bounded JSON/SSE reader accepts only complete text summaries, tracks cumulative usage without inventing missing fields, and cancels without waiting for a stalled source cancellation. Fragment arrays avoid repeated growing-text copies. Existing native stream forwarding stays unchanged.

`context-compaction-seal.mjs` distinguishes gateway summaries from native-source envelopes. AES-GCM uses the existing local client identity and connection scope; no new key file is introduced. Native opaque state remains byte-for-byte inside its envelope, cryptographically bound to its private restoration map. Only authorized input expansion imports the map into the response privacy session. `privacy-transform` exposes process-local mapping snapshots only for this purpose; normal response completion releases maps. No prompt or plaintext mapping is persisted.

Responses accepts both the compact endpoint and a terminal inline compaction trigger. It expands owned state during its existing history traversal, before provider ownership checks; vendor state is never reinterpreted. The complete compacted output remains canonical. Claude compaction is classified only by native gateway hint metadata, and Antigravity by explicit request types plus observed source ownership. Unattributed background traffic keeps its existing policy. Settings, CLI/TUI and context/usage observations expose the same service; non-compaction inference adds no counting or summary calls.

`responses-errors.mjs` maps confirmed pre-stream HTTP context overflows to a terminal `response.failed` SSE event for streaming Responses callers. The event uses `context_length_exceeded`. Request diagnostics store both the downstream and upstream status, and explicit content-policy rejections retain priority over overflow prose and aliases.


The implementation takes the native/gateway-state ownership separation from [Magpie's native compaction design](https://github.com/yetone/magpie/blob/main/internal/gateway/native_compaction.go). The empty-reasoning boundary follows [Floway's input fix](https://github.com/Menci/Floway/commit/02f819f41a2e), and source/model-scoped observations follow its isolation principle. Counting/generation control parity follows [LiteLLM's correction](https://github.com/BerriAI/litellm/commit/5849906ddb2f); source endpoint declarations retain the protocol-selection principle demonstrated by [CC Switch](https://github.com/farion1231/cc-switch/commit/86c749b98e76). No upstream runtime, Redis or wholesale intermediate representation is added.

## Tool activity

`tool-activity.mjs` stores bounded, memory-only metadata behind each stream-performance observer. Existing parsed Responses items, Messages blocks and Gemini function calls supply tool names and scoped identifiers; no argument or output body is copied. The existing session/profile HMAC and application label isolate result matching. Results match call IDs, with a unique-name-only fallback for Gemini. Request completion changes generated calls to waiting, never to successful execution. Observable returned results, source failures and cancellation terminate the corresponding observations. Live response activity renews preparing observations with at most one notification per second per request. Missing evidence becomes unknown after 90 seconds, with a bounded late-result window. Snapshot reads perform lazy retention cleanup; there is no server polling loop.

The WebUI consumes this metadata through the existing activity subscription. `dashboard/tool-activity.js` draws only the selected style, caches layout/theme measurements, caps drawing at 30 fps and DPR 1.5, pauses hidden/off-screen/reduced-motion views, and stops terminal cues within 0.9 seconds. Assembly line is the default; Beam ring and Grid are alternatives. Removed styles fall back to the default and Off retains state text. With no pending calls, conversation-purpose active requests supply processing/reply cues; internal diagnostics and terminal requests are excluded. Non-live request snapshots expire after six seconds. Local deadline timers stop stale activity even when the stream has no new events. Native controls, theme variables and the language dictionary preserve the existing UI contract. Existing `requests --active` and `requests tools` grammar also drive TUI discovery.

## Dashboard assets

`dashboard-assets.mjs` owns the loopback asset allowlist and the ordered bootstrap bundle. The theme runs before paint; language and the bootstrap run in deferred order. Connection editors mount on their own views. Requests load only the selected drawing asset. Cold reads verify the installed package version around each file load.
