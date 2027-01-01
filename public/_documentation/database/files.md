# File storage

File storage layer that deduplicates blobs by hash, keeps metadata in Dexie, and exposes hook-friendly lifecycle helpers.

---

## What does it do?

-   Generates content hashes (`computeFileHash`) to reuse existing uploads.
-   Stores binary blobs in `file_blobs` and metadata in `file_meta` with ref counting.
-   Emits numerous hooks so extensions can validate, annotate, or track file usage.
-   Supports soft delete, restore, hard delete, and reference counting operations.

---

## Display previews

Dexie version 35 adds two empty, local tables to each workspace. Existing originals stay in place. Neither table participates in sync or portable backup.

- `image_previews` stores resized images by content hash and target width (160, 480 or 960 pixels). A larger saved size can serve a smaller view. A smaller preview can remain visible offline when the full file is missing. Trash, deletion and replacement invalidate previews. The app checks file identity, media type, version and expiry again on read.
- `file_cache_access` records recent use of replaceable Cloud originals at most once per day. Reading an image leaves its Blob row and original retention deadline intact.

Each workspace can store up to 256 previews, with a maximum of 1 MiB per entry and 16 MiB in total. The effective limits also respect the maximum cached file size, one eighth of the configured cache budget and the retention period. Cloud previews require verified settings before writing. A new local file can reclaim space from these previews. See [Cloud storage](/documentation/cloud/storage-layer) for original-file limits and protection rules.

Use `imagePreview` only for display. Downloads, exports, copies and model input use original bytes. Unsupported and animated images can still require an original to render.

## Data structures

| Field            | Description                                                     |
| ---------------- | --------------------------------------------------------------- |
| `hash`           | SHA-256 hash (`sha256:` prefix) used as primary key for both metadata and blob tables; legacy MD5 hashes remain readable. |
| `name`           | Display name supplied by uploader.                              |
| `mime_type`      | MIME type (defaults to `application/octet-stream`).             |
| `kind`           | `'image'`, `'pdf'`, or generic `'file'`; only verified PNG/JPEG/WebP/GIF bytes use image processing. |
| `size_bytes`     | Blob size in bytes; enforced against a default 20 MB cap.       |
| `width`/`height` | Optional image dimensions extracted via object URL.             |
| `ref_count`      | Derived local ownership count; canonical retained rows govern deletion. |
| `deleted`        | Soft delete flag set by `softDeleteFile`/`softDeleteMany`.      |

