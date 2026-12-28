# Workspace start screen

Workspace owners can publish a shared start screen for empty chats in signed-in workspaces. Open **Customize start screen** from an empty chat or workspace settings. SQLite and Convex support publishing and revision checks.

## Create a home

1. Select **Customize** in an empty chat or press and hold an open area of Home. Existing layouts stay as published until you change them.
2. Choose **Add widget** below the grid or select an empty spot. On long layouts, use **More layout options (⋮) → Add widget** from the toolbar. On phones, swipe down on the handle to dismiss the gallery. Search the gallery for a shortcut, text, artwork, a saved design or a [plugin widget](/documentation/plugins/chat-home-widgets). **Create widget** opens a chat draft using your search. Review it before sending.
3. Select text to edit it in place. **Escape** cancels the current text edit. Select a shortcut to change its label, description or icon. On a phone, choose **Edit shortcut → Change icon**. On desktop, open **Icon**. With workspace media storage enabled, choose **Upload square image** to use a JPG, PNG or WebP up to 12 MB. OR3 center-crops the image to a square and preserves transparency. Choose **Use icon** to restore the previous icon.
4. On a phone, tap a widget to choose its width. Open **Edit shortcut** to change a shortcut or **Layout and style** for height and appearance. On desktop, select a widget and open **Resize** to change its size. Expand **Appearance** for spacing, background and alignment. Under **Backdrop**, choose a tint or separate light and dark images. On narrow screens, look in **More layout options** for **Backdrop** and, at the smallest sizes, **Undo** and **Redo**.
5. Check your layout in **Preview**. On desktop, choose **Wide**, **Split** or **Narrow**, or drag the width slider. Preview hides the layout tools and leaves both saved layouts unchanged. You can still undo and redo changes. Choose **Edit** to return to the grid.
6. Use **Close editor (×)** to leave your draft in this browser. To share your changes with everyone in the workspace, choose **Publish** and confirm. The editor closes and shows a confirmation when the start screen goes live.

On older layouts without a saved grid, each tile displays its row’s panel styling separately, as in the editor.

Automatic phone layouts skip hidden artwork and fill its space with the next visible tile. On phones the editing controls replace the chat header. Swipe up or down to scroll the grid above the composer. Hold a widget to drag it across columns or between rows. Moving it into an empty cell leaves its old cell open. Tap an empty cell to add a widget there. **Close editor** and a successful **Publish** bring back the chat header. When you focus the chat input, Home hides its widgets until you leave the input.

## When Home opens

Placeholder bars reserve space for loading widgets. A portable plugin can show a dimmed, noninteractive sample until its live view arrives. Generated widgets appear once the renderer reports their height. Live data may arrive later or need your approval.

OR3 opens each generated widget in a sandbox using a renderer bundled with the app. It sends the design separately through a private channel. If the signed-in session lacks a valid design for your account, workspace and layout revision, OR3 requests it from workspace storage. If loading fails, check your connection and choose **Retry**.

Offline workspace mode does not restore the published Home layout or its designs. Reconnect to load Home and refresh live sources. Locally saved checklist and timer progress stays on this browser.

## Make a widget in chat

In a signed-in workspace with private media storage, owners can enable chat tools and ask a model that supports tools to “Make a home widget with a daily launch checklist and a Plan my day button.” Try the preview, ask for adjustments, then hover or focus the widget, open the pin and choose **Add to home**. On a touchscreen the pin is always visible. You can pin several new widgets from the same reply in any order. If Home changed after you requested an edit to an existing widget, ask for a fresh preview before replacing it. Check the text and the chat prompt before sharing. Everyone in the workspace can see the design, settings and prompt. Publishing starts from the current published layout or your theme. Finish any private layout draft first to avoid a revision conflict.

