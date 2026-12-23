# CCDX 1.7.13

- Center the Request Flow connections on each app and model row. Keep the two sides aligned and let the panel grow to fit more requests.
- Harden Bark session scanning against symlink swaps across scan batches and retry failed Bark notifications up to three attempts instead of dropping them permanently.
- Harden macOS Dock image host setup and cleanup: detect and clean up CCDX-owned orphan files while preserving external files, roll back newly written launchers on setup failure, avoid re-enabling after partial disable, tolerate one-shot LaunchAgent exit races, distinguish Dock-launched hosts from CCDX-launched hosts, and periodically reconnect idle image hosts after a cold CCDX restart.
- Surface detailed Dock and image errors in `ccdx app codex image` commands and allow `ccdx app codex image dock status` to inspect local Dock state when CCDX is stopped.
- Keep dashboard setting controls disabled until post-save refreshes complete, show the Codex icon for `codex_cli` request rows, and normalize equivalent Windows Codex MSIX manifest executable paths.
- Known warm-upgrade note: after a one-time warm upgrade from 1.7.11 to 1.7.12, an already-connected Codex App image host re-registers on its next chat or periodic keepalive probe; warm handoffs from 1.7.12 onward preserve connected host state automatically.

Unverified: Manual layout checks on physical Windows hardware and real macOS Dock relaunch / login-item verification.