Local-only intake defaults to 20 MiB via `or3.limits.maxFileSizeBytes`, with a 50 MiB absolute ceiling. Cloud limits, reusable cache size, and retention are adjustable in the admin dashboard; see [storage settings](/documentation/cloud/storage-layer#browser-cache-and-upload-settings). Large selected Cloud files upload before publication without IndexedDB staging. Existing local-only and unclassified legacy originals never expire automatically.

---

## API surface

| Function                           | Description                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `createOrRefFile(file, name)`      | Dedupes by hash, increments ref count, stores blob + metadata, runs before/after hooks. |
| `getFileMeta(hash)`                | Loads metadata and applies output filters.                                              |
| `getFileBlob(hash, db?, options?)` | Returns the stored `Blob` and attempts a download on a cache miss. Set `localOnly` in the options to skip the download. |
| `ensureFileBlob(hash)`             | Ensures a blob exists locally, downloading through the storage transfer queue (client only). |
| `softDeleteFile(hash)`             | Marks a single file as deleted.                                                         |
| `softDeleteMany(hashes)`           | Batch soft delete inside a transaction.                                                 |
| `restoreMany(hashes)`              | Clears `deleted` flag for multiple files.                                               |
| `hardDeleteMany(hashes)`           | Removes metadata and blob entries entirely.                                             |
| `derefFile(hash)`                  | Decrements ref count (never below zero).                                                |
| `changeRefCount(hash, delta)`      | Internal helper exported for testing/hooks (invokes `db.files.refchange`).              |
| `changeFileRefRows(hash, delta, db)` | Hook-free reference update within an existing captured write transaction; returns the updated row and notification payload. |
| `notifyFileRefChanges(changes)` | Delivers reference notifications after the outer commit; reports notification failures without failing durable writes. |
| `fileDeleteError(message, cause?)` | Convenience error factory with tags for delete flows.                                   |

---

## Hooks

-   `db.files.create:filter:input` and `db.files.create:action:(before|after)`
-   `db.files.get:filter:output`
-   `db.files.refchange:action:after`
-   `db.files.delete:action:(soft|hard):(before|after)`
-   `db.files.restore:action:(before|after)`

These make it easy to inject custom validation, analytics, or audit trails around file lifecycle events.

Atomic project source saves and project deletion use `changeFileRefRows()` and
emit the returned reference notifications only after the outer transaction
commits. A rolled-back operation emits none. Notification failures are reported
without undoing or misreporting committed source ownership. The row helper
requires an existing read/write transaction in the supplied database; it does
not create a transaction or emit hooks itself. Catalog, prepared post batch and
message attachment callers use this same boundary. `changeRefCount` owns a
standalone transaction and delivers its notification afterward. File creation
also prepares hooks before writing metadata/blob rows and notifies after commit.
If creation loses its originating workspace or intake owner after commit, it
releases the provisional reference before rejecting; the stored bytes remain.

Delete and restore callbacks also run outside the write transaction. The write
rechecks the workspace generation and observed metadata before changing rows;
deletion also rechecks retained references. A concurrent metadata change rejects the operation rather
than overwriting it. After-hook failures are logged without undoing a committed
operation or reporting it as a failed write.

---

## Implementation notes

1. **Perf markers** — In dev mode the module records `performance.measure` spans for create/ref operations.
2. **File classification** — Missing MIME uses `application/octet-stream`; unknown, active, or signature-mismatched content is stored as generic `file`. Only verified PNG/JPEG/WebP/GIF bytes use the image dimension decoder. PDF handling remains MIME based.
3. **Transactions** — Critical write operations run inside Dexie transactions covering both metadata and blob tables to keep state consistent. Deduplication is rechecked inside the write transaction so concurrent identical uploads increment one canonical metadata row instead of overwriting its reference count.
4. **Transfer queue** — New files without a remote storage id are enqueued for upload; `ensureFileBlob` downloads missing blobs through the storage transfer queue when it is available.

---

## Usage tips

-   Use [message-file helpers](/documentation/database/message-files) to remove a reference. They decrement counts themselves; do not call `derefFile` again afterward.
-   `ref_count` is local derived reference state and can include catalog and project ownership as well as message edges. Use the owning helpers so duplicate or hook-pruned attachments are reconciled automatically.
-   Hook into `db.files.create:filter:input` to enforce custom size caps or rename files.
-   Local soft/hard deletion refuses hashes retained by live messages, posts, catalog entries, or revisions, including logically trashed items. It rechecks canonical edges inside the write transaction after before-delete hooks. A zero `ref_count` is insufficient authority to delete bytes.
-   Unsaved document drafts protect the images needed for recovery. A title-only edit keeps the images in its original body until the edit is resolved or the body changes.

## Catalog ownership

`app/db/workspace-files.ts` uses existing `posts`, `file_meta`, and transfer
storage. One `or3:file` post has a deterministic hash-derived identity, an
independent user title, one original `file_hashes` entry, and a bounded text
excerpt. `meta['or3.workspace-item']` contains versioned logical Trash and text
coverage; updates preserve unrelated metadata. Native documents without this
namespace remain visible. Unsupported namespaced states are hidden and refused
by mutation helpers.

Catalog intake, rename, Trash, Restore, text enablement, and permanent removal
require a captured workspace operation. Writes compare observed revisions
inside their transactions. Intake uses the existing attachment policy hook and
blob persistence. Catalog ownership survives removal of an originating message.
Item removal tombstones the post, releases its ownership edge, and never
directly deletes shared bytes or unrelated checkpoints.

Catalog mutations emit `workspace.files:filter:policy`, `workspace.files:action:before`, and `workspace.files:action:after` with typed operation and workspace metadata. Async pre-commit callbacks run outside transactions; the write rechecks the observed row and workspace access. Repeated catalog intake emits no additional lifecycle event. The generic `db.posts.upsert:action:after` notification remains available. Installable trusted-host packages use the [scoped SDK catalog and file-menu APIs](/documentation/plugins/plugin-sdk#saved-files).

Sync requests carry `workspaceItemCapability: 'v1'`. The canonical provider
must reject old-writer omission against incoming **and stored** posts/projects
before mutation. Old readers receive an explicit update boundary for affected
pages. SQLite native support and Convex template/provider updates are separate
publication dependencies; D1 does not advertise transactional workspace-item
admission. Cloud Files is enabled only when the authenticated session reports the provider capability; unsupported providers keep it unavailable.
