# Work in a project

Open **Projects** in the sidebar to search, pin, create, or return to a workspace. Project Home has recent activity; its **⋯** menu opens Knowledge and Memory, and the settings icon opens Settings. Each chat has one owning project; opening another project does not change a turn already in progress.

Click anywhere on a project card, including its padding, to open it with one click. The pin button only changes pinning. Opening a project remains available while a pin save is pending; keyboard users can open the focused card with Enter or Space.

The Home sidebar has a **Projects** navigation row below Chats and Documents. It opens the full project list. Home shows up to five shortcuts, with pinned projects ahead of recent unpinned projects. **Show more** opens the full list when there are additional projects. Open a shortcut’s **⋯** menu to **Pin project**, **Unpin project**, or go directly to **Project settings**. The full list uses the same pin state. Projects is a Home destination and does not add an icon to the collapsed rail or mobile bottom navigation. Expanded Home shortcuts load their children on demand, and the full Projects list renders only the rows near the visible area. Explicit workspace-profile navigation restrictions still apply.

Project Home brings together the brief, a **⋯** menu with **Knowledge** and **Memory** (with their counts), and a time-grouped **Recent** list mixing project chats and documents. The list includes OR3 documents added through Knowledge and uses the same rows, conversation families, search, and pagination as the normal sidebar. The single top back button returns to the project from a section, then to **Home** when you entered through a Home shortcut or **Projects** when you entered through the list. The settings icon opens **Settings**, including controls to move chats into the project or exclude them from memory. Use the sidebar search to filter projects. **New project** opens the shared creation modal with a title and optional brief; creating from the Projects page opens the new project's home in the sidebar. Browsing a project preserves the active pane and workspace tabs; opening or creating a chat uses the chat pane as usual.

The brief appears beneath the project title as a compact two-line preview. Its pencil expands an inline editor on Project Home, prefilled with the saved brief. **Save brief** saves and collapses the editor; **Cancel** or Escape discards the draft. Open **+ New** beside the project title to start a **New chat** or **New document** at the project root. The header and view switcher stay visible while you scroll **Recent** or **Explorer**. **New document** creates an untitled OR3 document, adds it to Knowledge with **Use when relevant**, and opens its editor. The menu shows **New document** when documents are enabled. Documents created by project chat tools or the **Create document** message action use the same Knowledge binding, so they can also be included automatically in later turns. Repeating the message action repairs a missing binding without changing an existing source's context setting.

Project actions on every list row and the project header offer **Rename Project** and **Delete Project**, including projects outside Home’s five shortcuts. Deleting a project removes its settings, brief, memory, and knowledge links and detaches its chats. The chats, documents, and files remain, but the project cannot be restored from Trash.

Unfinished brief, settings, note, and memory edits remain in this sidebar when you visit another project and return. Drafts stay in memory for the current workspace; switching workspaces or reloading clears them. Save edits before reloading. Clearing and saving a brief leaves it empty. The displayed brief is the same one sent with project chat.

Browsing another project leaves each chat’s ownership unchanged.

## Knowledge

In **Knowledge**, tap **+ Add** to upload a PDF, DOCX, UTF-8 text/Markdown/CSV, or image, write a note, or add an existing saved file or OR3 document. Only the selected add form opens. Notes and saved answers can be saved as OR3 documents and added here. Files uses the same catalog and original bytes as the rest of OR3. Tap a source to preview its contents. Tap an image to view it full screen or choose **Open document** to edit a linked note or document. The back arrow returns to Knowledge.

Tap the context label below a source name to change how OR3 uses it. Open **⋯ → Revision history** to preview, download or retry a revision. The **⋯** menu also offers replacement for files and removal from Knowledge.

Processing produces a plain-text preview with page or paragraph locations. **Ready** means the supported extraction finished; **Partially readable** means only part could be read; **Failed** offers retry. PDF extraction does not perform OCR. Uploads for extraction are limited to 20 MiB, PDFs to 200 pages, extracted text to 2 MiB, DOCX archive expansion to 40 MiB, and processing to 30 seconds. Images remain image inputs for vision models.

After submission, knowledge upload and extraction retry continue when you leave
the sidebar or open another project in the same workspace. Their result stays
in the original project. Changing workspaces or losing write permission still
prevents completion from writing through the old scope. Reloading the app can
interrupt extraction; abandoned Processing revisions show a retryable failure
after 45 seconds. Retry starts a fresh attempt and preserves revision history.
Image-only DOCX files fail with a readable-text explanation; DOCX files that
contain text and embedded media are Partially readable because extraction does
not include those images.

Document sources show the document's current title, including after a local or
synced rename. Existing Knowledge bindings update without being removed and
added again.

Choose a mode independently for each project:

- **When relevant** — OR3 selects a bounded excerpt when the question matches. Up to five knowledge excerpts are selected per turn.
- **Always include:** the complete readable source must fit. Missing bytes, partial extraction, unsupported vision, or insufficient model capacity block sending visibly.
- **Off** — the source is excluded from automatic context and project tool reads.

