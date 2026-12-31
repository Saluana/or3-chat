# Back up and restore a workspace

Open **Dashboard → Workspaces → Backup & Restore**. On a browser-only site, this page is available without signing in when the backup feature is enabled. Cloud exports include canonical workspace records and original files from server storage, including files absent from this browser. Local-only builds export their on-device database. Neither format is an operator deployment backup.

If you dismiss the save picker, OR3 cancels the export. Once you choose a destination, Backup & Restore reports an error if the browser cannot open, write, or finish saving the file. Discard any incomplete file and try again.

## Protect local data

On supported browsers, choose **Browser storage → Request protection** in Backup & Restore. Your browser decides whether to grant persistent storage for this site. The page shows the decision and, when available, estimated space used by all workspaces on this site. Selecting a file never prompts for this permission.

Protection can help keep unsynced changes and local originals when the device runs low on space. You can still clear site data, and OR3 can still remove replaceable previews and synced copies. Keep a separate backup. Exports omit generated thumbnails and cache access times.

## Cloud backup and restore

The active workspace’s owner role is required to export a Cloud archive. This limits bulk export of retained files, including Trash, to workspace owners.

Background-generated messages without an explicit ordering key export using their snapshot revision's hybrid logical clock, matching normal sync. Existing ordering keys are preserved.

Cloud exports stream a `.or3cloud` archive directly to disk with bounded buffers. SQLite and Convex archive snapshots include retained Trash metadata and originals; ordinary sync still sends tombstones. Updated providers are required: export refuses an ordinary snapshot fallback that could omit Trash, and fails closed (`409` / `UNAVAILABLE_RECORDS`) if any snapshot page reports unavailable records. The server captures a consistent metadata snapshot, then streams binary originals with per-file hashes and an archive checksum. Browser caches, upload queues, sync cursors, tombstones, and known device-only credentials are excluded. Backup waits up to 30 seconds for local sync and uploads; unfinished work, missing originals, invalid references, or checksum failures prevent success. Finish outstanding work and retry. If a file has incomplete or incompatible Cloud storage metadata, an administrator must inspect the file and verify its original before repairing it; retained Trash files are included. Keep local originals and discard incomplete downloads.

A slow download can take more than two minutes per file. The server allows two minutes to open each original and two minutes to receive the next chunk from storage. Time spent waiting for your browser to accept more data does not count toward that limit.

Select a `.or3cloud` file to restore. Validation checks the complete archive—including wire-envelope size bounds—before creating anything, and binds restore requests to the active account. Restore uploads originals directly from the selected backup File and writes records through the existing authorized sync API with revisions newer than destination upload commits and new storage identities. Trash metadata is restored before an explicit soft-delete; original bytes stay in storage. Every restore write must be applied before success is reported. The destination is a **new workspace**; the source is never replaced. The new owner’s upload setting is raised if necessary to fit verified originals, within the supported 1 GiB ceiling. Other settings use the destination defaults. Rate limits defer the restore; leave the page open.

Restore binds its destination snapshot pages and writes to one server history incarnation. If server recovery changes that history during restore, the restore fails explicitly; it does not continue writing into the replacement history.

On failure, the backup and source remain intact, and the destination retains an **incomplete** label. Retry into another fresh workspace after fixing the reported problem. Interrupted direct uploads require selecting the saved source again. Local JSON/JSONL imports and in-place replacement are disabled on Cloud because they cannot replace canonical server state safely.

After success, reload and check representative conversations, documents, and attachments. Keep the archive until recovery is verified. Files are unencrypted; protect the archive as private workspace data.

The 2 GiB recovery journey is qualified with SQLite sync and filesystem storage. Convex archives are also qualified against a disposable backend with retained Trash originals and an unfinished upload. Convex uses a server-only backup snapshot and exact original read; ordinary downloads continue to refuse Trash. Install the matching provider artifact and deploy its updated schema, sync, storage and snapshot templates together. Older providers/backends fail closed. Missing or replaced originals prevent a complete archive; backup reads never remove source files or upload intents.

## Local-only export

Choose **Export** on the Export workspace row, pick the destination when prompted, and wait for completion. The current export is a JSONL stream containing database metadata and table records. The browser uses a save picker when supported and a streaming-download fallback otherwise.

Export checks that the streamed records match one consistent local snapshot
before completing the file. If chat or sync activity changes those records,
wait for that activity to finish and export again. A failed or cancelled export
can leave an incomplete download in browsers that cannot retract written bytes;
discard that download and retry.

An export stays bound to the workspace selected when you chose **Export**, including while hooks, the save picker, or the streaming fallback are loading. Switching workspaces during that wait does not retarget the export.

