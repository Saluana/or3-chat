# Messages

Thread message CRUD utilities with hook integration, sparse indexing, and attachment support.

---

## What does it do?

-   Creates, upserts, and queries messages with schema validation.
-   Manages sparse indexes (`index` field) to support fast insertion and ordered retrieval.
-   Exposes transactional helpers for append/move/copy/insert operations that also update thread timestamps.
-   Provides normalization tools like `normalizeThreadIndexes`.

---

## Key data fields

| Field         | Description                                                     |
| ------------- | --------------------------------------------------------------- |
| `id`          | Message UUID (auto-generated for create flows).                 |
| `thread_id`   | Foreign key to the parent thread.                               |
| `role`        | Stored as a string; the hook entity adapter casts its type without runtime normalization. |
| `data`        | Unknown structured payload used by renderers; narrow before use.          |
| `index`       | Sparse ordering integer (default increments by 1000).           |
| `order_key`   | HLC-derived ordering key that breaks `index` ties deterministically. |
| `file_hashes` | Serialized JSON array of file hashes; use `files-util` helpers. |
| `clock`       | Revision counter.                                               |

---

## API surface

| Function                                          | Description                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `createMessage(input)`                            | Validates payload (including array → string conversion for `file_hashes`) and writes a row. |
| `upsertMessage(value)` / `upsertMessageInDb(db, value)` | Validates and replaces a row; the `InDb` variant targets an explicit DB.              |
| `patchMessageInDb(db, id, patch, fallback?, ifCurrent?, entryPatch?, commitGuard?)` | Merges owned fields into the latest row without replacing concurrent updates; returns the committed row, or `undefined` when skipped. |
| `messagesByThread(threadId)`                      | Fetches ordered messages, applying output filters.                                          |
| `getMessage(id)` / `messageByStream(streamId)`    | Targeted lookups with output filters.                                                       |
| `softDeleteMessage(id)` / `hardDeleteMessage(id)` | Delete flows with before/after hook actions.                                                |
| `appendMessage(input)` / `appendMessageToDb(db, input, { replace }?)` | Transactionally inserts at end of a live thread and updates timestamps; optional captured revisions atomically supersede a retry's old turn. |
| `prepareMessageAppend(input)` | Runs append preparation hooks and returns a validated value plus its `afterCommit` notification. |
| `appendMessageRows(db, value)` | Hook-free append and timestamp update within the caller's captured write transaction. |
| `moveMessage(messageId, toThreadId)`              | Moves a message to another live thread, retains referenced tool-result bytes, and reindexes. |
| `copyMessage(messageId, toThreadId)`              | Duplicates a message into another live thread with a new ID and retains referenced tool-result bytes and attachment references in the same transaction. A copy in another thread drops its answer-version links, so it stays visible there. |
| `insertMessageAfter(afterId, input)`              | Inserts between two messages, normalizing indexes as needed.                                |
| `normalizeThreadIndexes(threadId, start?, step?)` | Reassigns sequential indexes (default 1000 spacing).                                        |
| `compareMessageOrder(a, b)`                       | Orders by `index`, then `order_key`, then `id`; used by `messagesByThread`.                 |

---

## Hooks

-   `db.messages.create:filter:input` / `:action:before/after`
-   `db.messages.upsert`, `db.messages.byThread:filter:output`, `db.messages.get:filter:output`
-   Action hooks for delete, append, move, copy, insert, and normalize operations.

These hooks allow feature modules to enrich messages (e.g., auto-tagging, analytics) and react to lifecycle changes.

`patchMessageInDb` runs preparation hooks before opening its write transaction.
Its optional synchronous `ifCurrent` callback then receives the stored row
(`undefined` if it was deleted) inside that transaction. Returning `false` skips
the write and after hook, even when a fallback was supplied. Chat finalization
uses this guard to avoid saving over a newer generation or resurrecting a deleted
message after an asynchronous hook.

Host tool writes can supply `commitGuard: { tables, assertCurrent }`. The named
authorization tables join the write transaction; `assertCurrent` runs after
preparation hooks and before the fresh-row read/write. It may await database
authorization checks within that transaction, but must not run arbitrary hooks,
approval UI, network calls or timers there. Throwing aborts the write. Document
read manifests and edit proposals use it to fence the originating chat's captured
nullable owner and live tool policy at commit.

---

## Sparse indexing strategy

-   New messages default to increments of `1000`, leaving gaps for future inserts.
-   `insertMessageAfter` uses midpoint spacing; when no gap remains it calls `normalizeThreadIndexes` to re-sequence.
-   Dexie compound index `[thread_id+index]` keeps ordering queries fast; `messagesByThread` also sorts by `order_key` then `id` to break ties deterministically.

---

## Usage tips

Assistant messages keep OpenRouter's measurement in `data.usage`. Its top-level
`prompt_tokens`, `completion_tokens`, `cost` (credits OpenRouter charged),
`cached_tokens` and `reasoning_tokens` describe the latest provider request only,
and a later request replaces them because the context budget reads them as current
occupancy. `data.usage.totals` is the running sum over the reply's measured requests
(`requests`, tokens, `cost`), including tool-loop iterations and continuations. All
cost and detail fields are optional and a malformed one is dropped without
invalidating the measurement; replies saved before totals existed have counters for
one request. Regenerated replies, aborted requests and side calls such as titles or
compaction summaries are not counted. Themes opt in to showing the total by
displaying `.cm-usage` in the message action row.

Interactive [tool cards](/documentation/plugins/tool-cards) reserve
`data.tool_cards[callId]` for per-call JSON state on assistant messages and
`data.card_origin` for attribution on card-generated user replies. Both are
persisted and synced metadata; neither is sent as model context. Card authors
must use `card.setState()` instead of replacing `data` or the complete state map:
the host updates a single entry against the latest row, preserving sibling cards
and concurrent streaming writes. State is limited to 16 KiB per call and 64 KiB
for the message map.

Append preparation runs before the write transaction; notifications run after
commit. A notification failure is reported without failing a durable append.
Tools that must authorize and append atomically use `prepareMessageAppend`,
recheck the prepared destination/content, call `appendMessageRows` within their
guarded transaction, then call `afterCommit` after that outer transaction succeeds.

Move and copy prepare referenced tool-result chunks for the destination thread,
then commit them with the message and outbox in one transaction. Deleting the
source thread cannot remove the destination's retained output. A source revision
change during preparation rejects the transfer for retry, including when a tool
result first appears during that interval. These helpers transfer one message;
they do not copy its other transcript rows.

-   Creation helpers accept hash arrays and serialize them; full-row upserts use the stored JSON string contract. Use [message-file helpers](/documentation/database/message-files) to change an existing message's attachments.
-   Use `appendMessage` rather than manual `createMessage` when you need thread timestamps updated.
-   Keep sparse indexes. Insert helpers normalize only when needed; do not renumber entire threads after every edit.
