# CCDX 1.7.12

- Fix incorrect “Codex not installed” status on Windows when the Codex and Skydive manifest entries share the same executable.
- Show Codex, Claude App, and Antigravity icons in Request Flow and Recent Requests.
- Add macOS Dock automatic image host setup (`ccdx app codex image dock status|enable|disable|repair` and Dashboard controls), including live host connection state, preserved external `CODEX_CLI_PATH` notices, and automatic host reconnection across CCDX restarts and warm handoffs.
- Speed up Bark scanning of large local Claude session directories while enforcing symlink checks.

Unverified: End-to-end app launch, native Predictions and Native Images on the affected Windows Store build; real-machine macOS Dock, Spotlight, Login Items, and Codex auto-update relaunch acceptance for Dock automatic image host.
