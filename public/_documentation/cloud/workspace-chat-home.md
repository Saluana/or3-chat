# Workspace start screen

Workspace owners can publish a shared start screen for empty chats in signed-in workspaces. Open **Customize start screen** from an empty chat or workspace settings. SQLite and Convex support publishing and revision checks.

## Create a home

1. Open the editor and start from the editable theme layout. Existing custom theme components stay active until you publish your changes.
2. Choose a row preset, select a cell, then add a heading, text, artwork, quick action, or available plugin widget. Use the move and span controls to arrange blocks. On a narrower pane, the same blocks wrap while keeping their order.
3. Edit copy and artwork in the preview. Choose a tint and separate light and dark artwork for the backdrop. Use the device sizes to check the result at different widths.
4. Publish when ready. Members see the published layout the next time they open a new chat. Widgets use each member’s access and data. The editor displays sample content so arranging a widget leaves its live data untouched.

With the example Calendar plugin enabled, choose a three-column row and add its Calendar widget. Give it two columns and stack quick actions in the remaining column. Add a second row with another Calendar to browse a different date alongside the first one. Open either widget’s calendar pane for the full calendar.

## Drafts and revisions

Drafts are private to the current user and workspace on the current browser. Use **⌘Z** and **⇧⌘Z** on macOS, or **Ctrl+Z** and **Ctrl+Shift+Z** elsewhere, to undo or redo edits. If another owner publishes first, reload the saved layout or keep your local work for reapplication. Publishing an empty layout displays the composer by itself. Reset brings back the theme’s start screen.

## Artwork storage

Artwork uploads require a storage provider that supports private host media, such as Filesystem, S3, or Convex. The start screen stores workspace asset references. Only members who can access the current workspace can load published artwork. A save supports up to six new images of 1 MiB each.

Artwork stays in the browser draft until publishing. The host removes newly staged objects after a rejected revision and removes retired objects after a confirmed publish or reset. If the settings provider loses its response during a write, the host preserves the objects involved because the new layout may already reference them.
