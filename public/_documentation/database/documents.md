# Documents

In local mode, native documents also appear in Files. Logical Trash hides them
from ordinary browsing, project membership, mentions, and assistant tools while
retaining rows and checkpoints. Open editors become read-only until Restore. A cold load of a trashed or unavailable document shows an explicit status view instead of an empty editable document. Restoring a cold Trash tab reloads its saved title and body. Sidebar activity, document search, and restored tab admission exclude trashed documents.
Permanent removal from Files releases the document's ownership while preserving
retained history and shared file references. Chat validates native content with
the same lazy extension/schema loader as the mounted editor, including enabled
custom nodes.

When rotating a phone while typing, the editor scrolls the active line back into
view if the shorter pane would hide it. Type `/` to see commands by name. With a phone keyboard open, the insert menu
can cover the top bars and scrolls if the commands exceed the available space.
The idle agent input hides while you edit the title or body. Leave the field or
choose **Edit selection with AI** to bring it back.

Moving an open document to Trash hides its selection toolbar and disables editing
without an editor error. Restoring it re-enables editing and the selection toolbar
with the saved content intact.

Open editors observe their document in the workspace's local database. Incoming
sync updates refresh a clean title and body without reopening; dirty buffers keep
their existing conflict baseline. Open tab titles also follow stored renames.
Autosave keeps spaces in the title field while you type, even if you pause
between words. The saved title omits leading and trailing spaces.
Autocomplete requires a usable user key or an authenticated instance-key path,
and saved-content restoration never starts a suggestion request.

Unreadable JSON or unavailable node/mark schemas enter a read-only recovery view.
The original stored content is preserved, with **Download original document** and
**Try again** controls. A failed IndexedDB read remains a retryable error.

When a save conflicts, **Save local copy and reload** first saves the local draft
as a separate document in Files, then reloads the original with the other tab
or pane’s saved edits. This also works when you only changed the title of a
blank document or one ending in a heading, list, or image. Use **Open recovered
copy** to review your local edits.
If the original cannot reload, the link stays available and your draft stays open.
Retrying in the same session reuses the saved copy if both the draft and the copy
are unchanged. If verification fails, the editor hides the link and keeps your
draft. Retry to check the same copy again. If the copy changed or was deleted,
the editor removes the link and keeps the draft. Choose **Save local copy and
reload** again to save a new copy.
New edits and other panes’ pending drafts stay separate. If saving
the copy fails, your draft remains available to retry.

A saved recovery copy keeps its own references to embedded images, even if
reloading the original fails and you later discard the draft in another tab.
The editor clears only matching draft image claims before releasing their counts.
An interruption at that point can leave an extra count. File deletion also checks
saved documents and unsaved drafts directly.

Native documents remain local-first. A saved row exceeding the shared 256 KiB
sync payload ceiling shows a size warning; its content is never truncated. Use
**Download Markdown** or split the document into smaller documents before syncing.
Markdown downloads include embedded local image bytes, alt text, width and alignment; a
missing image fails the export visibly instead of producing an incomplete copy.
Tables keep their column alignment, line breaks and literal `|` characters; tables
with merged cells export as HTML.

Documents store web, email and relative links. Other addresses, such as `tel:` and
`ftp:`, stay as plain text when pasted. A document saved with one by an older
version opens with that text unlinked.

While Document AI works, its status appears above the input. The document gently
pulses unless reduced motion is enabled. Use **Stop AI** to cancel.

Review suggestions before leaving. Refreshing discards unreviewed suggestions
and keeps the saved document unchanged. The browser may ask for confirmation.

AI proposals retain the version and workspace/account identity of their frozen
snapshot. Newer edits require regeneration. Partial approvals apply in proposal
order, and a failed save after acceptance offers **Retry save** without applying
the edit twice. Formatting, title and insertion controls respect the review lock.
Inline approval buttons support native click, Enter and Space activation.
Removed/added review panes render the frozen native rich-text nodes, retaining
headings, paragraph spacing, lists and inline marks. Long changes collapse
visually and expand without flattening or truncating their formatting.
Autocomplete retires timed-out requests so later typing can request suggestions.
Press **Tab** to accept a suggestion or **Escape** to dismiss it; typing along
with it keeps the rest visible.
Document AI preferences are scoped to the originating workspace database.
Preference updates merge into the latest durable row and reject concurrent
changes during the write instead of overwriting another tab's preferences.
Disposing an AI controller retires its public handles and queued approvals;
resetting it also invalidates pending reference reads. Estimates and sends resolve
references afresh instead of retaining stale text across requests.

