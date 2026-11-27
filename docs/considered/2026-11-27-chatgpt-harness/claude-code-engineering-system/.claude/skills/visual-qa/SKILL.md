---
name: visual-qa
description: Inspect a running web UI visually and behaviorally using screenshots/browser automation; use after UI changes.
---

# Visual QA

1. Identify app start command, test account/seed data, target routes, and expected user tasks from repository docs.
2. Start only local/dev services. Never use production credentials or data.
3. Inspect actual rendered UI at representative desktop and mobile viewports; include tablet if layout complexity warrants it.
4. Capture screenshots for key states: normal, empty, loading, error, validation, and interaction states as applicable.
5. Evaluate hierarchy, spacing, typography, alignment, contrast, consistency, responsive behavior, focus, keyboard use, labels, and task completion.
6. Inspect browser console/network failures if tooling is available.
7. Compare against approved design references/tokens; do not invent a new visual direction mid-review.
8. Report prioritized, actionable findings. Fix only if assigned; otherwise hand findings to builder.
9. Re-capture after fixes.

Do not claim visual QA if screenshots or live browser inspection were unavailable. Include viewport and route in findings.
