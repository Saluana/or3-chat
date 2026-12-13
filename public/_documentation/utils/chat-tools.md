# Built-in chat tools

OR3 Chat registers built-in tools for finding and reading workspace chats and
documents. These are host features; installable plugins use the permissioned
tool methods in the [Plugin SDK](/documentation/plugins/plugin-sdk), not these
private `~/utils/**` modules.

The tools are client-side. Their handlers capture the originating workspace
and thread, then reject calls if that context no longer matches the active
workspace. A workspace switch cannot redirect an in-flight search or write to
the newly focused database.

## Enable tools for a chat

Tools start **off**. Open the chat input's **Settings** and turn on the switch
beside **Plugins & Connectors** to enable all available tools. Select the
**Plugins & Connectors** row to choose categories and individual tools. Connectors
listed there have their own per-chat switch; see
[Chat connectors](/documentation/plugins/chat-connectors). Turning the main switch off suspends tools
without changing that selection; turning it back on restores the same setup.
Each chat remembers its switch and selection after reopening or reloading.

In **Dashboard → AI → Tools**, use **Enable all tools by default** to choose
whether chats start with all tools on or off. This workspace preference applies
until a chat saves its own choice. Sending a message captures that chat's current
preference; later changes to the dashboard default leave saved choices intact.
Unsent drafts keep their tool choices and pass them to the chat when sent.
Tools still require a compatible model and the applicable project permissions.
Document AI has its own tool settings.

## Appearance tools

Use the **Appearance** category in the chat's **Plugins & Connectors** settings to let a
compatible model inspect and change your browser's appearance. For example,
ask “Make my dark-mode accent teal and increase the text size to 18px” or
“Use the photo I just sent as my background, but keep it subtle.”

| Tool | Behavior |
| --- | --- |
| `get_appearance` | Reads the active theme and mode, effective colors, saved overrides, background areas, and what each editable setting changes. It also lists up to 12 workspace images by hash and name: images attached to this chat come first, newest first, marked `inChat`. |
| `update_appearance` | Updates color tokens, fonts, interface scale, border widths, or corner radii for the active mode, including `colors.assistantMessage` (a `#RRGGBBAA` panel behind assistant replies) `chat.assistantBlur` (off by default), and `chat.userActionsInside` / `chat.assistantActionsInside` (keep message buttons inside user messages or assistant replies). It preserves omitted settings and rejects a request for a different mode. |
| `set_background_image` | Sets one or more background areas (`content`, `overlay`, `sidebar`) in the active mode to an image hash from `get_appearance`, the theme pattern (`"theme"`), or nothing (`"none"`), with optional `layout` (`fill`, `single`, `repeat`) and `opacity`. It turns custom backgrounds on, writes all areas in one change, and rejects hashes that are not active images in the current workspace. |
| `set_appearance_mode` | Switches between light and dark mode. |

Changes use the same browser-local preferences as Theme Studio. To keep a
change in a specific mode, switch to that mode before applying it.
The model gets the same one-sentence help shown in Appearance for every setting
it can change, including advanced color tokens.

## Conversation tools

| Tool | Behavior |
| --- | --- |
| `search_threads` | Searches the existing workspace chat index by title or message text. Returns up to 10 matches and excludes the current chat. |
| `read_thread` | Reads up to 40 recent, non-deleted user/assistant messages from canonical branch history, including inherited reference messages and excluding superseded retries. Each message is capped at 4,000 characters and the transcript at 18,000; system, tool, and deleted messages are omitted. The result is read-only. |
| `send_message_to_thread` | Appends a message to another existing thread in the active workspace. It records a user turn by default, or an assistant note when `role: "assistant"` is supplied. It does not start a model reply and cannot target the current chat. |
| `search_models` | Searches models allowed by your workspace by name, provider, or ID and returns up to 20 matching model IDs. |
| `delegate_chat` | Creates another chat or continues a specified chat, sends a task to the chosen model, and waits for its reply. If you omit the model, the child inherits the current model. A restricted model is rejected before a new chat is created. The originating chat receives the completed response and can summarize it. |

The write rechecks the originating database immediately before saving and
refuses a missing or deleted target thread.

Ask for a model by its catalog name or ID and, optionally, a supported reasoning
effort. Without a model, the originating request's model and reasoning are
inherited. The chat can search the model catalog to resolve an unfamiliar or
ambiguous name. Unavailable, ambiguous, or unsupported choices are reported rather
than silently changed. A routing variant (`off`, `online`, `nitro`, or `floor`)
can be supplied explicitly, or as a suffix on the model ID. The explicit variant
overrides the suffix. The saved `online` selection enables OpenRouter's web
search server tool; the model decides whether to search, potentially more than
once, and search charges may apply. Up to four independent new chats can be submitted together
in `tasks`; they run concurrently and return results in task order. For work
that depends on an earlier answer, wait for that answer before delegating the
next task. Each task in a batch can choose its own model, variant, and reasoning
effort. A new child chat belongs to the originating project;
project chats can continue only chats in the same project. A busy target is
refused. The delegated request uses normal chat permissions and tools, except
that it cannot delegate again.

The side chat indicator shows elapsed time and how many replies have finished.
Expand a completed group to see each task, model, and status. A partial failure
keeps the group open. When a failed browser task has a saved turn, **Retry**
tries that turn again in its side chat. The original parent reply stays unchanged.
Select a child to open it in another pane on
desktop or a workspace tab on mobile, where its conversation remains available
after completion. Stopping the parent stops the delegated request. Keep the
originating browser open while it waits; if execution is interrupted, inspect
the saved child before explicitly retrying. A result longer than 18,000
characters is labeled as truncated in the tool response.

