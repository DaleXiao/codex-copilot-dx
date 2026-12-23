# CCDX 1.7.13

- Center the Request Flow connections on each app and model row. Keep the two sides aligned and let the panel grow to fit more requests.
- Harden Bark session scanning against symlink swaps across scan batches and retry failed Bark notifications up to three attempts instead of dropping them permanently.
- Harden macOS Dock image host setup and cleanup: detect and clean up CCDX-owned orphan files while preserving external files, roll back newly written launchers on setup failure, avoid re-enabling after partial disable, tolerate one-shot LaunchAgent exit races, distinguish Dock-launched hosts from CCDX-launched hosts, and periodically reconnect idle image hosts after a cold CCDX restart.
- Surface detailed Dock and image errors in `ccdx app codex image` commands and allow `ccdx app codex image dock status` to inspect local Dock state when CCDX is stopped.
- Keep dashboard setting controls disabled until post-save refreshes complete, show the Codex icon for `codex_cli` request rows, and normalize equivalent Windows Codex MSIX manifest executable paths.
- Align Claude gateway request admission defaults with runtime body and queue settings, emit `overloaded_error`, structured admission codes, and `Retry-After` on local `503` rejections, release admission leases as soon as M365 or Copilot upstream error headers arrive, and preserve the requested model and stream mode in telemetry when a request fails before dispatch.
- Return structured JSON error bodies for empty `4xx`/`5xx` upstream replies, preserve stalled error-body timeout diagnostics through M365 and Claude health probes, and enforce bounded error-body read timeouts on GitHub Copilot Chat and Responses bridges.
- Preserve outer error codes, messages, details, and quota precedence when upstream responses wrap nested error objects or pair vendor codes with quota exhaustion.
- Track physical SQLite page and WAL usage in Antigravity continuation storage so background reclamation, incremental vacuum, WAL truncation, and `ccdx doctor --fix` compaction keep on-disk files within budget without slowing active requests.
- Mark Antigravity recoveries older than 7 days as stale in `ccdx app antigravity recover` and `ccdx doctor`, and add explicit `--dismiss --id` and `--prune-stale` cleanup actions to retire abandoned recoveries and unpin old conversation scopes safely.
- Known warm-upgrade note: after a one-time warm upgrade from 1.7.11 to 1.7.12, an already-connected Codex App image host re-registers on its next chat or periodic keepalive probe; warm handoffs from 1.7.12 onward preserve connected host state automatically.

Unverified: Manual layout checks on physical Windows hardware and real macOS Dock relaunch / login-item verification.
