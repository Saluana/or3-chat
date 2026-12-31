# Command Palette

The command palette is the fastest way to move around OR3. It searches the full
workspace — chats, documents, projects, system prompts, images, saved files,
dashboard pages, installed plugins, and plugin records — and runs commands without leaving the
keyboard. Saved-file text coverage is bounded and shown in the results.

With Agents enabled, type an agent name or chat title to reopen a conversation.
The **Agents** group shows up to eight matches from available agent chats.
Private titles are checked while the palette is open and stay out of the
workspace search index. A reading lock hides those chats.

When you ask chat to search just after opening the workspace, it waits for the
search sources to register before looking for matches.

## Opening it

- Press **Cmd+K** (macOS) or **Ctrl+K** (Windows/Linux) anywhere in the
  workspace.
- On a phone, tap **Search** below the chat composer. Tap outside the message field first if you’re typing.
- Click the **⌘K** badge in the sidebar search field.

Pressing the shortcut while the palette is already open reselects the query
instead of stacking a second overlay. Closing the palette restores focus to
wherever you were before.

Repeated taps or Enter presses on the same action run it once while it is
pending. If it fails, you can try it again.

The sidebar filters titles by any part of the text, ignoring case. On Home, a
project can also match the title of a chat or document linked to it. Use the
command palette to search across the workspace, including saved file excerpts.

## Searching

Type to search. Results are grouped by category and ordered by relevance, with
the most recently updated items winning ties. Matching text is shown as a
snippet under each row, so you can tell *why* something matched.

Results stay visible while you type and update when the next search finishes.
When a new query finishes, the palette selects the first available result. Press
Enter to open it, or use the arrow keys to choose another. While the search is
running, Enter cannot execute an action from the previous query.

Select a plugin to read its full description in the preview. Choose **Pin to sidebar** beneath **Open plugin** to add its
icon to the side rail. Pinned plugins offer **Unpin from sidebar** in the same place.

Renames, edits, replacements, and deletions refresh search even when record counts
or timestamps stay the same. The selected preview refreshes with its source.
Workspace changes retire previous results and pending reads. After a local document edit, search refreshes that document by ID. Moving it to Trash removes its result.

Chat and Document AI mention pickers refresh while open. Their search field queries
the workspace, including items outside the initial suggestions. AI references are
read again at send time using current titles and visible content; deleted sources
and deleted chat messages are excluded. A workspace switch cancels pending reference
reads, and each chat request uses its own editor snapshot.

Search includes content as well as titles. Coverage depends on the source:

| Category | What is searched |
| --- | --- |
| Chats | Thread titles and message bodies |
| Documents | Titles and document text |
| Projects | Project names and descriptions |
| Prompts | Prompt titles, instruction bodies, tags, and favorite state |
| Images | File names and captions |
| Files | Saved-file names and bounded indexed text; prefix/filename coverage is disclosed |
| Dashboard | Page titles and descriptions |
| Plugins | Available plugin names, descriptions, and library categories |
| Commands | Command labels, descriptions, and keywords |

With an empty query the palette shows recent items plus available commands, so
it doubles as a launcher.

### Category filters

Click a chip, or type a prefix followed by a colon:

```
chat: astilbe
doc: roadmap
project: marketing
prompt: roleplay
image: garden
file: notes
plugin: gradient
cmd: theme
```

A category also filters the suggestions shown before you type a search term. Removing the prefix (or clicking **All**) searches everything again.

## Keyboard reference

| Key | Action |
| --- | --- |
| `↑` / `↓` | Move the active result (wraps at both ends) |
| `Enter` | Run the primary action for the active result |
| `Tab` or `Cmd+Enter` | Open the action tray and focus its first action |
| `Tab` / `Shift+Tab` (in tray) | Cycle through the tray's actions |
| `Esc` | Close the palette |