Document storage built on the shared `posts` table (`postType: 'doc'`) with TipTap JSON payloads and hook integration.

---

## What does it do?

-   Serializes rich-text documents into the `posts` table without introducing a new Dexie store.
-   Surfaces CRUD helpers that parse/merge content and titles through hook filters.
-   Provides soft- and hard-delete paths, plus `file_hashes` tracking derived from document content.
-   Provides a reference-only hash query that reads the sparse `document_reference_key` index without loading document bodies.

---

## Data structures

| Row              | Field                          | Meaning                                                                    |
| ---------------- | ------------------------------ | -------------------------------------------------------------------------- |
| `DocumentRow`    | `content: string`              | Raw JSON string persisted in Dexie.                                        |
|                  | `postType`                     | Always `'doc'`; used to discriminate from prompts/posts.                   |
|                  | `deleted: boolean`             | Soft delete flag toggled via `softDeleteDocument`.                         |
|                  | `file_hashes`                  | Serialized JSON array of hashes from embedded file nodes.                  |
|                  | `document_reference_key`       | Local-only `[serializedFileHashes, documentId]` index key for active docs. |
| `DocumentRecord` | `content: any`                 | Parsed TipTap JSON returned to callers.                                    |

`document_reference_key` is maintained by the Dexie write boundary (see `derived-indexes.ts`), is never synchronized, and is ignored when present in incoming payloads.

---

## API surface

| Function                    | Description                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `createDocument(input?)`    | Validates title/content, runs hooks, writes a new row, returns parsed record.              |
| `getDocument(id)`           | Loads a single document, applies output filters, returns parsed record.                    |
| `listDocuments(limit?)`     | Fetches non-deleted docs, sorts by `updated_at` desc, slices to limit, applies filters. Unreadable content is omitted; `getDocument` reports it. |
| `listDocumentFileHashes()`  | Unique file hashes referenced by active documents, from index keys only.                   |
| `updateDocument(id, patch)` | Re-resolves titles/content, fires before/after hooks, persists and returns updated record; rejects with `DocumentConflictError` if the row changed meanwhile. `patch.content: null` means no content change: the stored content and its `file_hashes` are both kept. |
| `softDeleteDocument(id)`    | Marks `deleted: true` and bumps `updated_at`; rejects with `DocumentConflictError` if the row changed meanwhile.            |
| `hardDeleteDocument(id)`    | Removes the row entirely. If it changed during the operation, rejects with `DocumentConflictError` and preserves the newer edit. |

`listDocumentFileHashes()` is a storage-facts API: it does not return `DocumentRecord`s, does not parse `content`, and does not invoke `db.documents.list:filter:output`. Keep using `listDocuments`/`getDocument` when callers need full records and hook output filters.

---

## Hooks

-   `db.documents.title:filter` — customize title normalization per phase.
-   `db.documents.<stage>:filter:input/output` — mutate entities before persistence or after reads.
-   `db.documents.delete:action:*` — observe both soft and hard deletes.

`listDocumentFileHashes()` intentionally bypasses document output filters; index maintenance is not hook-driven and runs independently of sync capture suppression.

---

## Implementation notes

1. **Title normalization** — `normalizeTitle` trims empty strings to `'Untitled'`, then passes through the `db.documents.title:filter` hook with phase/id/raw context. The mounted editor presents the fallback title as a placeholder instead of selected text, and focuses the empty title field when a document was just created.
2. **Content safety** — Empty content becomes an empty document. Malformed JSON or an invalid top-level document shape throws while preserving the stored content; the editor offers recovery instead of replacing it with an empty document.
3. **Update payloads** — Build `DbUpdatePayload` objects so hooks receive full `existing`, `updated`, and `patch` context.
4. **File hashes** — `file_hashes` is derived from embedded file nodes in the content via `serializeDocumentFileHashes` on create and update.
5. **Reference index** — Active document rows receive a sparse `[file_hashes, id]` key at the Dexie write boundary; soft deletion removes it and restore recomputes it. `listDocumentFileHashes` enumerates only those keys and deduplicates with `parseDocumentFileHashes`.
6. **Concurrent writes** — Updates and soft deletes recheck the captured row inside the write transaction after asynchronous hooks. If another writer edited or deleted it meanwhile, `updateDocument`/`updateDocumentInDb`/`softDeleteDocument`/`softDeleteDocumentInDb` reject with `DocumentConflictError` and write nothing: newer content is never overwritten and a deleted document is never recreated. This includes callers without an editor snapshot, such as a sidebar rename, which catches the error, keeps its dialog open and asks the user to retry. A conflict is an expected outcome of concurrent writers, so it is not reported as a database failure.