Local export splits groups of large documents and messages into smaller records
so they can be read back. If a single record exceeds 128 Mi characters, export
stops. Keep your workspace until you have verified a complete backup.

Local backups support original files up to 50 MiB each. Export stops if it
finds a larger original and identifies the affected file. Use a Cloud backup
if available. To retry a local export, keep the original separately before
removing it from the workspace.

On a Cloud installation, a local recovery export can preserve this browser's
records and locally available originals even when failed sync writes prevent a
complete Cloud backup. It does not wait for sync or download remote-only files.
This `.or3.jsonl` snapshot is for local recovery, not a complete `.or3cloud`
archive; keep the original workspace and server data until recovery is verified.

Keep the downloaded file in a safe place. Local JSONL exports exclude raw sync transport tables and device-only credentials (including plugin keys in `sync.kv:blocklist`), and scope private drafts and notifications to the exporting account. Backups still contain private conversations, document content, files, and non-secret workspace preferences; they are not encrypted by this export flow. Successful download proves that an export was produced, not that it has been restored successfully on another installation.

## Local-only import

Choose a backup file; the page validates it and shows its size, table count, and row count. Import mode choices appear only after a file validates. The importer recognizes stream backups and supported older Dexie backup files. Use the same or a newer compatible application schema; backups from a newer database version can be rejected.

Choosing a new backup or clearing the selected file resets the import mode to **Append & merge** with **Overwrite conflicts** off. Choose **Replace workspace** or enable overwriting only for the file you intend to import. Retrying the same selection keeps your choices.

Choose the destination workspace before importing and keep it selected for the operation. Import captures the selected destination, mode, and overwrite setting when it starts. Later control changes cannot turn Append into Replace. If you change account or workspace before a local import commits, its changes roll back. The backup workflow uses the captured browser database. A backup's filename does not authorize or select a Cloud workspace.

| Mode | Effect |
| --- | --- |
| Replace workspace | Clears current tables and restores backup records. Export current data first. |
| Append & merge | Adds backup records without clearing current tables. Conflicting records depend on the overwrite option. |
| Overwrite conflicts | Allows append mode to replace conflicting values; this is not a field-by-field merge. |

When a local JSONL or supported older Dexie backup contains a prompt with a blank title, restore names it **Untitled Prompt** and keeps its content and Trash status. Other posts still require a nonblank title.

Streaming replace validates that every current portable table is declared before clearing data, validates every row against its schema, preserves local-only device credentials, and suppresses sync outbox capture during local restore. Duplicate source primary keys, including file hashes across separate batches, are rejected inside the import transaction; all changes roll back. The overwrite option only permits a source record to replace a destination record, not duplicate source identities. Its import transaction rolls back when the stream is truncated, has unknown record types, lacks a terminal marker, or contains trailing records. Supported older Dexie archives validate all decoded rows and blob hashes before clearing existing data in Replace mode. Do not generalize those guarantees to every historical format or invent a recovery policy from a partial backup; inspect the actual error and format.

If an original fails its file hash check during local export, OR3 stops before completing the backup. Keep the workspace and recover the affected original from a known good copy before trying again.

If a recognized file hash fails verification during JSONL restore, the import rolls back and keeps the previous original. After completion, reopen representative chats and documents and check attachments. Local restore accepts files up to 50 MiB each. A failed streaming restore rolls back the transaction, including Replace clears. Existing oversized local originals are preserved until the user explicitly replaces data. Local archives are not complete Cloud recovery copies.

## Integrate backup controls in source UI

Use `useWorkspaceBackup` from `~/composables/core/useWorkspaceBackup` during client component setup. Its existing dashboard caller is `app/components/dashboard/workspace/WorkspaceBackupApp.vue`.

The workflow is export, or peek metadata → user chooses mode/overwrite → import. Its state contains progress, currentStep, error, and format/metadata. The default local import mode is **append**, so never immediately import after a file is selected without presenting that choice.

`exportWorkspace({ localOnly: true })` explicitly exports the captured browser
database and local originals through the existing streaming path. It bypasses
canonical Cloud export and its sync wait while retaining account/workspace
identity checks on Cloud installations. Calling `exportWorkspace()` without
options keeps the normal Cloud or local behavior.

Methods can report failure through `state.error`/`currentStep` rather than rejecting. A resolved promise alone does not prove success. Completion listeners run in registration priority order. A pending or failing listener leaves the finished backup marked successful and the controls available. A committed restore still emits `workspace:reloaded`. The local stream codec lives in `app/utils/workspace-backup-stream.ts`; the Cloud framing and validation live in `shared/storage/workspace-archive.ts`. Cloud methods select the safe fresh-workspace flow automatically.

See [database safety](/documentation/database/safe-changes) and [Cloud recovery](/documentation/cloud/deployment-operations) for their distinct boundaries.
