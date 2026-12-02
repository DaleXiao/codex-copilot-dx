# CCDX 1.5.15

- Antigravity gateway can recover more long conversations after history compaction, an App restart, or renewal of credentials for the same verified GitHub account. Matching retries can reattach before content delivery. Already submitted tool receipts stay protected against duplicate dispatch.
- The standalone App can show an error when a Copilot or custom Gemini stream ends early. Send a new message in the original conversation to continue from confirmed progress. Request details show the timing of response headers, first bytes, and visible output.
- Copilot tool calls keep their accumulated arguments when a stream sends a null tool field. Custom Gemini sources retain their original signed history when CCDX can verify it.
- The WebUI opens model details across the full catalog row. CC Switch discovery and file import skip entries that require a managed account.

Unverified: the affected Macs' original conversations and live upstream behavior during a prolonged outage.