- To keep a design privately, choose **Save to widgets** from the preview pin or the widget’s **…** menu on Home. Both controls appear on hover or keyboard focus and stay visible on touchscreens. The pin remains available after publishing, so you can also choose **Add another copy**.
- Go to **Customize → Add widget → Saved widgets** to reuse a design, even after removing it from Home. This library belongs to your account and workspace on this browser. Saving the same widget again updates its saved settings. Duplicate a widget and save that copy to keep a second configuration. Each new copy starts with fresh progress. Removing a saved design leaves copies on Home in place. Clearing site data erases the library.
- Open **Customize start screen**, select the widget and choose **Settings** to change the text, dates, numbers or colors the design exposes. Publish your changes for everyone. Use **Edit in chat** in the widget menu to draft a redesign request, then choose **Update home** on the new preview.
- Ask for a chat shortcut if you want one. Open the widget’s **…** menu on Home to add its suggestion to your current draft. The shortcut waits for your saved draft to load. If restoration fails, the draft stays untouched. Review the suggestion before sending. A suggestion can include shared widget settings. Personal progress stays out of the prompt.
- Checklist selections and running timers persist for your account on this browser, separately for each widget and workspace. Changes and resets appear in other open panes and tabs on this device. Preview changes are temporary. Daily checks reset at local midnight. Edits preserve progress for controls with the same keys. Removed controls keep their saved values locally until you reuse the key or reset progress. Duplicating a widget starts fresh. Choose **Reset my data** from its menu to clear progress before removing a widget. Clearing site data also clears local progress.
- Ask for live values in a custom layout, such as a price card with daily percentage changes or a gauge for each recent earthquake. Use the standard list for clickable article links.
- For local news, name a city or supply a public RSS or Atom address. You can also request a public JSON API. Review the full address including query parameters before granting access. Choose **Allow once** for the current view or **Always allow** to remember the exact address for all widgets in this workspace on this browser and account. Never share a private feed, API key or personal details in the address. Everyone in the workspace can see it once published.
- OR3 reads an approved address on the server and refreshes it while visible. Ask for an interval from 1 minute to 24 hours. The default is 15 minutes. With remembered access, a reopened widget can reuse its latest data in this tab until the next refresh. Hidden widgets pause requests unless you enable alerts. The server can reuse published feed results within a workspace for five minutes. A different URL, including a different query, needs its own approval. **Disconnect** ends one-time access in this view. For remembered permissions, **Disconnect all using this address** stops matching widgets across open views in this workspace on this browser. Use a widget’s selector to change a query or the last segment of a URL. Choose from the options included in the design. Each choice stays on this device and follows its value if the options change order.
- **Images and links** — The approval prompt lists the image host. OR3 retrieves up to four PNG or JPEG files per refresh, each up to 256 KiB, 2 megapixels and 2048 pixels per side. The widget can change its appearance based on live values. Select a custom link to review its domain and full address in a phone sheet or desktop dialog. Choose **Open link** to continue in a new tab or **Cancel** to stay in OR3.
- **Alerts** — Ask for a change alert or a numeric threshold. On Home, choose **Always allow** and enable the alert. The first reading sets a baseline. OR3 checks the source in the background and adds a notification to the bell on a change or threshold crossing. You can also enable desktop notifications. Checks require the signed-in app to stay open and may be delayed by browser sleep. Changing options resets the baseline and preserves your alert settings. Alerts pause until you choose **Always allow** for the new address. Disable the alert or disconnect to stop checks.
- Generated designs support styled text, CSS art, local dates, clocks, countdowns, timers and checklists. OR3 runs the controls in a sandbox, strips scripts, raw URLs in src or href attributes and input fields, and blocks direct network access. OR3 can fill in text, conditions and progress bars from approved sources. Source permissions stay outside the design. Each design is limited to 64 KiB and eight editable settings. Each design supports up to 50 distinct checklist and timer keys with 64 KiB of active progress. Timers accept 1–1,440 minutes.
- Visible widgets take priority over offscreen ones. If visible cards already occupy all 12 frame slots in the chat, choose **Activate** on a waiting widget to give it a slot.

For a tall chat preview, choose **Expand widget** to read more. If a live read stalls for a minute, choose **Retry** to start a fresh read. If a live widget fails, check whether the source requested a slower refresh, requires access, exceeded the size limit or returned different fields. Retry after fixing the cause.

## Use Home tools

