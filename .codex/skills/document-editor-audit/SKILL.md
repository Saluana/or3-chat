---
name: document-editor-audit
description: Test OR3 document editing and navigation.
---

Use a disposable workspace. Select relevant cases in `tests/e2e/production-document-journey.spec.ts` with `bun run test:e2e:journeys -- --grep '<pattern>'`. Use Files and workspace tabs for shell issues.

Choose scenarios affected by the change.

- Edit across block boundaries, paste, undo, redo and reload. Compare content, formatting and Markdown export.
- Open menus near edges, resize and dismiss. Check keyboard access, focus return and read-only mode.
- On native iOS Safari or Android Chrome, test selection handles, last-line typing, keyboard dismissal, rotation and touch task toggles. Check safe areas, offline save and resume for installed PWAs.
- Switch similar documents via tabs, history and search. Check caret, scroll, drafts, trash and restore.
- Check long tables, large documents, concurrent updates and failed saves where relevant.

Record device, browser, input method, reproduction and retest result. Identify untested native behavior.
