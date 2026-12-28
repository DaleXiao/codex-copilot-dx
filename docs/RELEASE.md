# CCDX 1.8.3

- Preserve structured content-filter refusals and recognize more authentication or permission errors on compaction requests that return HTTP 404.
- Hide recognized CCUI update fences in failed non-streaming replies without applying panel updates.
- Keep CCUI slider values and calculations aligned with their decimal steps, and collapse unused controls.
- Issue new prediction bridge certificates for 365 days and make interrupted credential cleanup retryable.
- Keep local privacy masking and restoration working with deeply nested JSON.
- Cancel in-flight proxy handshakes when the caller cancels a request.
- Read local JSON settings and caches saved with a UTF-8 byte order mark.
- Require a backup before migrating or compacting the Antigravity continuation database.
- Serve non-WebSocket HTTP upgrade offers over HTTP/1.1 on supported Node versions.
- Enforce an absolute deadline before forwarding the buffered prelude of retryable Responses streams.
- Prevent Bark from replaying stale completions and resume scanning correctly after Codex rewrites an active session log.

Unverified: The native Codex Desktop card and physical Windows hardware.
