# Requirements

## Introduction

Let a workspace owner design the screen members see when opening an empty chat. A calendar app should be able to offer a working calendar, a shortcut and a full pane through the same installation.

## Context

OR3 Chat uses Nuxt/Vue, TypeScript, Bun, Vitest and Playwright. ChatContainer owns empty-chat eligibility and composer placement. Themes already supply art, background, copy and actions. The workspace template editor has inline editing and responsive preview. Portable plugins already render validated interactive UI and open panes. SQLite and Convex implement the workspace settings store with atomic compare-and-set. Workspace roles are `owner`, `editor` and `viewer` (`WorkspaceRole`); in this plan a **member** is any editor or viewer.

## Assumptions

The first shared release targets signed-in workspaces and the first-party settings providers. Only owners edit the home, matching the workspace model settings endpoint. Editors and viewers can use the published home. Publishing and resetting require the owner role. Members share arrangement and appearance. Each member sees their own authorized plugin data. Start with one to four equal columns per row, independent row heights driven by content, and vertical stacks within cells. Proposed initial limits are 12 rows, 32 blocks and a serialized size cap (initially 64 KB) per home, subject to usability verification. An explicitly saved empty layout is valid.

## Out of Scope

Independent member layouts, public signup-page changes, copying the home into signup templates, freehand pixel positioning, arbitrary owner-authored code, viewer-impersonation preview, per-viewer text placeholders and host-managed per-viewer widget state are separate work.

## Requirements

### R1: Familiar starting point

**User Story:** As an owner I want to start from my current chat and change only what matters.

**Acceptance Criteria:**

- R1.AC1: WHEN no layout is saved THEN chat SHALL use its current theme behavior, including a custom component or an absent empty state.
- R1.AC2: WHEN customizing THEN the editor SHALL offer editable text, image, backdrop, quick action and plugin blocks, with theme inheritance, replacement and removal for supported appearance fields.
- R1.AC3: WHEN an owner resets to theme and saves THEN members SHALL see current theme defaults on their next empty chat.
- R1.AC4: WHEN a backdrop image is set THEN the owner SHALL be able to supply light and dark variants, and text over it SHALL render on a default tint that keeps it readable.

### R2: Direct layout editing

**User Story:** As an owner I want to choose rows and columns visually and place widgets without learning a grid system.

**Acceptance Criteria:**

- R2.AC1: WHEN adding a row THEN the owner SHALL choose a visual column preset and place a block by selecting an empty cell.
- R2.AC2: WHEN editing a row THEN the owner SHALL be able to change column count, widen a block across adjacent cells, stack blocks, and move blocks across rows using pointer, touch or keyboard controls, and each change SHALL be announced to assistive technology.
- R2.AC3: WHEN a layout change displaces content THEN the editor SHALL retain every block, show the new arrangement and allow undo and redo, including with ⌘Z / ⇧⌘Z (Ctrl equivalents elsewhere).
- R2.AC4: WHEN a member opens a narrow split pane or phone THEN blocks SHALL reflow in reading order and the composer SHALL remain reachable with long content or an open keyboard.

### R3: Live plugin widgets

**User Story:** As a plugin author I want to contribute an interactive view alongside my app's tools and pane.

**Acceptance Criteria:**

- R3.AC1: WHEN an installed, enabled app declares a selectable widget THEN the owner SHALL find it by name or app in Add widget alongside built-ins and declared shortcuts.
- R3.AC2: WHEN using the calendar example THEN a member SHALL see their permitted events, change month inline, select a day and open that date in the app's full pane.
- R3.AC3: WHILE two placements and a pane from one plugin are visible THEN each SHALL keep independent navigation, form drafts and events while sharing permitted underlying app data.
- R3.AC4: WHEN the workspace, plugin availability or grants change THEN the host SHALL drop stale results, revoke unavailable interactions and preserve the saved placement for recovery.
- R3.AC5: WHEN a member cannot use a placed widget THEN the home SHALL omit that tile and reflow; only owners SHALL see an unavailable placeholder with replace and remove actions.

### R4: Draft and save

**User Story:** As an owner I want to experiment privately and know when everyone will see my changes.

**Acceptance Criteria:**

- R4.AC1: WHEN editing THEN the owner SHALL preview actual desktop and narrow layouts, recover a local draft on reopening and explicitly save to apply it workspace-wide.
- R4.AC2: IF a non-owner attempts a write, the workspace changes, a revision is stale, or validation fails THEN the server SHALL reject the write and preserve the published home.
- R4.AC3: IF saving fails THEN the editor SHALL retain the draft and offer recovery appropriate to the error.
- R4.AC4: WHEN the editor reopens with a local draft based on an older revision THEN it SHALL recover the draft and present the conflict instead of discarding it.
- R4.AC5: WHEN a save succeeds THEN the editor SHALL confirm that members will see the change on their next new chat.

### R5: Reliable chat

**User Story:** As a member I want chat to remain usable when a widget is slow or unavailable.

**Acceptance Criteria:**

- R5.AC1: WHILE a widget loads or fails THEN its own tile SHALL present loading, unavailable or retry feedback at a stable minimum height without blocking chat input or other tiles.
- R5.AC2: WHEN a chat gains a thread, starts submitting, or its pane closes THEN the home SHALL stop displaying and release view-specific resources without moving the composer; any transition SHALL respect reduced motion.
- R5.AC3: WHEN previewing or adding a widget THEN the editor SHALL use safe sample content and SHALL NOT invoke plugin mutations or request new grants.
- R5.AC4: WHEN an empty chat first renders with a saved layout THEN it SHALL show that layout without first displaying the theme default.
- R5.AC5: WHEN widgets mount or update THEN they SHALL NOT take focus from the composer.