Automatic search has a fixed work budget. In larger libraries it prioritizes
matching titles and may leave additional files unsearched for that turn. Choose
Always include for essential references; those sources must still fit completely.

Project chats send instructions, the brief, and **Always include** text sources before the conversation history. This gives models that cache the start of a prompt a stable section to reuse. Recalled memories and relevant excerpts stay near the current turn.

Replacing a source retains originals and extraction revisions. A failed replacement leaves the previous working revision current. Preview or download previous revisions from Knowledge. Changes made to an OR3 document are read from its current saved version.

Files sent in a project chat automatically become reusable project sources, including uploaded images, PDFs, and saved-file references. No destination selection or separate add action is required. Re-uploading identical bytes, even under another filename, reuses the existing source and preserves its settings and revisions. You can remove a source from Knowledge later. Files sent outside a project remain chat attachments.

Knowledge promotion waits until request preparation and any omission
confirmation succeed. Inspecting, cancelling or rejecting that preparation does
not promote attachments. Notes and their knowledge bindings save together; a
failed save retains your draft. Completing an add action preserves any newer
note or picker selection you made while it was running.

Stopping a chat while attachment intake is waiting cancels unfinished source
bindings and releases the composer. Sources already saved keep extracting in
the originating project independently of the stopped or completed response.

## Memory and continuity

The project brief is edited inline on Project Home. In **Memory**, tap **+ Add** or choose an example from the empty list. Examples fill the editor for review and only become memories when you tap **Save**. Tap any memory to edit it, or tap **Show more** to read a long entry. Its **⋯** menu offers edit, copy and delete, plus **View original chat** for memories from a conversation. On completed messages in project chats, the bookmark icon in the message action bar offers **Remember for this project**. Its review dialog names the destination project, even when another project is visible in the sidebar. Save the text you want OR3 to remember; there are no categories to choose. Chats outside projects do not show this action. Delete or edit saved memories at any time.

OR3 also captures clear, durable project information automatically after completed chat responses. It batches three completed exchanges or waits ten seconds of inactivity. A classification check uses a 0.8 save threshold and the project name and brief to decide whether extraction is worthwhile; the configured fast model then produces short memories backed by user messages. Directly stated recurring preferences and project constraints can be remembered without asking explicitly. General questions, one-time requests, unchosen ideas and assistant suggestions without user approval are skipped. Memory analysis groups recent messages within a 240 KiB text budget (roughly 60K English tokens), so long messages can be included; messages beyond the available budget can still be omitted.

Choose the model that classifies memories in **Dashboard → Settings → AI Settings → Decision model**. This preference also applies to smart tool selection and [automatic system prompts](/documentation/start/first-chat). When the fast model uses a direct OpenAI connection, these features use GPT-6 Luna through OpenAI Decisions.

Automatic capture runs separately from sending, requires credentials for the configured fast model, and does not run while the browser is closed. It does not backfill old conversations.

Up to twenty automatic memories are retained; explicit corrections can update automatic entries, while manual saves and edits stay user-owned. Only up to four matching automatic memories are selected for a later request, so prompt size stays bounded. Excluded chats are not captured. Existing automatic memories are omitted from future turns and handoffs when their source chat is excluded, moved, or deleted, or their source message is deleted. Explicitly saved or edited memories remain user-owned until removed.

Saving closes the form immediately; an optional classification using the configured fast model's provider runs separately to organize internal metadata. It never changes your text. If it is unavailable or uncertain, the saved memory still works normally.

**Continue in new chat** generates a compact handoff with links to original evidence. The new chat stays in the same project. Handoff generation uses the project's brief, instructions, and saved memories as quoted reference; it does not load every knowledge file.

Relevant valid handoff summaries may be retrieved in later turns. With chat tools enabled, the assistant can find and read documents already in the project and transcripts from included project chats. It can read closed documents from their latest saved version and page through long sources. Use Knowledge to control automatic inclusion. Exclude a chat under **Settings → Project chats** to remove it from future retrieval. Moving or excluding evidence, deleting it, or editing its captured revision invalidates dependent handoff summaries.

If an **Always include** source is unavailable, OR3 keeps your draft and names
the blocking source. Retry processing in **Knowledge**, replace the source, or
change its context mode before sending again. Cloud attachment intake refreshes
an expired session before saving, while still rejecting changed workspace or
read-only access. Cloud sessions refresh when their cached access expires and when an idle tab returns to the foreground. This keeps project messages and uploads usable after an idle period while preserving workspace and permission checks.

Automatic capture allows up to ten seconds for its classification gate and eight seconds
for extraction. These background requests do not block chat. An unavailable
service leaves the conversation intact; later completed turns can reconsider
uncaptured information.

## Settings and context