## Document and open-tab tools

Chat also registers three workspace tools: `search_documents`,
`get_open_pane_context`, and `duplicate_document`. New documents come from
the single `workspace_create_document` tool, so one "Create documents" switch
controls document creation.

- `search_documents` uses the existing document index and returns document
  IDs plus matching open tab IDs.
- `get_open_pane_context` lists open tabs when called without a real `tabId`.
  Pass an ID from that list to read a tab. An unknown ID returns the list again.
  New chats without a thread are still open tabs; app tabs expose metadata.
- A visible document editor returns live editor context, including block
  references. An inactive document or chat returns bounded saved content and
  is read-only. Other chat messages are limited to the latest 30 non-deleted
  rows before per-message truncation.
- `duplicate_document` saves the active source editor
  first when necessary, then copies content and formatting under a new ID. A
  deleted/missing source is refused; use `tabId` when the same document is open
  in multiple panes.

The six document editor tools are shared with Document AI:
`get_document_outline`, `list_document_chunks`, `read_blocks`,
`search_document`, `propose_edits`, and `get_proposal_status`. The editor tools
and `duplicate_document` need a `documentId`; use `tabId` to identify an editor
when multiple panes show the same document. `read_blocks` and `propose_edits`
also require the `snapshotId` returned by an outline, search, or open-pane
context call.

`propose_edits` stages a proposal in a visible editor. Only the user's accept
action applies it. The editor refuses stale snapshots, a changed document, a
missing editor, or a workspace change. Reading another tab does not grant
permission to edit it; accepting or discarding a proposal retires that chat
turn's edit authority.

## Workspace assistant tools

Normal chat also offers these workspace tools:

| Tool | Behavior |
| --- | --- |
| `workspace_search` | Finds visible chats, native documents, projects, and saved-file names/indexed text. Returns source IDs, excerpts, and index coverage; an optional project filter limits results to its current visible members. File results distinguish complete text, a prefix, and filename-only coverage. |
| `workspace_read` | Reads an identified source in bounded pages. Continuations belong to that source and revision. Document reads provide a `readId` and block references for proposing changes. |
| `workspace_create_document` | Saves requested output as a native document from validated TipTap JSON. Its receipt appears after storage commits; repeating the same execution returns the same document. An optional project association is committed with the document. |
| `workspace_update_project` | Creates a project or changes its name, description, or chat/document/file associations. Updates require the project's current read revision. Removing an association preserves the underlying item and unknown extension memberships. Repeating a create execution returns its saved receipt. |
| `workspace_propose_document_edit` | Stages edits using block references from the same execution's document read. The chat review card offers Apply or Discard. Apply saves content, a checkpoint, and its receipt atomically; Undo refuses to overwrite a later edit. |

Source content is reference material and does not authorize actions. Reads and
writes check the originating workspace and current permissions. Switching away
invalidates a pending client tool even if you return to that workspace before it resumes. Changed sources
must be read again, and conflicting editor drafts prevent a proposal from silently
overwriting them. Saved files use catalog identities, never model-supplied URLs.
In project chats, file pages read the binding's current ready/partial extraction
blob and bind continuations to that extraction revision. Replacing extraction
invalidates old cursors. Pages use extracted-text lengths, never PDF/DOCX upload
offsets. Partial extraction remains labeled partial even at its last readable
page. Outside that binding, binary files expose only their indexed text prefix;
plain-text files can page their original UTF-8 bytes. Missing extraction bytes
require reconnecting instead of silently falling back to the binary upload.
When a pending proposal becomes stale, **Update proposal** adds the current
document reference and a fresh-read request to the originating chat draft.
It preserves your draft and waits for you to send it. If a later edit makes
Undo unavailable, **View history** opens the retained history without applying
a revision over the later content.
Supported UTF-8 files have bounded text pages and explicit continuations;
filename-only formats return their content limitation. See
[saved Files](/documentation/utils/file-handling#saved-files).

Files is available in local mode. In Cloud, its navigation and catalog require
workspace read access and a sync provider that advertises the workspace-item
`v1` capability. Upload and management actions also require write access; see
[saved Files](/documentation/utils/file-handling#saved-files).

## Availability and execution

Individual built-in tools are selected by default, but the chat-level Tools
switch starts off unless the workspace default or the chat's saved choice turns
it on. A saved choice to disable an individual tool takes precedence. Document
AI has its own independent tool toggles. Models known not
to support tool calls do not receive these definitions. If other background
eligibility checks pass, background execution can use the browser-tool bridge
for client tools; when the bridge is unavailable, that turn stays in foreground
streaming. See the [background execution guide](/documentation/cloud/background-execution)
for the full eligibility rules.

Definitions and handlers live in `app/utils/chat/thread-chat-tools.ts` and
`app/utils/documents/document-chat-tools.ts`. The editor's proposal contract
and snapshot behavior are described in [Documents](/documentation/database/documents).

## Completed tool results

Accepted nonempty tool results retain their full output in immutable workspace
KV chunks, up to the existing 256 KiB raw result limit. The tool transcript holds
a bounded reference. Tool activity publishes completion after the result is
saved, and source links and document review controls resolve the verified chunks.
These controls remain available after saving or reloading; when Cloud sync is
still delivering the chunks, they appear once those chunks are available.

The activity's technical details show the retained reference without a download
action. Reloaded model history resolves the reference and verifies the chunks
before the normal model projection and context-budget check. The model projection
may still omit output above its own limit; that does not remove the retained full
result.
