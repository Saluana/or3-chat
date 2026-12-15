# Workspace start screen

Workspace owners can publish a shared start screen for empty chats in signed-in workspaces. Open **Customize start screen** from an empty chat or workspace settings. SQLite and Convex support publishing and revision checks.

## Create a home

1. Select **Customize** on an empty chat. The start screen becomes editable in place, starting from your theme's own layout. A theme that ships its own start-screen component keeps it until you publish.
2. Choose a row preset and use **+** to add a heading, text, artwork, quick action, or plugin widget. Search the picker by name. If there are no matches, **Clear search** brings back the full list. Developers can supply [chat home widgets](/documentation/plugins/chat-home-widgets).
3. Type immediately after adding a heading or text. Select existing text to edit it. Press **Escape** to cancel the current edit and focus the move handle. On a phone, tap a shortcut to change its label, description, or icon.
4. Select a row’s palette button to adjust its spacing and background. Choose a tint and separate light and dark artwork under **Backdrop**. The text color picker shows light and dark samples and flags colors that may be hard to read against a plain surface. Choose **Use automatic color** to follow the theme. Check text over photos in **Preview**, since the samples can’t account for every part of an image.
5. Open **Preview** to check the layout beside the composer. Narrow the pane to see how it wraps. Shortcuts stack on narrow screens and keep their saved widths on larger ones. **Publish** shares the layout with members the next time they open a new chat. Widgets use each member’s access and data. The editor uses sample content while you arrange widgets.

## Make a widget in chat

In a signed-in workspace with private media storage, owners can enable chat tools and ask a model that supports tools to “Make a home widget with a daily launch checklist and a Plan my day button.” Try the preview, ask for adjustments, then hover or focus the widget, open the pin and choose **Add to home**. On a touchscreen the pin is always visible. You can pin several new widgets from the same reply in any order. If Home changed after you requested an edit to an existing widget, ask for a fresh preview before replacing it. Check the text and the chat prompt before sharing. Everyone in the workspace can see the design, settings and prompt. Publishing starts from the current published layout or your theme. Finish any private layout draft first to avoid a revision conflict.

- Open **Customize start screen**, select the widget and choose **Settings** to change the text, dates, numbers or colors the design exposes. Publish your changes for everyone. Use **Edit in chat** in the widget menu to draft a redesign request, then choose **Update home** on the new preview.
- Ask for a chat shortcut if you want one. Open the widget’s **…** menu on Home to add its suggestion to your current draft. The shortcut waits for your saved draft to load. If restoration fails, the draft stays untouched. Review the suggestion before sending. A suggestion can include shared widget settings. Personal progress stays out of the prompt.
- Checklist selections and running timers persist for your account on this browser, separately for each widget and workspace. Preview changes are temporary. Daily checks reset at local midnight. Edits preserve progress for controls with the same keys. Removed controls keep their saved values locally until you reuse the key or reset progress. Duplicating a widget starts fresh. Choose **Reset my data** from its menu to clear progress before removing a widget. Clearing site data also clears local progress.
- Ask for live values in a custom layout, such as a price card with daily percentage changes or a gauge for each recent earthquake. Use the standard list for clickable article links.
- For local news, name a city or supply a public RSS or Atom address. You can also request a public JSON API. Review the full address including query parameters before granting access. Choose **Allow once** for the current view or **Always allow** to remember the exact address for all widgets in this workspace on this browser and account. Never share a private feed, API key or personal details in the address. Everyone in the workspace can see it once published.
- OR3 reads an approved address on the server and refreshes it every 15 minutes while the widget is visible. Panes share refreshes for the same widget. The server can reuse published feed results within a workspace for five minutes. A different URL, including a different query, needs its own approval. **Disconnect** stops updates and revokes remembered access for that address. Article links open the indicated site in a new tab.
- For live weather, ask for a weather widget and enter a city in the preview or on Home. Ask for animated weather to show a moving symbol for current conditions. With reduced motion enabled the symbol stays still. OR3 sends the city to Open-Meteo for location matching and requests the forecast for those coordinates. Each person chooses their own city. A choice made in the preview is saved locally when you pin it. Select the city to change it or choose **Forget city**. Forgetting a city in a replacement preview takes effect on Home when you publish the update. Hidden views pause weather requests. The chat, generated HTML and shared layout never receive the city you enter here.
- Generated designs support styled text, CSS art, local dates, clocks, countdowns, timers and checklists. OR3 runs the controls in a sandbox, strips scripts, links and input fields, and blocks direct network access. OR3 can fill in text, conditions and progress bars from approved sources. Source permissions stay outside the design. Each design is limited to 64 KiB and eight editable settings. Each design supports up to 50 distinct checklist and timer keys with 64 KiB of active progress. Timers accept 1–1,440 minutes. Live workspace data requires a plugin widget.
- When all 12 frames are in use, choose **Activate** on a waiting widget to give it a slot.

## Move and resize blocks

- **Mouse** — Drag a block onto another to swap them, or into an empty spot to move it. Drag the right edge of a selected block to preview how its neighbors will move. You can also choose **Resize** in the toolbar for a row with multiple columns.
- **Touch** — Hold a block until it lifts, then drag to a highlighted destination. Release without moving to open quick actions. Use **Move up**, **Move down**, or the width buttons to arrange blocks without dragging.
- **Keyboard** — Use the arrow keys on the move handle to reposition the block, or on the edge handle to change its width.

Removing a block, clearing the layout, or resetting to the theme shows a temporary **Undo** button. The toolbar’s undo and redo controls remain available after the message disappears.

Quick actions include Start chat, New project, and New document. Command palette shortcuts include New system prompt, System prompts, Dashboard, Image library, Theme settings, AI settings, and Light or dark.

With the example Calendar plugin enabled, choose a three-column row and add its Calendar widget. Give it two columns and stack quick actions in the remaining column. Add a second row with another Calendar to browse a different date alongside the first one. Open either widget’s calendar pane for the full calendar.

## Drafts and revisions

Drafts are private to the current user and workspace on the current browser. Use **⌘Z** and **⇧⌘Z** on macOS, or **Ctrl+Z** and **Ctrl+Shift+Z** elsewhere, to undo or redo edits. Undoing all changes back to the published layout clears the private draft and disables **Publish**. You can still redo edits while the editor is open. Publishing in one tab preserves newer work saved in another tab. If another owner publishes first, reload the saved layout or choose **Keep my draft**. Keeping your draft brings in newly published widgets, including those pinned from chat. Review any prompts about replaced widgets or conflicting settings before publishing. If they removed artwork that your draft uses, replace it or choose **Remove missing artwork and widgets** before publishing. The rest of your edits stay in place. Publishing an empty layout displays the composer by itself. Reset brings back the theme’s start screen.

## Artwork storage

Artwork uploads require a storage provider that supports private host media, such as Filesystem, S3, or Convex. The start screen stores workspace asset references. Only members who can access the current workspace can load published artwork. A save supports up to six new images of 1 MiB each.

Artwork stays in the browser draft until publishing. The host removes newly staged objects after a rejected revision and removes retired objects after a confirmed publish or reset. If the settings provider loses its response during a write, the host preserves the objects involved because the new layout may already reference them.