Try “Show my current theme with light and dark mode buttons” or “Find workspace documents mentioning Launch and add a button to create a new Launch note.” Enable the relevant tools in the chat first. An owner can publish the design and its fixed arguments. Keep credentials, confidential text and personal queries out of those settings.

- For trusted read-only tools, each person can choose **Allow automatic reads** on this device. Check the tool, arguments and interval first. **Stop automatic reads** clears the result. Reads run while the widget is visible, every 15 minutes by default. Your results stay out of the shared layout and the model conversation.
- Owners and editors can use actions on published widgets. A mode switch takes one tap. Creating a document asks for confirmation with the exact input. The widget refreshes its own approved read after success. An uncertain result needs checking before another attempt.
- The host runs these calls without starting a chat. Installed plugins must explicitly support Home tools. Portable plugins always require an owner or editor to confirm **Run once** on published Home, even for reads. Run the read again to refresh after an action. Dashboard connectors keep their separate read-only flow.

## Format live text

Use separate data fields for a custom layout or leave `data-bind` unformatted for plain text. For a Markdown response from a connector or a public feed, ask for Markdown formatting. For example, `<div data-bind="text" data-format="markdown"></div>` formats a field named `text`. Headings, flat lists, emphasis, inline and fenced code, and pipe tables are supported. HTML, links and images in the response stay inert. Dense formatting falls back to plain text when it exceeds the rendering budget.

## Use a connected account

Enable a service from **Dashboard → Connectors** in the current chat before asking for a widget that uses it. For example, ask for a list of open issues if your connector offers that read. Only enabled, explicitly read-only actions permitted to run automatically are eligible. The widget shows the action, arguments and refresh interval before you choose **Allow automatic reads**.

The layout and fixed arguments are shared with your workspace. Keep private searches and credentials out of them. Each viewer uses their own connection. OR3 remembers approval on this device for the specific widget, account, connection and settings. Use **Stop automatic reads** to revoke it. If the action is unavailable, check Dashboard → Connectors.

Reads run while the widget is visible, every 15 minutes by default (1–1,440 minutes). OR3 sends only the bound values to the widget. Refreshes don't run a chat or send results to a model. Connector widgets don't support external images, links, public feeds, background alerts or chat shortcuts.

## Add your agents

With [Agents](/documentation/guides/experimental-agent-chat) turned on, open **Customize → Add widget** and choose what to put on Home.

- **Agents** shows your list. Three agents fit side by side in a short, full-width tile. Make it taller to give each agent a line of its own. Choose **Fit height to content** to let the tile grow with your list.
- **Single agent** shows one agent’s bird or photo and its name. In **Customize**, select **Choose agent** on the tile, then pick your agent. Use **Change agent** on the same tile to switch. If you have just one agent, it appears automatically.

Your choice saves immediately for that tile, account and workspace on this device. If you only changed the agent on an existing tile, select **Done** to return to Home. If you added a tile, moved it, resized it or made another layout change, select **Publish** and confirm to share the layout. Your agent choice stays private.

On Home, click the bird in either widget to open its latest chat or start one if there is none. Only Customize has the picker. Without a saved choice, including for viewers without Customize access, Home shows the first agent in the viewer’s own list. If a saved agent goes away, the tile says **Agent unavailable** until it returns or you choose another agent.

- **Customize shows your agents.** Both widgets show your own names and pictures while you edit. Message previews and activity indicators stay hidden. **Preview** and the widget gallery use samples. Publishing shares the layout. Your agent choices, names, pictures, chats and computer names stay out of the shared layout and are never sent to OR3’s server for these widgets.
- **Agents stay in the order you added them.** One that is asleep, offline, paused or reconnecting keeps its place and can’t open a chat until it is back.
- **Full birds mostly stand still.** They blink, glance around and occasionally peck once, about every 30–60 seconds. Motion runs locally on your device. Birds rest when offline and stay still with reduced motion. Single agent shows your chosen photo or bird, including birds you’ve already hatched. While a hatch loads, you’ll see its saved portrait in a small circle. The portrait stays there if 3D is unavailable or your computer runs an older connector. After you update the connector, the full bird appears when it reconnects.
- **On a linked device,** the widget offers **Link your device** or **Unlock** when that comes first. Names and messages stay hidden while your agents are locked.
- **People without Agents see no gap.** The widget takes no room for them and the tiles around it close up. For an owner too: turn Agents on to see it on Home again.
- **View-only members** can open their existing agent chats but not start new ones.

