# CCDX 1.8.11

- CCUI refreshes focused fields when the model updates them and saves input-method text only after composition commits.
- Changing available options keeps CCUI controls, linked values, and shared state in sync. Panels can switch from legacy metrics to a dynamic layout even after filling the old metric budget.
- Completed static panels stop polling. Concurrent panels finish with their own conversation.
- Chat streaming skips error classification on ordinary chunks. Image requests reuse parsed headers and defer base64 sizing until the request exceeds its size limit.

Unverified: Interactive CCUI use in a live Codex Desktop window and physical Windows hardware.