On desktop, hovering previews a row until you click one. The first click selects that row
and locks its preview; click the same row again (or press `Enter`) to open it.
Clicking a different row moves the lock without opening anything.

## Preview panel

On desktop, the active result is previewed on the right (below the list on tablet screens):
a snippet or description, key metadata, and a thumbnail for images. Previews are
read-only and never navigate on their own. If a preview cannot be loaded the
palette says so and still lets you open the result.

On phones, search uses the full available height for results, with compact
category filters and a **Cancel** control beside the query. Tapping a chat,
document, project, prompt, image, file, or plugin record dismisses the keyboard
and opens a preview in a bottom slideover. The preview and its actions scroll
independently. Drag the handle down or close the slideover to return to the same query and list position;
tap the result again to preview it again. Its **Open** action navigates to it.
Commands, open tabs, settings, dashboard entries, and installed plugins open on the first tap.
The background stays fixed while search is open. With the iOS keyboard visible,
swipes scroll the results or category filters without panning the page behind them.
Flicks continue smoothly after release and stop when you touch again or reach
the end of the scroll area.

On short desktop or tablet screens, the inline preview is hidden and secondary
actions collapse behind **More**. With very little vertical space, use **Actions**
and **Results** beside the query to switch between the two panels. The dialog
follows Safari’s visible viewport when its keyboard opens or pans the page.

## Actions

Every result has a primary action — usually *Open* — plus optional secondary
actions such as *Open in new pane*, *Reveal in sidebar*, or plugin-provided
actions. The palette closes after a successful action unless the action opts out
(for example, a toggle you may want to press twice).

Prompt results open the selected prompt directly in edit mode. The
**Open system prompts** and **New system prompt** commands open the library home
and a fresh editor respectively.

To launch a plugin, search for its name and press **Enter** on its result under
**Plugins**. Any plugin available in the library can be launched here, even when
unpinned. A tool with one destination opens its tab or focuses that tab if
already open. Plugins with their own sidebar open it so you can pick a destination.
On mobile, tap **Plugins** below the composer or in the sidebar to open the library.
The workspace profile controls which plugins are visible.

If an action fails, the palette stays open, keeps your active result, and shows
a recoverable error message so you can retry or pick something else. If you
switch workspaces while an action is pending, its later result cannot close the
current palette or display the previous workspace's failure message. This also
applies when you switch away and return before the result arrives.

Actions can be unavailable rather than hidden. A greyed row labelled
*Unavailable* explains the reason on hover, for example when the pane limit is
already reached.

## When search degrades

Each source indexes independently. If one fails, the others keep working and the
palette shows a small retry notice for the failed source only. If the full-text
index cannot be built, the palette automatically falls back to substring
matching, so you never see an empty list because of an indexing error.

Local chat edits refresh the affected conversation and its reference descendants
using indexed database reads. Mutations without an originating conversation ID
and incoming sync batches reconcile the source. Search selects the best matching
chunk per resource so a long conversation cannot crowd out other results.

Initial chat loading reads bounded primary-key pages, including legacy messages
without an ordering key. It retains searchable text and branch-anchor metadata
instead of raw tool and reasoning payloads, and yields while preparing conversation
resources. Cancellation stops subsequent reads. This preserves full-history search;
it does not impose a workspace size cap or remove older conversations. The complete
text index still consumes memory proportional to the searchable history.

## Accessibility

The palette is a combobox over a listbox: the query owns focus and announces the
active option via `aria-activedescendant`, result counts and source failures are
announced politely, and focus is trapped inside the overlay while it is open.
While an input method is composing text, its candidate picker handles the arrow keys, Enter, and Escape. Palette shortcuts resume when composition ends.

Icons, chips, and surfaces are all theme tokens, so retro and cyberpunk themes
restyle the palette along with the rest of the app.

## Extending it

Plugins can contribute their own searchable records and commands. See
[Command palette plugin contracts](/documentation/plugins/plugin-sdk).
