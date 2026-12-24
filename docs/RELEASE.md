# CCDX 1.8.0

- Preserve Claude Code `/compact` billing headers with the new request, message, project, and counter fields when they match the expected formats.
- Accept additional Gemini thinking levels and dedicated tool-result turns. Preserve numeric and nullable tool enums during generation and token counting.
- Recover from supported custom API sampling refusals and remember compatibility by operation, model, and thinking mode.

Unverified: Live Claude Code `/compact`, native Gemini and Antigravity sessions, and upstream sampling refusals on custom APIs.
