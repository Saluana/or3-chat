# Workspace start screen

Workspace owners can publish a shared start screen for empty chats in signed-in workspaces. Open **Customize start screen** from an empty chat or workspace settings. SQLite and Convex support publishing and revision checks.

## Create a home

1. Select **Customize** on an empty chat. The start screen becomes editable in place, starting from your theme's own layout. A theme that ships its own start-screen component keeps it until you publish.
2. Choose a row preset and use **+** to add a heading, text, artwork, quick action, or plugin widget. Search the picker by name. If there are no matches, **Clear search** brings back the full list. Developers can supply [chat home widgets](/documentation/plugins/chat-home-widgets).
3. Type immediately after adding a heading or text. Select existing text to edit it. Press **Escape** to cancel the current edit and focus the move handle. On a phone, tap a shortcut to change its label, description, or icon.
4. Select a row’s palette button to adjust its spacing and background. Choose a tint and separate light and dark artwork under **Backdrop**. The text color picker shows light and dark samples and flags colors that may be hard to read against a plain surface. Choose **Use automatic color** to follow the theme. Check text over photos in **Preview**, since the samples can’t account for every part of an image.
5. Open **Preview** to check the layout beside the composer. Narrow the pane to see how it wraps. Shortcuts stack on narrow screens and keep their saved widths on larger ones. **Publish** shares the layout with members the next time they open a new chat. Widgets use each member’s access and data. The editor uses sample content while you arrange widgets.

## Move and resize blocks

- **Mouse** — Drag a block onto another to swap them, or into an empty spot to move it. Drag the right edge of a selected block to preview how its neighbors will move. You can also choose **Resize** in the toolbar for a row with multiple columns.
- **Touch** — Hold a block until it lifts, then drag to a highlighted destination. Release without moving to open quick actions. Use **Move up**, **Move down**, or the width buttons to arrange blocks without dragging.
- **Keyboard** — Use the arrow keys on the move handle to reposition the block, or on the edge handle to change its width.

Removing a block, clearing the layout, or resetting to the theme shows a temporary **Undo** button. The toolbar’s undo and redo controls remain available after the message disappears.

Quick actions include Start chat, New project, and New document. Command palette shortcuts include New system prompt, System prompts, Dashboard, Image library, Theme settings, AI settings, and Light or dark.

With the example Calendar plugin enabled, choose a three-column row and add its Calendar widget. Give it two columns and stack quick actions in the remaining column. Add a second row with another Calendar to browse a different date alongside the first one. Open either widget’s calendar pane for the full calendar.

## Drafts and revisions

Drafts are private to the current user and workspace on the current browser. Use **⌘Z** and **⇧⌘Z** on macOS, or **Ctrl+Z** and **Ctrl+Shift+Z** elsewhere, to undo or redo edits. Undoing all changes back to the published layout clears the private draft and disables **Publish**. You can still redo edits while the editor is open. Publishing in one tab preserves newer work saved in another tab. If another owner publishes first, reload the saved layout or choose **Keep my draft**. If they removed artwork that your draft uses, replace it or choose **Remove missing artwork** before publishing. The rest of your edits stay in place. Publishing an empty layout displays the composer by itself. Reset brings back the theme’s start screen.

## Artwork storage

Artwork uploads require a storage provider that supports private host media, such as Filesystem, S3, or Convex. The start screen stores workspace asset references. Only members who can access the current workspace can load published artwork. A save supports up to six new images of 1 MiB each.

Artwork stays in the browser draft until publishing. The host removes newly staged objects after a rejected revision and removes retired objects after a confirmed publish or reset. If the settings provider loses its response during a write, the host preserves the objects involved because the new layout may already reference them.
