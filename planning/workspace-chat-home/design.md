# Design

## Overview

Call the owner entry point **Customize start screen**. Put it on empty chat for owners and in workspace settings so a blank home is always recoverable. Open on the owner's current design. Click text to type, click art to replace or hide it, and select the backdrop to change its image, tint or opacity. The composer stays in place to show how much room is actually available. A saved empty layout shows the composer alone.

## Architecture

```mermaid
flowchart LR
  E[Start screen editor] --> G[Row layout]
  G --> H[Home renderer]
  E --> S[Workspace home settings]
  S --> H
  C[ChatContainer] --> H
  H --> W[Widget host]
  W --> P[Portable plugin runtime]
  W --> A[Existing chat actions]
```

| Component | Responsibility | Requirements |
| --- | --- | --- |
| Start screen editor | Manipulate a private draft on the actual canvas | R1, R2, R4, R5 |
| Row layout | Deterministic placement and reflow | R2 |
| Home renderer | Resolve theme inheritance and render inside an eligible chat pane | R1, R2, R5 |
| Workspace home settings | Validate, authorize and persist a revision | R1, R4 |
| Widget host | Resolve eligible contributions and bind a placement to its viewer | R3, R5 |

## Components and Interfaces

**Layout interaction.** An insertion line between rows opens four pictorial presets. Every empty column has a plus. The picker shows built-ins first and groups plugin contributions by app, with search and static previews. Place once by clicking. A selected cell offers width handles snapping to columns and a Width menu. A plus inside an occupied cell stacks another block. A Move menu lists row, column and stack position as a full alternative to drag. Show insertion markers while moving. Duplicate and remove operate on the selection. Each operation is one undo step, bound to ⌘Z / ⇧⌘Z. A polite live region announces each placement, move, resize and undo in words (for example "Calendar moved to row 2, column 1"). No further editor shortcuts in the first release; the Move menu is the keyboard path.

**Placement rules.** Store rows of ordered cell groups. Each group spans one or more tracks and contains a vertical stack. A drop on a stack inserts at the marked position. Increasing span first consumes adjacent empty tracks. If a neighbor would move, show the resulting layout before commit. Decreasing column count clamps oversized spans then packs groups in source order, wrapping overflow onto a continuation line within the row. Preserve explicit empty groups on desktop when space permits. Narrow panes use the same packing algorithm with fewer available tracks, eventually stacking occupied groups and omitting empty cells. Derive track capacity from the chat pane's container width and a tested minimum tile width. Size hints guide initial placement. A plugin receives compact or regular width from its actual tile. Tall tiles grow naturally, with the home scrolling above the composer.

**Live rendering.** Deliver the published layout with the workspace/session data the empty chat already awaits, so the first paint shows the saved home rather than the theme default followed by a swap. Do not add a separate client cache unless measurement shows this still flashes. Widgets never take focus on mount or update. A loading tile renders the widget's static preview at a fixed minimum height so the composer does not shift. When the home hides on first submission the composer keeps its position; tiles fade briefly, and hide instantly under `prefers-reduced-motion`.

**Editing controls.** Reuse TemplateEditableText, color and icon controls where their props fit, image selection/cropping behavior where applicable, and the existing VueUse history pattern. Extract the device-width/zoom shell of TemplatePreview only once both editors can use it. TemplatePreview currently requires landing-page, publication and setup inputs. Keep its existing editor working. Local drafts follow the template editor pattern, keyed by user and workspace, with the base revision stored inside the draft. On reopening, a draft whose base revision is no longer current is recovered and shown as a conflict rather than discarded. Editing starts from a projection of theme art, text and actions into selectable groups. Arbitrary custom Vue theme components cannot be reverse-engineered. Show those owners a preview of the standard editable starting layout before opting in. Cancel restores their live view. A successful save confirms "Published — members see this on their next new chat."

**Plugin contribution.** Add a selectable chat-home widget surface alongside pane-apps in shared/plugins/contribution-surfaces.ts and wire SDK, manifest validation, authoring tooling, installed descriptor, contribution selection and runtime. Declare widgets in the manifest rather than through the existing runtime `ui.contribute` slots (`dashboard`, `command-palette`): a saved layout must reference a stable ID that exists while the plugin is not running. Avoid "dashboard" in widget naming, since it already denotes the settings modal and its contribution slot. Example proposed types:

```ts
type WidgetDefinition = {
  id: string
  label: string
  icon: string
  preferredColumns: 1 | 2
  kind: 'view' | 'action'
}
type WidgetMount = {
  widgetId: string
  placementId: string
  viewId: string
  width: 'compact' | 'regular'
}
```

The installed plugin owns its widget IDs. The host creates a unique view ID per mounted chat pane and placement. Optional display settings such as initial month/agenda mode use a small validated choice field declared by the plugin and rendered by the host. Plugin definitions provide static picker previews as portable UI trees, which also serve as loading skeletons. Layouts reference installed contributions by plugin ID and widget ID. Reuse the verified portable runtime, validated UI tree or pane frame, existing event validation and registered pane-opening API. Extend render output and event targeting to identify the actual view. Bind workspace, source generation and viewer on the host. Mounting a widget grants no extra authority. Use existing gated action dispatch for shortcuts. Start chat, new project and new document retain their current origin-aware behavior. Plugins that want to remember per-viewer widget choices use their existing storage; the host adds no state for it.