This browser remembers how many agents it last showed, so Home doesn’t shift while they load. It forgets the number when you turn Agents off.

## Move and resize blocks

- **Move** — Drag a widget by its body or grip. On a touchscreen, hold it until it lifts, then drag it to the highlighted spot. Lift your finger to drop it. Hold and release in place to show resize handles. Tap separately to open settings. The grid shows where everything will land. Dropping exactly onto an equally sized widget swaps them. Other overlaps move affected widgets down. Press **Escape** during a drag to cancel.
- **Resize** — Drag any edge of a selected widget or use the width and height controls. Its neighbors keep their sizes. Content normally determines the height. If you set a shorter height, scroll inside the widget or choose **Fit height to content**.
- **Rows** — Drag the left grip or choose **Move row up** or **Move row down** under **Resize**. A tall widget travels with the stack beside it. **More layout options → Close gaps** packs the grid more tightly.
- **Desktop layout** — Customize opens a full-window editor and keeps the panes behind it. When a desktop pane narrows, shortcuts drop descriptions, share available space, then stack in reading order. Widen the pane to restore your arrangement.
- **Phone layout** — Phones fit three square shortcuts across. Choose one, two or three columns in the sheet. Taller widgets grow in whole rows to fit their content. Phone placement follows desktop order until you rearrange or resize a tile. Adding, removing or editing content applies to both layouts.
- **Switch layouts** — Use **Desktop** and **Phone** in the expanded editor to pick which layout to change. A narrow desktop pane still uses the desktop layout. In the phone layout, **Use desktop order** resets phone placement and sizes. Undo restores them.
- **Keyboard** — Focus a widget grip and use the arrow keys to move it. Use the arrow keys on an edge to resize, or up and down on the row grip to move that row.

Removing a block, clearing the layout, or resetting to the theme shows a temporary **Undo** button. The toolbar’s undo and redo controls remain available after the message disappears.

Quick actions include Start chat, New project, and New document. Command palette shortcuts include New system prompt, System prompts, Dashboard, Image library, Theme settings, AI settings, and Light or dark.

For example, add the Calendar plugin widget, resize it to use two thirds of the grid and stack shortcuts alongside it. Add a second Calendar to browse another date independently.

## Drafts and revisions

Drafts are private to the current user and workspace on the current browser. Use **⌘Z** and **⇧⌘Z** on macOS, or **Ctrl+Z** and **Ctrl+Shift+Z** elsewhere, to undo or redo edits. Undoing all changes back to the published layout clears the private draft and disables **Publish**. You can still redo edits while the editor is open. If two tabs edit a draft, OR3 warns before a stale save can replace newer work. **Load other draft** discards your unsaved edits here and opens the other version. If local storage fails, **Close editor** retries and offers to leave without saving. If another owner publishes first, reload the saved layout or choose **Keep my draft**. Keeping your draft brings in newly published widgets, including those pinned from chat. Widgets removed by another editor stay removed even when another copy uses the same design. If you deleted a widget that someone else changed, OR3 asks before removing it. Review any prompts about replaced widgets or conflicting settings before publishing. If they removed artwork that your draft uses, replace it or choose **Remove missing artwork and widgets** before publishing. The rest of your edits stay in place. Publishing an empty layout displays the composer by itself. Reset brings back the theme’s start screen.

## Artwork storage

Artwork uploads require a storage provider that supports private host media, such as Filesystem, S3, or Convex. The start screen stores workspace asset references. Only members who can access the current workspace can load published artwork. Each draft can include up to six new assets, including saved widget designs. Publish those changes before adding more. Each image may be up to 1 MiB.

Artwork stays in the browser draft until publishing. The host removes newly staged objects after a rejected revision and removes retired objects after a confirmed publish or reset. If the settings provider loses its response during a write, the host preserves the objects involved because the new layout may already reference them.
