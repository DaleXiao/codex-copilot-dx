# CCDX 1.7.11

- Send Claude Desktop Code Bark notifications after the main task finishes, with one notification per user request.
- Fix dark patches on the Siege tank in monochrome themes.
- Keep Claude App replies using Copilot Responses within the configured stop sequence, preserve tool calls confirmed before the stop, and report genuine upstream errors.
- Preserve confirmed tool continuation when reopening Antigravity conversations, and keep Responses messages in order while a tool call is in progress.
- Preserve partial output when a stream fails and report truncated streams as errors. Keep the local request-failure history within its configured limit.
- Keep credential redaction active around pagination labels and avoid redacting ordinary mentions of cursor tokens.
- Preserve streamed compression summaries when the source ends with an empty message, and remove redundant reasoning state from completed turns that have been compressed.

Unverified: End-to-end Bark delivery from a live Claude Desktop task and live Claude App replay against GitHub Copilot MAI.
