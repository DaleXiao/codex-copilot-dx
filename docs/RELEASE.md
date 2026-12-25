# CCDX 1.8.1

- Keep CCUI updates in the same card across tool calls and preserve the latest value when a row is updated. Support live updates on Chat Completions routes and report incomplete or truncated updates.
- Align the starting slider value to its step and make the live status and calculated result easier to read.
- Improve Claude App and Claude Code request attribution and return Anthropic-format errors from the shared gateway.
- Keep OAuth and OpenID discovery probes out of request failure metrics.
- Resume compacted Claude tool turns and preserve active tool history under cache pressure.
- Improve Antigravity diagnostics for upstream stream errors and missing token usage.
- Warn when the native prediction bridge certificate is about to expire and renew it during setup.
- Require an explicit loopback Host header on protected local routes.
- Support documents and search results on compatible Copilot routes, including Claude history transfer with search results.
- Fall back to a plain-text summary when native Codex compaction rejects unsupported input items.
- Release temporary request data earlier on streaming routes to reduce memory use and close CCUI cards when an upstream retry cannot start streaming.

Unverified: The native Codex Desktop card and physical Windows hardware.
