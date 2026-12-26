# Welcome to OR3

OR3 is an extensible AI chat workspace with conversations, documents, projects, and multiple panes. Your browser keeps a local database so saved work remains available without a network connection. Generating an AI response still needs a model provider connection.

## Choose where to start

| Your goal | Start here |
| --- | --- |
| Use an existing OR3 instance | [Send your first message](/documentation/start/first-chat) |
| Run your own Cloud instance | [Set up Cloud](/documentation/cloud/setup) |
| Work on the source code | [Development setup](/documentation/start/development-setup) |
| Install an extension | [Install and manage plugins](/documentation/plugins/install-and-manage) |
| Build a portable plugin | [Build your first plugin](/documentation/plugins/first-plugin) |
| Change the appearance | [Customize your theme](/documentation/themes/customize) |

Local-first use does not require an OR3 account. A Cloud instance can require sign-in and add workspace synchronization, remote file storage, and server-side AI requests. Its available features depend on the operator's configuration. OpenRouter connection and OR3 Cloud sign-in are separate; see [Connect OpenRouter](/documentation/auth/connect).

In the Blank theme, a new chat pane offers **Start a chat**, **Start a project**, and **Create a document** above the composer. Start a chat focuses your existing draft. Starting a project opens its naming form. Creating a document is immediate: it keeps the fallback title **Untitled**, opens in its own tab, and focuses the empty title field so you can name it inline without a dialog. Your unsent chat remains available. Theme authors can customize or disable this surface through [empty chat appearance](/documentation/themes/api-reference#empty-chat-panes).

## Find and organize your work

Use projects to group chats, documents for editable notes, and workspace panes to keep several items open. The [command palette](/documentation/start/command-palette) finds saved work and runs commands with Cmd+K or Ctrl+K.

Open tabs are restored separately for each workspace and layout profile. If you switch workspaces during restoration, the earlier lookup cannot replace the current panes or show an outdated failure notice.

Tab title caches also reset when the workspace changes. Tabs with the same identifiers in different workspaces use their own saved titles while fresh metadata loads; late lookups from an earlier workspace cannot replace them.

Closing a chat tab with a draft asks you to confirm discarding it. Choose **Cancel**
to keep the draft open. The last blank chat stays open without a prompt.
In **All tabs**, use the arrow keys, Home or End to move and Enter to switch.

Long pastes appear as text cards. Position the cursor in your draft and choose
**Show in text field** to edit the pasted text there. If a response stops partway
through, **Continue** picks up from the partial reply and **Retry** starts a new answer
when available.

When several unsent chats are open, their tabs are numbered in creation order
so you can distinguish drafts. A restored app keeps its app identity while its
plugin loads; an unavailable app shows an explanation instead of a chat composer.

On wider screens the Dashboard sidebar opens Dashboard, Settings, and each app
directly. On phones the Dashboard fills the screen, and each page links back to
its parent instead. Settings open each option in its own view (for example
**AI Settings → Starting model**); the link above the title returns one level at
a time and names where it goes. The Dashboard modal keeps the same height as you
navigate, fits the available screen, and scrolls longer content inside.
Closing it clears its dashboard deep link, so reloading does not reopen the
closed panel. Other workspace URL parameters are preserved.
In **Files**, use **Trash** to view deleted items and **Back to files** to return.
Restore is available on each deleted item;
creation and upload controls belong to the active Files view.

## Use the installed app offline

After opening OR3 online, you can reopen the installed app and browse locally available work where your workspace permits offline access. The app keeps a limited set of recently read documentation pages and image previews. A visible thumbnail does not guarantee that the full file is on this device. Reconnect to open or download a missing original.

If **Plugins** or **Dashboard** can’t open on your phone, your chat stays visible. OR3 tries again when the connection returns. Choose **Retry** to try sooner or dismiss the notice to stay in the chat.

If OR3 finds a newer version while opening a view, it offers **Reload**. Save your work first. An app update normally waits for the open tabs and installed windows to close. Save your work, close all OR3 windows and reopen the app to use a downloaded update.

## Keep a backup

Open **Workspace Backup** from the dashboard to export the active workspace as a JSONL backup. Keep the downloaded file somewhere safe. Import validates a backup and defaults to **Append & merge** with conflict overwrite off, preserving existing records. Choose **Replace workspace** explicitly to remove the active workspace's existing data. Export before restoring or resetting browser storage.

Local data belongs to this browser profile and site origin. Private browsing, clearing site data, and changing the host or port can make the original workspace unavailable. Cloud sync and backups serve different purposes: sync shares changes, while a saved backup gives you a recovery point.


Conversation memory can summarize earlier messages to make room for new replies. Review which messages will be left out before sending a reply with a shorter history. Saved conversations and the original messages remain available.
