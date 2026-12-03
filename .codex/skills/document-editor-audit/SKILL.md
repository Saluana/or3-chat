---
name: document-editor-audit
description: Audit the OR3 document editor after changes to editing, menus, pane sizing, touch interactions, navigation, or persistence.
---

Use a disposable local workspace. Start with the document journeys in
`tests/e2e/production-document-journey.spec.ts` and the workflow in
`public/_documentation/database/documents.md`. Run the relevant journeys
with `bun run test:e2e:journeys -- --grep '<test name pattern>'`.
The fixture exercises the production editor. Use the ordinary Files and
workspace navigation as well for issues involving shell chrome or tab history.

## Exercise each environment

| Environment | What to exercise |
| --- | --- |
| Desktop browser | Keyboard and mouse at desktop, tablet and narrow split-pane widths. Resize the sidebar with a menu open. Repeat in a short landscape viewport. |
| Android Chrome | With a real IME, focus the title, body and find input in turn. Expand and collapse the browser bar, rotate, dismiss the keyboard and tap a task while reading. |
| iOS Safari | Select and adjust text using native handles. Long-press, format, dismiss the callout, then tap a neighboring control. Repeat with the software keyboard visible and after dismissal. |
| Installed PWA | Launch from the home screen on each available OS. Repeat the keyboard and selection flows. Check safe areas, navigation after resume, and offline save/reopen. |

Record OS, browser version, display mode, pane size, input method, observed
result and any untested environments. Browser resizing and touch emulation
can verify layout and event handling. Native IME, callout and standalone
shell results require the corresponding environment.

## Regression scenarios

- **Editing** — Select a word mid-paragraph, format it, paste over it, undo and redo. Check the surrounding text, caret, pressed state and undo grouping. Repeat at list boundaries with Enter, Backspace, Delete, Tab and Shift+Tab. Check paragraph marks after a heading or code block. Navigate across images and table cells. Reload and compare text, formatting, block count and empty paragraphs. Check Markdown export separately.
- **Menus** — Open the selection, slash and overflow menus near each edge. Scroll the editor, resize its pane, operate the last menu item and dismiss with Escape. Switch documents and enter read-only mode with controls open. Check clipping, overlap, flicker, focus return and reopening.
- **Keyboard and viewport** — Type on the last line of a long document with the keyboard visible. Verify the caret and active controls stay reachable, only the intended surface scrolls, and header, bottom controls and safe-area spacing recover on dismissal.
- **Touch** — Toggle a nested task while reading. Check task state, focus and scroll. Exercise selection handles, context menus and any enabled drag or swipe affordances near the sidebar. Verify an accessible button path for touch actions.
- **Responsive layout** — Use a wide table, a long title and long labels. Scroll the table and toolbar independently. Open dialogs with the keyboard showing and verify the primary action is reachable.
- **Navigation** — Edit two similarly named documents, switch tabs, return via history and search by a shared term. Check context, highlights, restoration of caret, scroll and sidebar state. Trash and restore a disposable document while it is open. Check stale links, edit controls and draft recovery.
- **Performance** — Compare a short document with a large document containing tables and custom nodes. Record time to first editable input, typing and selection responsiveness, scrolling, idle CPU and undo latency. Apply an incoming update during editing and verify local input survives.
- **Accessibility and feedback** — Operate formatting, dialogs and recovery controls with a keyboard. Inspect accessible names, pressed states, tab order, visible focus, text and placeholder contrast. Exercise save failure and retry, then verify the durable content after reload.

For each defect, record the shortest reproduction and its observed result,
then repeat it after the fix. Keep visual changes local. Report any broader
layout, navigation or persistence work separately for review.
