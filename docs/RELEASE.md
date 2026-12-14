# CCDX 1.7.0

- Apply soft corners to WebUI controls, sections and dialogs in every theme.
- Style expanded select menus in browsers that support customizable native selects. Other browsers keep their system menus.
- Preserve Gemini assistant text before tool calls and report interrupted or stalled Responses streams more accurately.
- Reduce processing overhead for unchanged stream deltas and reclaim idle SQLite page-cache memory.
- Preserve Gemini tool schema constraints during conversion and accept alternate Gemini thinking budget formats.
- Add GPT-6.3-Astra audio and persistent reasoning support. Keep inferred reasoning metadata scoped to the originating conversation.
- Add local redaction for text in inline images on Apple Silicon and Windows, off by default. Start with system OCR or download PP-OCRv6. Strict mode blocks requests with unread covered images. Balanced mode sends the unread image and records why. Existing text redaction stays available if the component upgrade fails.

Unverified: Windows and Intel Mac hardware.
