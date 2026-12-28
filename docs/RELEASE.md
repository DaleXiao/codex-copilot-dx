# CCDX 1.8.4

- Keep Bark completion notifications working after same-size Codex log rewrites and preserve complete entries at the edge of a bounded log read.
- Mark CCUI panels complete only when their terminal response has been sent to the client.
- Read UTF-8 BOM-prefixed M365, conversation routing, and Codex JSON configuration.
- Preserve explicit authentication errors during context compaction when the upstream response includes an endpoint diagnostic.
- Clean up incomplete prediction credentials after Codex closes, including when predictions are already off.

Unverified: The native Codex Desktop card and physical Windows hardware.