---

## Usage tips

-   Use `listDocuments()` for sidebar listings; it already caps results and filters deleted rows.
-   Use `listDocumentFileHashes()` for “used in docs” membership or other reference facts where document content must stay unloaded.
-   Call `updateDocument` with partial patches—passing `content` as TipTap JSON automatically serializes to string.
-   Catch `DocumentConflictError` (from `~/db/documents`) when the editor, sync or another plugin may write the same document; retry against the current row.
-   Write hook extensions to auto-tag docs or enforce title casing.

## Live editor content and autosave

If a save fails, keep the editor open and retry. An unresolved conflict or
pending edit can block a workspace switch or a return to the documents list.
The browser also tries to keep a local recovery copy for that document and
account. If storage is full or unavailable, keep the page open and copy
your edits somewhere safe before leaving.

Document AI saves instruction text locally. After reopening a submitted
request, check the current selection and reattach any files before sending
again. Restoring the text never starts a new request.

Selecting an outline heading moves the caret there and aligns the heading near
the top of that document pane, with space below the toolbar. Compact layouts
close the inspector before navigating; reduced-motion preferences disable the
scroll animation.

Source editors use `app/composables/documents/useDocumentsStore.ts` to stage title and content changes. The editor saves after a 750 ms typing pause. During continuous typing it starts a local save within five seconds of the first unsaved edit. Cached content and a scheduled save are not evidence of local durability. Explicitly flush and confirm the saved/error state before a workflow depends on that content being persisted. The store reports missing or hidden records as `unavailable`, separately from storage errors. A tab with no staged edits can close after an unavailable or failed load; pending title/content changes still block navigation until they are saved, including edits captured just before the item entered Trash. Async document errors use the setup-captured error toast bridge rather than invoking Vue injection composables after an await.

The document cache and staged writes belong to the originating workspace database. Copied or imported documents with the same ID in different workspaces have separate state. A pending save or read completion after a workspace switch stays in its original database; it cannot replace the active workspace's cached document or save notification. Failed saves retain their staged changes for retry in the original workspace, including after its DB handle is evicted and reopened. Only unsaved state is retained across handle replacement; successful saves and explicit release remove that retention.

Mounted editors capture and flush against their own DB before switching workspace presentation or unmounting. A retained same-ID pane loads the new workspace's title and content, while late loads are rejected by workspace and load generation. Its history panel clears any selected checkpoint and refreshes for the new workspace. Store helpers `loadDocument`, `flush`, `useDocumentState`, `setDocumentTitle`, and `setDocumentContent` accept an optional final DB argument for operations bound to an editor; existing calls default to the active DB. Checkpoint creation, history reads, pruning, and orphan repair likewise capture their DB before async work, and accept an optional final DB argument.

Resolve the exact mounted editor through `app/composables/documents/useDocumentEditorSessions.ts`. Modern sessions use pane/tab identity, so a split view can select the intended editor. Session capture and local-durability methods serve different purposes. An inactive document generally supplies saved read-only content rather than a live editor snapshot.

Editor lookup and lazy-registration waits are scoped to the active workspace;
an outgoing editor with the same document, pane or tab ID cannot supply the
destination's live context. Document lists clear on workspace changes and rerun
when a document changes during an in-flight read. Pane document operations retire
after newer navigation, scope disposal or workspace changes. Selection filters
that redirect the current document still flush its edits before navigation.

Mounted editors retain a shared cache lease in their originating DB. Closing or
switching the final pane releases its cached document after saving; another split
pane or a pane reopened during that save keeps its buffer. Source callers can use
`retainDocumentEditor(id, db)` and its returned async release callback.
`releaseDocument(id, options, db)` also accepts the originating DB.

Releasing a cached document drops heavy content and timers only when no editor owner, conflict draft, staged edit or in-flight save remains. A failed flush retains the record, conflict baseline and edits for retry; release alone is not a successful-save acknowledgement. Reads also preserve an unsaved edit's original baseline and cannot replace a newer committed save. Keep save/error handling explicit before navigation or teardown, and preserve workspace admission guards.

