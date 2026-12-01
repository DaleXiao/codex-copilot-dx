# CCDX 1.5.10

- Continue an Antigravity gateway conversation from confirmed results when a new message interrupts an unfinished tool batch. Recovery safeguards keep old tools from being dispatched again.
- Send stream headers as soon as the source accepts a streaming request, including when the first reply comes after a long wait. Preserve distinct tool calls when the source reuses an ID.
- Recover interrupted Codex connection settings on the next sync while preserving edits made outside CCDX.

Unverified: the affected Mac's Antigravity App session.