**Per-view runtime state.** `portable-client-runtime.ts` currently keeps one `view` per plugin activation, and client form drafts are keyed by plugin and surface. A render whose `key` differs clears dirty drafts on every surface of that plugin, so a widget re-render could wipe unsaved input in the same plugin's open pane. View targeting must key both rendered output and drafts by view ID, and leave the existing single-pane path behaving as before.

**Calendar acceptance slice.** The example plugin shares its event query and date formatting between a month-grid widget, a compact agenda and a full pane. Month navigation is local to each mounted view. Selecting a day reveals events inline. Open calendar passes a validated date to the registered pane. Prove two mounts plus the pane can coexist before finalizing the public API. Use seeded events with distinct member visibility to verify the data path. A working example requires no third-party calendar account.

## Data Models

One versioned JSON envelope per workspace under a new settings key, queried by workspace and key. Store a revision even for a reset to prevent stale drafts resurrecting a prior home. Enforce the serialized size cap on save. Layout contains backdrop overrides and ordered rows of cell groups with spans and typed blocks. Backdrops hold optional light and dark image variants, following the theme's existing paired media; text over a backdrop image gets a default tint. Built-ins include heading, text, artwork and action. Plugin blocks hold placement identity, qualified contribution reference and bounded display settings. A member's selection, live event data and credentials stay out of the layout. Store uploaded art as workspace-readable asset references with validated ownership and MIME type; reject `data:` URIs. Qualify access with a second member before committing to an existing file helper. Keep unsaved uploads scoped to the draft and follow the storage provider's asset lifecycle. No new search index is needed.

## Error Handling

Follow the workspace models endpoint's session, role, workspace ID, bounded body and permission checks (`session.role === 'owner'` plus `requireCan(..., 'workspace.settings.manage', ...)`). Use WorkspaceSettingsStore.compareAndSet for save and reset on first-party providers. Return a conflict on a stale revision with Reload saved version and a way to retain the local draft for reapplication. For a provider lacking atomic writes, expose its current rendering and indicate that shared editing needs provider support. Failed reads fall back to the current theme for chat and surface an error in the editor before saving. Use an isolated tile boundary and explicit retry for a transient failure. When a member cannot use a placed widget (disabled, revoked, uninstalled or role-restricted), omit the tile and reflow without cached content. Owners see a neutral unavailable tile and can replace or remove it. Unmount releases observers, event subscriptions and view state without stopping an activation still serving another surface.

## Testing Strategy

Specify browser journeys before implementation. Capture baseline empty chat in theme, custom component, and disabled-theme cases. Compare the saved layout, screenshot and accessibility order across desktop, split pane and phone. Exercise owner, editor and viewer identities; touch and keyboard placement with live-region announcements; undo shortcuts; conflicting saves and stale-draft recovery on reopen; reset; denied writes; viewer-specific assets; hidden tiles for members without access; plugin disable/reinstall; calendar navigation; and transitions into chat. Assert no theme-default frame before a saved home, no focus change when widgets mount, no composer movement while tiles load or the home hides, and reduced-motion behavior. Regress an existing pane app with an unsaved form while a widget from the same plugin re-renders. Use existing SDK schema and containment suites for malformed descriptors, stale view events and permission changes when browser coverage cannot exercise the boundary. Measure composer readiness against the baseline on the same host with a slow widget and check that a pending widget never gates typing or first submission. Keep Playwright traces, screenshots and a redacted layout fixture.

## Design Decisions

Start with independent rows. This allows a full-width welcome, a two-thirds calendar beside a stack of actions, and a full-width footer. Row stacks give tall/short compositions with one reading order. Cross-row overlays and separate mobile layout editing would make moving a block less predictable. Keep one rendering path for edit, preview and live, with static plugin samples in edit/preview and real data only in live use. Apply owner overrides over theme tokens where present. Theme-owned custom components retain their existing path until a workspace opts into a layout.

## Risks & Mitigations

- Shared portable activation state could route calendar updates to the wrong surface. Gate delivery on isolated view targeting with two chat panes and the full plugin pane.
- Per-plugin draft clearing could wipe unsaved pane input when a widget re-renders. Key drafts by view and regress existing pane apps.
- Per-view runtime changes touch the path every pane app uses, and tasks 2.1 and 2.2 may exceed half a day. Re-estimate after the spike.
- Some media paths may be private to the uploader. Verify member and cross-workspace reads with real storage adapters before enabling uploaded backgrounds.
- Dense layouts can bury the composer in short split panes. Put scrolling on the home and test a small landscape viewport with the software keyboard open.
- Widget startup can introduce chat latency. Keep default chat on its existing path and mount only selected widgets after the composer is interactive. Compare with the baseline before adding any further optimization.
