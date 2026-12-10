# CCDX 1.6.13

- Keep HTTP failure labels on one line in Recent requests. Open Details to see the HTTP status code.
- Stop automatically repeating interrupted Antigravity turns whose delivery is uncertain. Continue from confirmed progress with a new message.
- Improve Antigravity continuation storage under pressure while retaining existing recoverable history.
- Detect stale Codex image launchers and improve the repair and diagnostic output.
- Avoid premature background refreshes for short-lived Copilot tokens.
- Manage an opt-in macOS background service with `ccdx service`. Supervised updates wait for Antigravity gateway connections to close before handing off its endpoint.

Unverified: Windows hardware, live Antigravity continuation, and LaunchAgent management on an installed service.
