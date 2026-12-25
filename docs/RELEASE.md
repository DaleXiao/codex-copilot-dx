# CCDX 1.8.2

- Recognize more upstream content-filter refusals and keep them out of the context-compaction fallback.
- Mark CCUI cards as interrupted when their continuation fails before the response opens, and hide internal update blocks in retried replies.
- Show the highest selectable slider value and disclose the 2,048-update limit for each CCUI card.
- Keep model, deployment, and access errors out of the compaction fallback when a source returns HTTP 404.
- Recover native prediction setup and removal when certificate files are missing, and retry cleanup of superseded certificate trust.
- Add the Delivery rider animation to WebUI tool and agent activity.

Unverified: The native Codex Desktop card and physical Windows hardware.
