# CCDX 1.5.17

- Antigravity can restore repeated tool calls when the verified history and original receipts identify their issued IDs. Replaying a turn with the same verified receipt and following input is blocked even if the earlier history changes.
- The WebUI tool activity panel offers a robot typing animation.
- Copilot prompt-limit errors use the existing context-limit diagnostics.

Unverified: real App replay of the older affected conversations and recovery after compaction removes the original tool checkpoint.
