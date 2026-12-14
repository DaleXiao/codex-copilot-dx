# CCDX 1.6.19

- Add optional local OCR redaction for inline images across Responses, Messages, Chat Completions, and Gemini Antigravity requests, using OS-native OCR (Apple Vision on Apple Silicon Macs, Windows OCR on Windows x64/ARM64) by default and an optional on-demand PP-OCRv6 model for dense or CJK screenshots.
- Upgrade the optional native privacy component target to v1.6.19 on Apple Silicon and Windows x64/ARM64 while keeping Intel Macs explicitly on the legacy v1.3.13 text-only component and preserving legacy text redaction if a component upgrade is unavailable.

Unverified: native Windows hardware and Intel Mac (darwin-x64) hardware.