Chats inherit their project's saved default model until you choose a model or
routing variant explicitly. Inherited choices update when the saved default
changes or the chat moves to another project. Use **Use project default** in
the chat settings menu to clear a chat override; outside projects, the action
is **Use default model**. Restoring an unsent text draft does not create a model
override for an existing chat.

Settings groups instructions, the searchable default-model picker, and tool permissions. Pick **Use chat default** to inherit the normal chat model; explicit chat model choices take precedence. Tool categories start collapsed and show how many tools are allowed. Expand a category for compact tool rows, or search to reveal matching tools automatically. Tool descriptions appear inside the permission dropdowns. Choose **Off**, **Ask first**, or **On** for tools that support running without approval. Tools that always require approval offer only **Off** and **Ask first**; an older saved **On** value is shown as **Ask first**. Globally disabled tools sit under **Unavailable tools**, with an explanation. Repository restrictions expand only for tools with a repository argument; old unsupported restrictions can be cleared explicitly. **Save changes** and **Discard** remain visible while scrolling. Instructions, model, and permission edits take effect only when saved.

Server-owned tools also appear under Unavailable tools: project execution uses
the browser boundary and cannot enable them through project settings.

Expand **Project chats** to add or remove conversations or switch their inclusion in project memory. Those chat actions save immediately; save or discard other settings first. A chat moves together with its branches, and OR3 reports how many related chats moved along. A chat that older versions listed in several projects shows a banner above the composer; choose **Keep in** the project it belongs to before sending. Saved project context must fit alongside the conversation and completion allowance; OR3 does not silently truncate required instructions or memory.

Project context is recorded with each response for diagnostics, including submitted instructions, brief, memories, sources, images, and chat summaries. Available, retrieved, and included are different states; inclusion does not prove the model relied on a source. The conversation has no inline context counter or inspector. Originals remain accessible in Knowledge.

Request history distinguishes preparation, dispatch, transport acceptance and
failure. Diagnostic previews share a small aggregate budget; trimming a preview
does not remove evidence from the model request or erase its recorded identity.
Failed requests with no response keep the normal empty-response cleanup behavior.

Plugins start enabled in new project chats. Change the default in **Dashboard → Settings → AI Settings** or use the plugin switch for an individual chat. Tool settings only narrow them: a project can turn a tool **Off** or make it **Ask first**, and never grants workspace permissions. Repository restrictions require a concrete `owner`/`repo`, `repository`, or `repo` argument matching the configured allowlist; unsupported argument shapes refuse execution. Sending, publishing, and destructive host actions require approval. Project tools search and read within the owning project. **Find chats**, **Find documents**, and **See open tabs** use the same project scope. **Read workspace content** can page through the full saved document or chat transcript. **Do not use** sources and excluded chats stay out of retrieval.

Project turns run through the browser execution boundary. Server-owned tools, background inference, and workflow/plugin inference paths without a project context contract refuse project execution. The server checks canonical explicit and legacy project ownership; older providers without that check require an update before server-owned execution can be admitted. This limitation does not disable normal project chat in the browser.

## Persistence

Project policy and knowledge bindings reuse synchronized internal posts, workspace-scoped Files, and existing backups. Original and extraction hashes retain their references across replacements. Deleting a project removes its policy and bindings and detaches chats, preserving the underlying chats, documents, and saved files. General Trash restore of a source makes it available again without silently changing its context mode.

Workspace permissions apply to cloud copies: viewers cannot edit, and losing membership removes access. Dedicated project sharing, connected sources, scalable retrieval, and project-only export are later work with separate permission and preservation contracts.

## Project folders

Project Home opens in **Explorer** by default. Scroll the sidebar to reach the rest of the tree on mobile or desktop. Use the folder-plus button to create a folder, drag a row by its name to move it, and drop on the project name to move it to the root. On a phone, hold a row name briefly until the preview appears, then drag. Swipe immediately to scroll. Drop on a highlighted folder to move inside it, or on the line between siblings to reorder them. Manual order stays on this device and is unavailable while searching. Recent stays chronological. Lift over the original row to cancel. Moving a file inside a project changes only its project location. **Show in Files** focuses its independent workspace location and reuses the open Files tab. The project name is also a root drop target in an expanded Home shortcut.

Explorer announces successful item removals to screen readers. If any selected items remain after a removal, Explorer shows how many it couldn’t remove.

Home shows **Recent projects** only when there are projects to list. To create your first project, choose **+ → New project**. If you already have chats or documents, you can also choose **New project** above your history. Use the arrow beside a project to show or hide its shortcuts. The list expands once its folders and items are ready. Collapsing it leaves the project contents intact.

Open a project’s **⋯** menu and choose **New folder** to create a folder at the project root. The shortcut expands so you can see the folder without leaving Home.

With a project row focused, Right expands a folder or enters its first child. Left collapses a folder or returns to its parent. Space toggles selection, and Enter opens the focused item.

Trusted plugins can observe completed source extraction, memory saves and committed classification changes. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).