The mounted editor shows a persistent save-failure banner with **Retry document save** while edits remain unsaved. Hiding the page captures and flushes the current editor buffer. Refreshing or leaving the page with staged edits requests the browser's unsaved-change confirmation and starts a save; dismissing the confirmation keeps the buffer open. An unload-time write is not a durability receipt. Browsers may suppress confirmations without prior user interaction, and forcibly closing the browser or accepting the confirmation can still discard an uncommitted edit.

Clean split panes showing the same document follow the latest title and body.
If a synced update replaces a recently edited body in an open editor before its
automatic checkpoint runs, the displaced local text is saved in **History**.
If sync replaces another local edit while a version is still saving, both
edits are queued in order, even if you close the tab during the first save.
Closing retries a failed checkpoint once and continues with the other versions.
If storage still fails, the editor keeps that version in memory for another
attempt when you reopen the document with the same workspace database open.
If you reopen it immediately, recovery waits for the previous save to finish
and checks for failed versions without requiring another reopen.
History lists versions by successful save time. Reloading the app can lose
versions that have never reached storage.
The current document still follows normal sync ordering; the saved version can
be inspected and restored through the existing History controls.
Saving a local copy can finish in one attempt if a background refresh returns
the same original record during recovery. A changed original still keeps the
draft available for review and retry.
Conflict comparisons normalize the editor's automatically appended empty paragraph
after a final code block, list or other non-paragraph block. That structural
normalization does not count as another writer's edit or block the first save of
a document created from chat.
If both panes have independent edits, saving refuses to overwrite the other
draft. The existing save banner asks you to copy your edits and undo text changes
to load the shared version before applying them again. If the title also
conflicts, the banner shows the saved title to restore before retrying. Conflicting drafts remain
in the origin workspace's in-memory document state while switching workspaces;
they are restored when that tab returns. They are not a committed save, so the
same unsaved-change confirmation applies before refreshing or leaving.

Find matches span inline formatting such as bold and links. In the Find field,
press **Enter** for the next match or **Shift+Enter** for the previous one.
The field keeps focus as the document scrolls to the match. **Escape** closes
Find and returns focus to the toolbar. Replace and All
insert literal text, including angle brackets, and refresh the result count as
the document changes. Replacement, table editing and image controls respect
the editor's read-only state. Image controls remain usable at reduced widths.
Native tables share chat's cell spacing, header colors, alternating row colors
and visible grid lines, including themes that remove subtle decorative borders.
Tables stay within the document text column, scrolling horizontally when needed;
the header has a distinct fill and stripes count only data rows.
Inserted dividers retain a visible, opaque line even when the theme disables
subtle decorative borders.
Word counts separate paragraphs, hard breaks and table cells; moving the caret
updates the active outline heading without recounting the document. Statistics
reuse unchanged immutable editor blocks and update after a 150 ms editing pause
(at least once a second during continuous typing), outside the typing frame.
Title-only edits skip body serialization and byte-size calculation.
The slash insert menu closes when the caret moves away from the end of its
query, preventing a stale command from deleting the wrong range.

## Document AI proposals

Document AI keeps the latest saved prompt for each document. Completing a review
in one pane leaves a newer draft in another pane intact even if the two prompts
have identical wording. Attachments and selection details are not recovered.

The document AI composer accepts a request, attachments, saved/plugin slash actions, and document/chat references. Slash actions insert a prompt without immediately sending it. References are deduplicated and resolved again before submission; a missing/deleted reference or a reference to the current document is refused.

Document AI pauses network generation while the browser reports offline. The
composer keeps its draft, attachments and references, and shows an offline
message. Disconnecting during preparation or generation cancels that run and
unlocks the editor; late results cannot replace a newer request. Reconnecting
enables Send again, but does not replay requests automatically. Send the retained
request again to retry. Saved and plugin quick actions use this same submission path.
If you have a draft, references or attachments, choosing a quick action adds
its instructions to the prompt for review. Press Send when ready. With an empty
composer and an online connection, **Use** still runs the action directly.

