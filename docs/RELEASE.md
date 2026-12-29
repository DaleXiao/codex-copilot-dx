# CCDX 1.8.5

- Use each provider's prompt limit when advertising input capacity to Codex, Claude, and Antigravity. Antigravity's WebUI shows the total context window.
- Reserve output tokens against the total context window while honoring a separate prompt limit during context summaries.
- Report streaming Responses context overflows in the format Codex recognizes, so it can compact the conversation on the next turn. Keep the upstream HTTP status in request diagnostics.

Unverified: Long conversations against live providers in desktop clients and checks on physical Windows hardware.
