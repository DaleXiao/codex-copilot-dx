# CCDX 1.8.7

- Stream interactive JSX panels with linked controls, charts, tables, diagrams, and session images through the experimental CCUI setting. When both features are enabled, CCDX routes structured interactions to CCUI and freeform visuals to native Visualize.
- Keep saved choices when an older update arrives and retain eligible drafts when a layout changes. Keep keyed metrics and derived controls in sync, allow clearing numeric inputs, and accept larger encoded CCUI requests within panel limits.
- Distinguish upstream request-size errors from context overflows so oversized image requests can use image reduction. Use the reported prompt limit for compaction when available and prevent retries after Responses output or panel updates have been committed.

Unverified: End-to-end CCUI interaction in Codex Desktop, long conversations against live providers, and physical Windows hardware.
