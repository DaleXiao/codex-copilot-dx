# CCDX 1.5.18

- Antigravity removes Gemini thought signatures before sending verified Copilot history to Chat Completions. Google sign-in in the standalone App, CCDX gateway mode, and Antigravity in the Gemini App can reuse the same local tool receipts when the original account, model, and conversation match.
- Antigravity can compact verified Copilot tool history and continue in the same conversation. Compaction reads the original receipts. Equivalent tool-result replays are blocked before dispatch.
- The Codex native tool launcher uses the installed CCDX path across service updates. Codex can start when its optional tool host is missing.

Unverified: continuation of original affected conversations whose tool records are no longer available.
