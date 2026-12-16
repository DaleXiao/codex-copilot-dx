# CCDX 1.7.3

- Preserve the original Antigravity error when the same request cannot be retried, and improve continuation diagnostics in Google sign-in mode.
- Allow bounded retries when an Antigravity stream drops before delivering text, reasoning, tool calls, or a finish frame.
- Raise the size limit for serial Antigravity tool batches.
- Clean up managed CoreML and E5RT caches on macOS while preserving caches in use.
- Accept Gemini function-role replies, handle blank Claude system blocks, and preserve upstream retry guidance on errors.
- Reduce unnecessary serialization when checking visual history limits.
- Reduce memory overhead in the native privacy guard and improve restoration of OCR placeholders in replies and tool arguments.
- Make Windows overnight-update process checks more reliable.

Unverified: live Antigravity disconnect recovery, Windows and Intel Mac hardware.
