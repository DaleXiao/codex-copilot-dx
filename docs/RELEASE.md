# CCDX 1.8.12

- Open Codex from the macOS WebUI after an in-app update. The WebUI reports pending input suggestions and native images separately and brings an existing window forward when it can.
- Compatible macOS Codex updates can reuse existing input-suggestion trust and the saved bridge port after CCDX verifies the updated App. Native image launch recognizes changes to the App's executable name.
- CCUI panels render updates with less repeated work. A completed panel can still show session images that arrive shortly after its initial layout, and live panels wait for changes without busy-polling.
- CCUI keeps edited numeric text while an update arrives, then normalizes the committed value. Streamed JSX handles incomplete updates and chart or layout changes more reliably.

Unverified: Live Codex Desktop use of CCUI, input suggestions and native image generation on the shipping build, and physical Windows hardware.
