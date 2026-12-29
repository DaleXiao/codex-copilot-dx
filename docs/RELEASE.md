# CCDX 1.8.4

- Keep Bark completion notifications working when Codex rewrites a session log, even if the file size stays the same. Preserve complete log entries for Codex, Claude Desktop Code, and Antigravity.
- Mark CCUI panels complete only when their terminal response has been sent to the client.
- Read Codex, Microsoft 365, and conversation routing JSON files saved with a UTF-8 byte order mark.
- Preserve explicit authentication errors during context compaction when the upstream response includes an endpoint diagnostic.
- Clean up incomplete prediction credentials after Codex closes, including when predictions are already off.

Unverified: Native Codex Desktop card behavior and Windows hardware.
