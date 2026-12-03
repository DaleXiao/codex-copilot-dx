# CCDX 1.5.16

- Codex input suggestions stay available after a cold launch when the desktop App reuses parts of its startup configuration.
- Antigravity keeps the output-limit or safety status of a Copilot turn and discards unissued tool calls. The standalone App sees a broken stream if the signed-in Copilot account changes before the gateway can settle the turn.
- Custom Gemini streams can finish when the first of several candidates omits its default index.

Unverified: Windows desktop cold launch and the original Copilot stalls in affected conversations.
