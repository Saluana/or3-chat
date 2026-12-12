# Tasks

Each checkbox is a half-day or smaller implementation slice, except where noted. Use the calendar milestone to revise the estimate before completing the editor.

## 1. Establish the contract

- [x] 1.1 Record the current empty-chat and composer journey in the browser harness. R1, R5. Done when default, disabled and custom themes have repeatable reference captures.
- [x] 1.2 Write the owner, editor and viewer, keyboard placement and calendar coexistence journeys against seeded identities. R2–R5. Done when failures before implementation point to the missing feature and each journey specifies its output artifact.
- [x] 1.3 Define the shared layout schema and fixtures for empty, inherited and custom layouts. R1, R2, R4. Done when bounds, the serialized size cap, unique IDs, spans, `data:` URI rejection and invalid references are checked at input boundaries.

## 2. Prove a live plugin widget

- [x] 2.1 Trace one portable pane from descriptor selection to event delivery. Prototype a second view target. R3. Done when a spike renders independent outputs for widget and pane. May exceed half a day; re-estimate 2.2 from the spike.
- [ ] 2.2 Implement view-specific render routing, event targets and per-view client drafts. R3. Done when two widgets and a pane retain independently selected dates in the same workspace, a widget re-render leaves unsaved pane input intact, and an existing pane app behaves as before.
- [x] 2.3 Extend the SDK and manifest schema with widget metadata, static preview, optional settings and action/view distinction, shaped by the view routing proven in 2.2. R3, R5. Done when a packaged example validates with the authoring tools.
- [ ] 2.4 Wire descriptor selection and registration to existing plugin availability and grant checks. R3. Done when only eligible contributions enter the picker catalog.
- [ ] 2.5 Implement view teardown, retry and revocation in the widget host. R3, R5. Done when disabling the plugin clears visible data and switching workspaces drops an outstanding response.
- [ ] 2.6 Build the example calendar with shared seeded event data and a registered pane. R3. Done when month navigation, compact agenda and opening a selected date work under two member identities.

## 3. Deliver shared layout and chat rendering

- [x] 3.1 Resolve the editor-role decision, then add authenticated workspace home reads, owner saves and revisioned resets. R1, R4. Done when both first-party providers reject stale writes atomically and non-owner writes are denied.
- [x] 3.2 Qualify the shared media path and wire uploads. R1, R4. Done when another member can load published artwork, another workspace cannot, and abandoned draft assets follow a defined cleanup path.
- [x] 3.3 Implement the row packing model and width projection. R2. Done when all blocks retain order through narrowing, shrinking spans, and widening the pane again.
- [ ] 3.4 Mount the home inside ChatContainer's existing eligibility boundary, delivering the layout with existing workspace/session data. R1, R2, R5. Done when default themes match baseline, a saved home paints without a theme-default frame, a long custom home scrolls independently of chat input, and the composer neither moves nor loses focus while tiles load or the home hides (reduced motion included).
- [ ] 3.5 Connect built-ins, shortcuts and selected plugin views, with static previews as fixed-height loading tiles. R1, R3, R5. Done when actions target the invoking pane, a failed tile leaves its neighbors usable, and members without access see the tile omitted while owners see a placeholder.

## 4. Build owner editing

- [x] 4.1 Add both entry points and editable projections of the current theme. R1, R4. Done when a blank home and a custom theme can both enter the editor and cancel safely.
- [x] 4.2 Assemble inline copy, art, color, backdrop and action controls from the existing editing components. R1. Done when an owner can replace, hide, and restore inherited values, set light and dark backdrop variants, and text over a backdrop image renders on the default tint.
- [x] 4.3 Add row presets, empty-cell insertion and the grouped widget picker. R2, R3. Done when an owner can place a calendar by selecting a cell with no dragging.
- [x] 4.4 Implement span adjustment, stack placement and move previews. R2. Done when reducing a row's column count retains every block and highlights its destination.
- [x] 4.5 Add move menu, keyboard focus restoration, live-region announcements and touch operations. R2. Done when a keyboard-only owner can reproduce the same layout as a pointer user and a screen reader hears each change.
- [x] 4.6 Add shared preview sizing, local drafts keyed by user and workspace, and undo history with ⌘Z / ⇧⌘Z. R2, R4, R5. Done when reopening restores a draft, a draft based on an older revision is recovered as a conflict, and previewing a plugin cannot run a tool or perform a write.
- [x] 4.7 Wire explicit save, reset, publish confirmation and conflict recovery. R1, R4. Done when two editors saving the same revision cannot silently overwrite one another and a successful save states when members will see it.

## 5. Qualify and document

- [ ] 5.1 Run owner, editor and viewer journeys on both providers and targeted SDK/containment checks. R1, R3–R5. Done when permission, concurrent write, grant-change, hidden-tile and member-data isolation scenarios pass.
- [ ] 5.2 Run desktop, mobile and split-pane browser journeys and relevant typechecks. R1–R5. Done when layout artifacts and composer timing comparisons are retained, including first submission with a pending widget, first-paint, focus and reduced-motion checks.
- [x] 5.3 Update public documentation via docmap.json, SDK examples and relevant provider READMEs. R1–R5. Done when a plugin author can follow the calendar example and an owner can recreate its layout from the documented controls.

## Traceability Matrix

| Requirement | Design component | Tasks |
| --- | --- | --- |
| R1 | Home renderer, editor, settings | 1.1, 1.3, 3.1–3.2, 3.4–3.5, 4.1–4.2, 4.7, 5.1–5.3 |
| R2 | Row layout, editor, home renderer | 1.2–1.3, 3.3–3.4, 4.3–4.6, 5.2–5.3 |
| R3 | Widget host | 1.2, 2.1–2.6, 3.5, 4.3, 5.1–5.3 |
| R4 | Editor, workspace home settings | 1.2–1.3, 3.1–3.2, 4.1, 4.6–4.7, 5.1–5.3 |
| R5 | Home renderer, widget host, editor | 1.1–1.2, 2.3, 2.5, 3.4–3.5, 4.6, 5.1–5.3 |

## Definition of Done

All acceptance criteria pass. The calendar, its second placement and its full pane work simultaneously. Both first-party stores pass the save/conflict journeys. Relevant SDK checks, typechecks and browser journeys are green with repeatable artifacts. The traceability matrix has no gaps and the final diff contains only scoped changes.
