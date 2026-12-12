# Workspace start screen

Workspace owners can publish a shared start screen for empty chats in signed-in workspaces. Open **Customize start screen** from an empty chat or workspace settings. SQLite and Convex support publishing and revision checks.

## Create a home

1. Select **Customize** on an empty chat. The start screen becomes editable in place, starting from your theme's own layout. A theme that ships its own start-screen component keeps it until you publish.
2. Choose a row preset, select a cell, then add a heading, text, artwork, quick action, or available plugin widget. Plugin developers can supply widgets; see [Chat home widgets](/documentation/plugins/chat-home-widgets). Quick actions include Start chat, New project, and New document, plus command palette shortcuts: New system prompt, System prompts, Dashboard, Image library, Theme settings, AI settings, and Light or dark. Drag a block onto another to swap them, or drop it in an empty spot to move it. Drag a selected block's right edge to make it wider or narrower. With a keyboard, use the arrow keys on a block's handle to move it, or on its edge handle to resize it. On a phone, use Move up and Move down in the block's settings. On a narrower pane, the same blocks wrap while keeping their order. Select a row's palette button to give it a background (Theme, None, Frosted, Solid, or Tinted) and spacing. Each style uses the active theme's colors.
3. Edit copy on the canvas: select a heading, text, or quick action and type into it. A small toolbar centered above the selected block (or below it near the top of the screen) holds its other options, such as a quick action's icon (hover an icon to preview it), text color, artwork alt text, and Duplicate or Remove. On a phone, these options open in a bottom sheet. Choose a tint and separate light and dark artwork for the backdrop. Switch to **Preview** to see the screen exactly as members will, in the same place beside the composer. To check a narrower layout, narrow the pane or open the editor on a phone.
4. Publish when ready. Members see the published layout the next time they open a new chat. Widgets use each member’s access and data. The editor displays sample content so arranging a widget leaves its live data untouched.

With the example Calendar plugin enabled, choose a three-column row and add its Calendar widget. Give it two columns and stack quick actions in the remaining column. Add a second row with another Calendar to browse a different date alongside the first one. Open either widget’s calendar pane for the full calendar.

## Drafts and revisions

Drafts are private to the current user and workspace on the current browser. Use **⌘Z** and **⇧⌘Z** on macOS, or **Ctrl+Z** and **Ctrl+Shift+Z** elsewhere, to undo or redo edits. Undoing all changes back to the published layout clears the private draft and disables **Publish**. You can still redo edits while the editor is open. Publishing in one tab preserves newer work saved in another tab. If another owner publishes first, reload the saved layout or choose **Keep my draft**. If they removed artwork that your draft uses, replace it or choose **Remove missing artwork** before publishing. The rest of your edits stay in place. Publishing an empty layout displays the composer by itself. Reset brings back the theme’s start screen.

## Artwork storage

Artwork uploads require a storage provider that supports private host media, such as Filesystem, S3, or Convex. The start screen stores workspace asset references. Only members who can access the current workspace can load published artwork. A save supports up to six new images of 1 MiB each.

Artwork stays in the browser draft until publishing. The host removes newly staged objects after a rejected revision and removes retired objects after a confirmed publish or reset. If the settings provider loses its response during a write, the host preserves the objects involved because the new layout may already reference them.