In **Document AI settings → Quick actions**, **Duplicate** and **Remove**
apply to the action you chose even if another tab has rearranged the list.
Each operation saves together with your edits in the original workspace.
Switching workspaces cannot repeat it in the next workspace.
You can edit several actions before choosing **Done**. Each action keeps its
draft, and saving a prompt preserves a label changed in another tab.
If another tab removes an action while you edit it, **Done** saves the other
edits and keeps the missing action’s draft in the panel. Choose **Save as new**
to create a separate action or **Discard draft** to let the edit go.
Blank fields keep their saved values. To delete an action, use **Remove**.
If saving fails, your edits stay in the open panel. Choose **Done** to retry.

Existing suggestions can still be accepted or rejected offline, including their
local revision checkpoints and saves. Offline revision reads/writes use the
already-loaded codec instead of fetching a cold worker. Online checkpoints also use
that codec if the revision worker fails to start, stops responding, or cannot
return its result. History reads check the decoded byte count against the
manifest before using the snapshot. References, settings and token estimates
remain local; token estimates use the same character approximation online and
offline without downloading tokenizer code. Cached models remain available offline and
the catalog refreshes after reconnecting. Connectivity does not imply provider
availability: a failed online request keeps its draft for a manual retry.

The request separates the user prompt, frozen editable document context, and escaped read-only reference context. With a selection, only that selection is writable through a single replace_selection operation. Without a selection, the cursor block is the default target unless the request calls for broader edits. Large documents use bounded local context plus outline/chunk lookup instead of duplicating the entire document in every request.

Reference content counts toward context limits but does not grant editable block references. Proposed operations must validate against the frozen snapshot and enter the review UI. Only accepting the proposal writes the edit. Changes to the document, stale snapshots, workspace switches, and another pending proposal can invalidate edit authority.

Source hooks `ai.document.edit:filter:request` and `ai.document.edit:action:before` expose editable context and separate referenceContext; preserve that distinction. The implementation is `app/composables/documents/useDocumentAiAgent.ts`. Its live editor bridge also serves [document tools in chat](/documentation/utils/chat-tools).

Optional editor autocomplete does not start inference requests for guests without a personal API key. Signed-in users can use the instance key through the server route. Local editing and autosave remain available without credentials.
When the browser reports offline, autocomplete skips inference and clears its
suggestion/loading state. Disconnecting aborts active requests and retires queued
debounces; late results cannot reappear after reconnecting. New online typing
can request suggestions again, without replaying offline edits automatically.

Document image node views capture their database, workspace generation and account when mounted. A delayed blob read cannot create or replace a preview after node removal, workspace/account changes, or a newer image request. Owned preview URLs are revoked on teardown or scope invalidation; read failures show the existing unavailable-image placeholder.

When an image is selected, adding another image or a table places it directly
after the selected image. This also applies when a document opens with its
first image selected. If you choose several images together, the editor keeps
them in the order you chose them. If you keep typing or select other text
while an image loads, the editor tracks the original insertion point and
leaves your newer selection intact.

Selecting an image shows its own toolbar; the text-formatting popup appears only
for a nonempty text selection. Image controls include alt text, a labeled Resize
slider with a percentage, and left/center/right alignment buttons. Alignment is
stored on the native `or3Image` node as `align` and defaults to center for older
documents. The toolbar wraps within the document column at narrow widths.

If you switch documents or workspaces while the image picker is open, its
selection is ignored. Open the picker again in the destination document.

Image intake uses the file API ownership callback bound to the mounted editor, document, database, account and workspace generation. An upload paused before commit is canceled if its editor closes or changes scope. A local storage rejection shows a persistent "Image could not be added" banner and leaves the document intact; selecting the file again retries intake. The file API and its transaction contracts are unchanged.

## Titles for documents created from messages

Create Document saves the original converted message and opens it immediately.
When the chat belongs to a project, the document is also added to that project.
If the project association fails, the saved document remains available and a
notification explains that it can be added from the sidebar.
A suitable Markdown heading outside code fences supplies its title without an AI
call. Otherwise a short temporary title appears while the shared backend title
service names the document. Failures keep the temporary title. Typing a manual
name, including an unflushed editor rename, prevents a late generated overwrite.

Repeated actions for the same message and content open the same document, keeping
its existing content and manual name. Edited message content creates a distinct
snapshot. A soft-deleted message document must be restored from Trash before the
action can reopen it. See [automatic titles](/documentation/architecture/chat-lifecycle#automatic-titles)
for model configuration, bounds, persistence and request costs.

Plugins can observe editor review decisions and committed Apply, Undo and Discard actions on chat proposals. See [workspace lifecycle hooks](/documentation/hooks/reference#workspace-lifecycle-hooks).
