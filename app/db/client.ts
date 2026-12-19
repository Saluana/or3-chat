/**
 * @module app/db/client
 *
 * Purpose:
 * Workspace-scoped Dexie database setup and accessors for local persistence.
 *
 * Responsibilities:
 * - Define the IndexedDB schema and migrations
 * - Provide workspace-aware DB instances with LRU caching
 * - Expose helpers to switch or inspect the active DB
 *
 * Non-responsibilities:
 * - Data validation or business logic for specific entities
 * - Remote sync orchestration
 */
import Dexie, { type Table, type Transaction } from 'dexie';
import { shallowRef } from 'vue';
import { readInterruption, SHORT_RETRY_DELAYS_MS } from '~/utils/db/connection';
import { isBrowser } from '~/utils/env';
import { installHistoryRevisionTracking } from '~/utils/chat/history-revisions';
import { installFileCacheInvalidation } from './file-cache-invalidation';
import type { NativeRecoveryCheckpoint } from '~/utils/chat/native-recovery';
import type { PersistedWorkspaceTabDraft } from '~/components/chat/chat-input/types';
import { LRUCache } from 'lru-cache';
import type {
    Attachment,
    Kv,
    Message,
    Project,
    Thread,
    FileMeta,
    Post,
    Notification,
} from './schema';
import type { PendingOp, Tombstone, SyncState, SyncRun, SnapshotItem } from '~~/shared/sync/types';
import type { FileTransfer } from '~~/shared/storage/types';
import { cleanupCursorManager } from '~/core/sync/cursor-manager';
import { cleanupHookBridge, getHookBridge, SYNCED_TABLES } from '~/core/sync/hook-bridge';
import { cleanupSubscriptionManagersByWorkspace } from '~/core/sync/subscription-registry';
import { cleanupSyncCircuitBreakers } from '~~/shared/sync/circuit-breaker';
import {
    applyDocumentReferenceKey,
    applyExplorerItemKey,
    applyGalleryState,
    applyReadyAt,
    computeProjectChatIds,
    installDerivedIndexHooks,
} from './derived-indexes';

/** Recoverable open/upgrade state; explicit retry never clears workspace data. */
type DatabaseRecoveryPhase = 'upgrading' | 'blocked' | 'failed';
export const databaseRecovery = shallowRef<{ db: Or3DB; phase: DatabaseRecoveryPhase } | null>(null);
const databaseRecoveries = new Map<Or3DB, DatabaseRecoveryPhase>();
function updateDatabaseRecovery(db: Or3DB, phase: DatabaseRecoveryPhase | null): void {
    if (phase) databaseRecoveries.set(db, phase);
    else databaseRecoveries.delete(db);
    const next = databaseRecoveries.entries().next().value;
    databaseRecovery.value = next ? { db: next[0], phase: next[1] } : null;
}

// Fixed once at activation, never per server-history reset. Blob bytes are renamed in place.
const STORE_PREFIX = 'current_';
/** Backup/entity names stay logical; only native object-store names change. */
export const logicalStoreName = (name: string): string => name.startsWith(STORE_PREFIX) ? name.slice(STORE_PREFIX.length) : name;
export const physicalStoreName = (name: string): string => name.startsWith(STORE_PREFIX)
    ? name : `${STORE_PREFIX}${name}`;

/** Explicit recovery only. These stores are never normal Or3DB accessors. */
const LEGACY_INSPECTION_STORES = new Set(['threads', 'messages', 'projects', 'posts', 'kv', 'file_meta',
    'notifications', 'pending_ops', 'tombstones', 'file_transfers', 'workspace_tab_drafts', 'workspace_draft_versions', 'sync_quarantine', 'file_blobs']);

/** Reads an existing native store without opening/upgrading or exposing writable aliases. */
export async function inspectLegacyStore(db: Or3DB, store: string,
    options: { after?: IDBValidKey; key?: IDBValidKey; limit?: number } = {}) {
    if (!LEGACY_INSPECTION_STORES.has(store)) throw new Error('Unsupported legacy evidence store.');
    // Independent native connection: an old tab may have closed the Dexie handle.
    // Omitting a version never upgrades; abort creation if the DB disappeared.
    const native = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(db.name);
        request.onupgradeneeded = () => request.transaction?.abort();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        const rows: { key: IDBValidKey; value: Record<string, unknown> }[] = [];
        const limit = Math.max(1, Math.min(100, options.limit ?? 100));
        if (native.objectStoreNames.contains(store)) {
            await new Promise<void>((resolve, reject) => {
                const tx = native.transaction([store], 'readonly');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error ?? new Error('Legacy evidence read aborted.'));
                tx.onerror = () => reject(tx.error);
                const range = options.key !== undefined ? IDBKeyRange.only(options.key)
                    : options.after !== undefined ? IDBKeyRange.lowerBound(options.after, true) : undefined;
                const request = tx.objectStore(store).openCursor(range);
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    rows.push({ key: cursor.primaryKey, value: cursor.value as Record<string, unknown> });
                    if (rows.length < limit) cursor.continue();
                };
            });
        }
        return { database: db.name, schemaVersion: native.version, store, rows,
            nextAfter: rows.length === limit ? rows[rows.length - 1]!.key : null };
    } finally { native.close(); }
}

/** Maximum number of workspace DBs to keep open (prevents IndexedDB connection exhaustion) */
const MAX_CACHED_WORKSPACE_DBS = 10;
/** TTL for inactive workspace DBs in ms (5 minutes) */
const WORKSPACE_DB_TTL_MS = 5 * 60 * 1000;

/**
 * Purpose:
 * Local storage shape for binary blobs in IndexedDB.
 *
 * Behavior:
 * Stores the file hash as the primary key with the binary Blob payload.
 *
 * Constraints:
 * - Only used locally, not part of sync payloads.
 *
 * Non-Goals:
 * - Does not store metadata or reference counts.
 */
export interface FileBlobRow {
    hash: string; // primary key
    blob: Blob; // actual binary Blob
    // Absent on originals/legacy rows: these must never be automatically evicted.
    cache_accessed_at?: number;
    cache_workspace_id?: string;
    cache_provider_id?: string;
    cache_storage_id?: string;
    cache_bytes?: number;
}

/** Incoming snapshot uncertainty, staged with the page chain before replacement. */
export type StagedUnavailableRecord = import('~~/shared/sync/types').SnapshotUnavailableRecord & {
    kind: 'unavailable';
    record?: unknown;
};

/** Temporary snapshot rows; never part of the synchronized data model. */
export interface SnapshotStageRow {
    id: string;
    generation: string;
    sequence: number;
    /** Null only for the active-generation sentinel at sequence -1. */
    item: SnapshotItem | StagedUnavailableRecord | null;
}

/** Corrupt outbox operation set aside with its diagnostics; local-only, never synchronized. */
export interface SyncQuarantineRow {
    /** The original outbox row id, so quarantining the same row twice is idempotent. */
    id: string;
    tableName: string;
    pk: string;
    status: 'quarantined' | 'repaired' | 'discarded';
    source: 'snapshot_apply' | 'manual' | 'incoming_pull' | 'incoming_snapshot';
    /** Absent on legacy outgoing entries. Incoming entries never reconstruct ops. */
    variant?: 'incoming' | 'history_reset' | 'stored_record';
    sourceIncarnation?: string;
    scope?: import('~~/shared/sync/types').SyncScope;
    accountId?: string;
    /** Mixed owners on a shared key. Retain for local repair, never expose by guessing. */
    ownerUnverified?: true;
    evidenceRef?: string;
    pendingIntent?: PendingOp[];
    /** The operation exactly as found. */
    op: unknown;
    diagnostics: string[];
    /** Rejected push winner, retained for explicit recovery/export. */
    serverWinner?: unknown;
    /** Local content captured at quarantine time, so export never depends on the live row. */
    localRow?: unknown;
    localTombstone?: unknown;
    quarantinedAt: number;
    resolvedAt?: number;
    resolution?: string;
    /** Outbox row created by a successful reconstruction. */
    repairedOpId?: string;
}

/** Unsent composer draft. The database is per workspace; `account_key` separates accounts within it. */
export interface WorkspaceTabDraftRow {
    id: string;
    account_key: string;
    tab_id: string;
    updated_at: number;
    draft: PersistedWorkspaceTabDraft;
}

/** Local recovery head per page writer; null is a deliberate discard. */
export interface WorkspaceDraftVersionRow {
    id: string;
    account_key: string;
    tab_id: string;
    writer_id: string;
    sequence: number;
    updated_at: number;
    kind: 'version' | 'state' | 'retired';
    draft: PersistedWorkspaceTabDraft | null;
}

/** Local-only metadata. Updating recency must never rewrite the Blob. */
export interface FileCacheAccessRow {
    hash: string;
    last_used_at: number;
}

export interface ImagePreviewRow {
    hash: string;
    width: number;
    version: number;
    source_type: string;
    source_bytes: number;
    source_created_at: number;
    source_storage_id?: string;
    source_provider_id?: string;
    created_at: number;
    expires_at: number;
    bytes: number;
    blob: Blob;
}

// Dexie database versioning & schema
/**
 * Purpose:
 * Dexie database class for OR3 local persistence.
 *
 * Behavior:
 * Defines schema versions, migrations, and table typings for the app data.
 *
 * Constraints:
 * - Must maintain backward-compatible versioning for existing local DBs.
 *
 * Non-Goals:
 * - Does not enforce business rules beyond schema definitions.
 */
export class Or3DB extends Dexie {
    private retired = false;
    private detached = false;
    private capturedWorkspace = false;
    get requiresCapture() { return this.capturedWorkspace; }
    get isRetired() { return this.retired; }
    get upgradeFailed() { return databaseRecoveries.get(this) === 'failed'; }

    retire(): void {
        this.retired = true;
        updateDatabaseRecovery(this, null);
        this.close();
    }

    markCaptureInstalled(): void { this.capturedWorkspace = true; }
    detachWorkspace(): void { this.detached = this.capturedWorkspace; }
    resumeWorkspace(): void {
        if (this.detached) getHookBridge(this).start();
        this.detached = false;
    }

    /** Connection origin; local callbacks must refresh views after replacement. */
    syncHistoryAtOpen?: string | null;
    projects!: Table<Project, string>;
    threads!: Table<Thread, string>;
    messages!: Table<Message, string>;
    kv!: Table<Kv, string>;
    attachments!: Table<Attachment, string>;
    file_meta!: Table<FileMeta, string>; // hash as primary key
    file_blobs!: Table<FileBlobRow, string>; // hash as primary key -> Blob
    file_cache_access!: Table<FileCacheAccessRow, string>;
    image_previews!: Table<ImagePreviewRow, [string, number]>;
    posts!: Table<Post, string>;
    file_transfers!: Table<FileTransfer, string>;
    notifications!: Table<Notification, string>;
    chat_request_recoveries!: Table<NativeRecoveryCheckpoint, string>;

    // Sync tables (added in v7)
    pending_ops!: Table<PendingOp, string>;
    tombstones!: Table<Tombstone, string>;
    sync_state!: Table<SyncState, string>;
    sync_runs!: Table<SyncRun, string>;
    snapshot_staging!: Table<SnapshotStageRow, string>;
    sync_quarantine!: Table<SyncQuarantineRow, string>;
    workspace_tab_drafts!: Table<WorkspaceTabDraftRow, string>;
    workspace_draft_versions!: Table<WorkspaceDraftVersionRow, string>;

    constructor(name = 'or3-db') {
        super(name);
        // Simplified schema: collapse historical migrations into a single
        // version to avoid full-table upgrade passes (which previously
        // loaded entire tables into memory via toArray()). Since there are
        // no external users / all data already upgraded, we can safely
        // define only the latest structure.
        // NOTE: Keep version number at 6 so existing local DBs at v6 open
        // without triggering a downgrade. Future schema changes should bump.
        this.version(6).stores({
            projects: 'id, name, clock, created_at, updated_at',
            threads:
                'id, project_id, [project_id+updated_at], parent_thread_id, [parent_thread_id+anchor_index], status, pinned, deleted, last_message_at, clock, created_at, updated_at',
            messages:
                'id, [thread_id+index], thread_id, index, role, deleted, stream_id, clock, created_at, updated_at, data.type, [data.type+data.executionState]',
            kv: 'id, &name, clock, created_at, updated_at',
            attachments: 'id, type, name, clock, created_at, updated_at',
            file_meta:
                'hash, [kind+deleted], mime_type, clock, created_at, updated_at',
            file_blobs: 'hash',
            posts: 'id, title, postType, deleted, created_at, updated_at',
        });

        // Version 7: Add sync tables and order_key for deterministic message ordering
        this.version(7)
            .stores({
                // Add order_key to messages index for deterministic ordering
                messages:
                    'id, [thread_id+index+order_key], [thread_id+index], thread_id, index, role, deleted, stream_id, clock, created_at, updated_at, data.type, [data.type+data.executionState]',

                // Sync outbox - pending operations waiting to be pushed
                pending_ops: 'id, tableName, status, createdAt, [tableName+pk]',

                // Tombstones - track deleted records to prevent resurrection
                tombstones: 'id, [tableName+pk], deletedAt',

                // Sync state - persisted cursor and device info
                sync_state: 'id',

                // Sync runs - telemetry for debugging
                sync_runs: 'id, startedAt, status',
            })
            .upgrade((tx) => {
                // Migrate existing messages to have order_key
                // Use hlc-like timestamp for existing messages
                return tx
                    .table('messages')
                    .toCollection()
                    .modify((msg) => {
                        if (!msg.order_key) {
                            // Generate order_key from created_at for existing messages
                            // Format: timestamp:random for uniqueness
                            msg.order_key = `${msg.created_at}:${msg.id.slice(0, 8)}`;
                        }
                    });
            });

        // Version 8: Add file transfer queue table (local-only transfer state)
        this.version(8).stores({
            file_transfers:
                'id, hash, direction, state, workspace_id, created_at, updated_at, [hash+direction], [state+created_at]',
        });

        // Version 9: Consolidated schema to ensure sync tables exist in all DBs
        this.version(9).stores({
            projects: 'id, name, clock, created_at, updated_at',
            threads:
                'id, project_id, [project_id+updated_at], parent_thread_id, [parent_thread_id+anchor_index], status, pinned, deleted, last_message_at, clock, created_at, updated_at',
            messages:
                'id, [thread_id+index+order_key], [thread_id+index], thread_id, index, role, deleted, stream_id, clock, created_at, updated_at, data.type, [data.type+data.executionState]',
            kv: 'id, &name, clock, created_at, updated_at',
            attachments: 'id, type, name, clock, created_at, updated_at',
            file_meta:
                'hash, [kind+deleted], mime_type, clock, created_at, updated_at',
            file_blobs: 'hash',
            posts: 'id, title, postType, deleted, created_at, updated_at',
            pending_ops: 'id, tableName, status, createdAt, [tableName+pk]',
            tombstones: 'id, [tableName+pk], deletedAt',
            sync_state: 'id',
            sync_runs: 'id, startedAt, status',
            file_transfers:
                'id, hash, direction, state, workspace_id, created_at, updated_at, [hash+direction], [state+created_at]',
        });

        // Version 10: Add compound index for efficient workspace-scoped queue queries
        this.version(10).stores({
            file_transfers:
                'id, hash, direction, state, workspace_id, created_at, updated_at, [hash+direction], [state+created_at], [state+workspace_id]',
        });

        // Version 11: Add ordered compound index for queued transfer scans
        this.version(11).stores({
            file_transfers:
                'id, hash, direction, state, workspace_id, created_at, updated_at, [hash+direction], [state+created_at], [state+workspace_id], [state+workspace_id+created_at]',
        });

        // Version 12: Add notifications table
        this.version(12).stores({
            notifications:
                '&id, user_id, [user_id+read_at], [user_id+created_at], [user_id+thread_id], type, deleted, clock, created_at, updated_at',
        });

        // Version 13: durable transfer leases and persisted retry scheduling.
        this.version(13)
            .stores({
                file_transfers:
                    'id, hash, direction, state, workspace_id, created_at, updated_at, retry_at, lease_owner, lease_expires_at, [hash+direction], [state+created_at], [state+workspace_id], [state+workspace_id+created_at], [state+lease_expires_at], [state+workspace_id+lease_expires_at], [state+workspace_id+retry_at]',
            })
            .upgrade((tx) => tx.table<FileTransfer, string>('file_transfers')
                .toCollection()
                .modify((transfer) => {
                    if (!Number.isSafeInteger(transfer.attempts) || transfer.attempts < 0) {
                        transfer.attempts = 0;
                    }
                    if (!Number.isSafeInteger(transfer.retry_at) || (transfer.retry_at ?? 0) < 0) {
                        transfer.retry_at = 0;
                    }
                    if (transfer.state === 'running') {
                        if (!Number.isSafeInteger(transfer.lease_expires_at)) {
                            transfer.lease_expires_at = 0;
                        }
                        if (typeof transfer.lease_owner !== 'string') {
                            transfer.lease_owner = '';
                        }
                    }
                }));

        // Version 14: Efficient lookup for internal document revision manifests
        // and chunks stored in the already-synced posts table.
        this.version(14).stores({
            posts: 'id, title, postType, [postType+title], deleted, created_at, updated_at',
        });

        // Version 15: Repair rows installed by snapshot-v1 before snapshot
        // payloads were normalized. Those rows stored the wire field
        // `post_type`, so Dexie's `postType` indexes could not see documents,
        // prompts, or internal document revisions on fresh devices.
        this.version(15)
            .stores({
                posts: 'id, title, postType, [postType+title], deleted, created_at, updated_at',
            })
            .upgrade((tx) =>
                tx.table('posts')
                    .toCollection()
                    .modify((post: Record<string, unknown>) => {
                        if (
                            typeof post.postType !== 'string' &&
                            typeof post.post_type === 'string'
                        ) {
                            post.postType = post.post_type;
                        }
                        delete post.post_type;
                    })
            );

        // Version 16: Sparse local indexes for image-library browsing and
        // reference-only document reads. Derived fields are local-only and
        // maintained at the Dexie write boundary (see derived-indexes.ts).
        this.version(16)
            .stores({
                posts:
                    'id, title, postType, [postType+title], document_reference_key, deleted, created_at, updated_at',
                file_meta:
                    'hash, [kind+deleted], mime_type, clock, created_at, updated_at, gallery_state, [gallery_state+created_at+hash], [gallery_state+size_bytes+hash], [gallery_state+name+mime_type+created_at+size_bytes+hash]',
            })
            .upgrade(async (tx) => {
                await tx
                    .table('posts')
                    .where('postType')
                    .equals('doc')
                    .modify((post: Record<string, unknown>) => {
                        applyDocumentReferenceKey(post);
                    });
                await tx
                    .table('file_meta')
                    .toCollection()
                    .modify((meta: Record<string, unknown>) => {
                        applyGalleryState(meta);
                    });
            });

        // Version 17: Due-time scheduling projection for the outbox.
        // `pending_ops.readyAt` mirrors `nextAttemptAt ?? 0` so status-scoped
        // due ranges can be served by `[status+readyAt+createdAt+id]` without
        // materializing deferred work. The field is local-only and maintained
        // at the Dexie write boundary (see derived-indexes.ts).
        this.version(17)
            .stores({
                pending_ops:
                    'id, tableName, status, createdAt, [tableName+pk], [status+readyAt+createdAt+id]',
            })
            .upgrade((tx) =>
                tx
                    .table('pending_ops')
                    .toCollection()
                    .modify((op: Record<string, unknown>) => {
                        applyReadyAt(op);
                    })
            );

        // Version 18: Persist bounded snapshot pages until one transaction can
        // install the validated chain and its cursor together. Interrupted
        // attempts are discarded on the next snapshot start.
        this.version(18).stores({
            snapshot_staging: 'id, generation, [generation+sequence]',
        });

        // Version 19: Keep only the indexes queried by the outbox scheduler
        // and status views. The old tableName/createdAt/table+pk indexes have
        // no readers but add work to every capture, coalesce, and deletion.
        // Dexie drops the indexes without rewriting or deleting queued rows.
        this.version(19).stores({
            pending_ops: 'id, status, [status+readyAt+createdAt+id]',
        });

        // Version 20: Snapshot pages are read through the compound sequence
        // index; the generation-only index has no reader. Preserve staged rows
        // and the active-generation sentinel while dropping its write overhead.
        this.version(20).stores({
            snapshot_staging: 'id, [generation+sequence]',
        });

        // Version 21: Files queries only its visible posts/file metadata when
        // showing cloud state. Preserve queued rows and scheduler indexes.
        this.version(21).stores({
            pending_ops: 'id, status, [status+readyAt+createdAt+id], [tableName+pk]',
        });

        // Lineage lookup without rewriting legacy rows or capturing startup operations.
        this.version(22).stores({
            threads: 'id, project_id, [project_id+updated_at], parent_thread_id, [parent_thread_id+anchor_index], root_thread_id, [root_thread_id+updated_at+id], status, pinned, deleted, last_message_at, clock, created_at, updated_at',
        });

        // Exact canonical keyset paging, including ties between message keys.
        // IndexedDB builds the index without rewriting rows or enqueueing sync.
        this.version(23).stores({
            messages: 'id, [thread_id+index+order_key+id], [thread_id+index+order_key], [thread_id+index], thread_id, index, role, deleted, stream_id, clock, created_at, updated_at, data.type, [data.type+data.executionState]',
        });

        // Family metadata pages use the same deterministic activity ordering
        // as rendered rows. Existing indexes remain available to old readers.
        this.version(24).stores({
            threads: 'id, project_id, [project_id+updated_at], parent_thread_id, [parent_thread_id+anchor_index], [parent_thread_id+anchor_message_id+created_at+id], root_thread_id, [root_thread_id+updated_at+id], [root_thread_id+updated_at+created_at+id], [root_thread_id+branch_mode+created_at+id], [updated_at+created_at+id], status, pinned, deleted, last_message_at, clock, created_at, updated_at',
            posts: 'id, title, postType, [postType+title], document_reference_key, deleted, created_at, updated_at, [updated_at+created_at+id]',
        });

        // Final payload recovery is local-only; never enters the sync table list.
        this.version(25).stores({ chat_request_recoveries: 'thread_id',
            // Compaction development databases already at v24 also need the Files index.
            pending_ops: 'id, status, [status+readyAt+createdAt+id], [tableName+pk]',
        });

        this.version(26).stores({
            projects: 'id, name, clock, created_at, updated_at, *chat_ids',
        }).upgrade(tx => tx.table('projects').toCollection().modify(row => {
            row.chat_ids = computeProjectChatIds(row);
        }));

        // Local-only recovery state: corrupt outbox operations set aside for
        // repair/export, and unsent composer drafts. Neither is synchronized.
        this.version(27).stores({
            sync_quarantine: 'id, status, [tableName+pk], quarantinedAt',
            workspace_tab_drafts: 'id, account_key, updated_at',
        });

        // Additive local recovery. Keep v27 canonical rows readable and untouched.
        this.version(28).stores({
            workspace_draft_versions: 'id, account_key, [account_key+tab_id], kind',
        });

        // Index only verified redundant copies; no migration classifies legacy originals.
        this.version(29).stores({ file_blobs: 'hash, cache_accessed_at' });
        // Sparse metadata index: origin-wide budgeting never needs Blob values.
        this.version(30).stores({ file_blobs: 'hash, cache_accessed_at, [cache_accessed_at+cache_bytes+hash]' });

        // v31's control row is retained for upgrades from pre-contract databases.
        this.version(31).stores({ sync_state: 'id' }).upgrade(async tx => {
            await tx.table('sync_state').put({ id: 'sync_history', historyIncarnation: null,
                phase: 'unbound', resetTarget: null, cursor: 0, lastSyncAt: 0, deviceId: '' });
        });

        // One atomic namespace break: Dexie 4 may reopen an old bundle at the
        // new version, but its legacy stores cannot reach the new protected namespace.
        // Dexie may recreate them as isolated sinks (schema patch on reopen).
        const retired = this.tables;
        const stores: Record<string, string | null> = {};
        for (const table of retired) {
            stores[table.name] = null;
            stores[physicalStoreName(table.name)] = [table.schema.primKey.src, ...table.schema.indexes.map(index => index.src)].join(',');
        }
        this.version(32).stores(stores).upgrade(tx => {
            updateDatabaseRecovery(this, 'upgrading');
            for (const table of retired) {
                // Dexie creates empty destination stores before this callback.
                // Replace each placeholder with the original native store. This
                // preserves every value/index in place without doubling storage,
                // including blobs. Failure rolls back the whole versionchange.
                const name = physicalStoreName(table.name);
                tx.idbtrans.db.deleteObjectStore(name);
                tx.idbtrans.objectStore(table.name).name = name;
            }
        });

        const postsStore = physicalStoreName('posts');
        this.version(33).stores({ [postsStore]: stores[postsStore] + ', explorer_item_key' })
            .upgrade(async tx => {
                updateDatabaseRecovery(this, 'upgrading');
                // This one-time cursor reads eligible values to derive index keys.
                // The transaction rolls back canonical values if the upgrade fails.
                await tx.table(postsStore).where('postType').anyOf('doc', 'or3:file')
                    .modify(row => applyExplorerItemKey(row));
            });

        // A sparse index lets history-tool discovery skip ordinary conversations.
        const threadsStore = physicalStoreName('threads');
        this.version(34).stores({ [threadsStore]: stores[threadsStore] + ', summary_message_id' });

        // These disposable tables are born in the protected namespace. Adding
        // them requires no migration of originals, metadata or pending writes.
        const derivedStores = {
            file_cache_access: 'hash',
            image_previews: '[hash+width], hash, [created_at+bytes+expires_at+version+hash+width]',
        };
        this.version(35).stores(Object.fromEntries(Object.entries(derivedStores)
            .map(([name, schema]) => [physicalStoreName(name), schema])));

        // Keep the existing logical accessors and transaction API. Table objects
        // carry their real physical names, so Dexie scopes/hooks remain native.
        const table = this.table.bind(this);
        this.table = ((name: string) => table(physicalStoreName(name))) as typeof this.table;
        for (const name of [...retired.map(entry => entry.name), ...Object.keys(derivedStores)]) {
            Object.defineProperty(this, name, { configurable: true, value: this.table(name) });
        }
        const transaction = this.transaction.bind(this);
        this.transaction = ((mode: string, ...args: unknown[]) => {
            const map = (arg: unknown): unknown => typeof arg === 'string' ? physicalStoreName(arg)
                : Array.isArray(arg) ? arg.map(map) : arg;
            return transaction(mode as 'rw', ...args.map(map) as [Table, () => unknown]);
        }) as typeof this.transaction;
        const txTable = this.Transaction.prototype.table;
        this.Transaction.prototype.table = function(this: Transaction, name: string) {
            // Earlier upgrade steps still address their original schema.
            return txTable.call(this, this.idbtrans.objectStoreNames.contains(name) ? name : physicalStoreName(name));
        } as typeof txTable;

        // Only IDB creation, never an upgrade/open, can prove local-only birth.
        this.on('populate', tx => tx.table('sync_state').put({ id: 'sync_history',
            historyIncarnation: null, phase: 'unbound', resetTarget: null,
            firstBindEligible: true, cursor: 0, lastSyncAt: 0, deviceId: '' }));

        // Protect direct Dexie table writes too. A detached, previously
        // captured workspace must not accept writes after hook cleanup.
        const owner = this;
        this.use({ stack: 'dbcore', name: 'workspace-lifetime', create(core) {
            return { ...core, table(name) {
                const target = core.table(name);
                return { ...target, mutate(request) {
                    // Unrelated local-only writes such as the departing
                    // composer's final draft flush still own their target.
                    if (owner.retired || owner.detached && (SYNCED_TABLES as readonly string[]).includes(logicalStoreName(name))) {
                        throw new DOMException('Workspace changed', 'AbortError');
                    }
                    return target.mutate(request);
                } };
            } };
        } });

        const open = this.open.bind(this);
        let opening: ReturnType<typeof open> | undefined;
        const closed = () => new DOMException('Workspace connection retired', 'AbortError');
        const attempt = (index: number): ReturnType<typeof open> => open().then(result => {
            if (this.retired) {
                this.close();
                throw closed();
            }
            updateDatabaseRecovery(this, null);
            return result;
        }).catch(error => {
            if (this.retired) throw closed();
            const delay = SHORT_RETRY_DELAYS_MS[index];
            const migration = databaseRecoveries.has(this) ||
                ['VersionError', 'UpgradeError', 'SchemaError'].includes(error?.name);
            if (migration) {
                this.close();
                updateDatabaseRecovery(this, 'failed');
            } else if (readInterruption(error)) {
                this.close({ disableAutoOpen: false });
                if (delay !== undefined) {
                    return new Dexie.Promise<void>(resolve => setTimeout(resolve, delay)).then(() => {
                        if (this.retired) throw closed();
                        return attempt(index + 1);
                    });
                }
            }
            throw error;
        }) as ReturnType<typeof open>;
        this.open = (() => {
            if (this.retired) return Dexie.Promise.reject(closed());
            return opening ??= attempt(0).finally(() => { opening = undefined; });
        }) as typeof this.open;
        this.on('blocked', () => { if (!this.retired) updateDatabaseRecovery(this, 'blocked'); });
        this.on('versionchange', () => this.close());
        let warnedLegacySink = false;
        this.on('ready', async () => {
            if (!warnedLegacySink && retired.some(table => this.backendDB().objectStoreNames.contains(table.name))) {
                warnedLegacySink = true;
                console.warn('[db] Changes from an outdated client; origin unknown. Isolated legacy stores are retained; current sync never reads or publishes them.');
            }
            const guard = await this.sync_state.get('sync_history');
            // Fix unknown origins too, before startup capture can accept a write.
            if (this.syncHistoryAtOpen === undefined) this.syncHistoryAtOpen = guard?.historyIncarnation ?? null;
        });

        // Derived-key maintenance must run on every instance, including
        // workspace DBs, and independently of sync capture suppression.
        installDerivedIndexHooks(this);
        installFileCacheInvalidation(this);
        installHistoryRevisionTracking(this);
    }
}

const defaultDb = new Or3DB();

/**
 * LRU cache for workspace DBs to prevent memory leaks and IndexedDB connection exhaustion.
 * Automatically evicts least-recently-used DBs when capacity is reached.
 */
function cleanupWorkspaceResources(dbName: string, workspaceId: string): void {
    cleanupCursorManager(dbName);
    cleanupHookBridge(dbName);
    cleanupSubscriptionManagersByWorkspace(workspaceId);
    cleanupSyncCircuitBreakers(workspaceId);
}

function closeWorkspaceDb(db: Or3DB, workspaceId: string): void {
    if (db.isRetired) return;
    const replacement = workspaceDbCache.peek(workspaceId);
    if (!replacement || replacement === db) cleanupWorkspaceResources(db.name, workspaceId);
    else cleanupHookBridge(db.name, db);

    try {
        db.retire();
        if (import.meta.dev) {
            console.debug(
                `[db:client] Closed evicted workspace DB: ${workspaceId}`
            );
        }
    } catch (error) {
        console.warn(
            `[db:client] Failed to close workspace DB ${workspaceId}:`,
            error
        );
    }
}

const workspaceDbCache = new LRUCache<string, Or3DB>({
    max: MAX_CACHED_WORKSPACE_DBS,
    ttl: WORKSPACE_DB_TTL_MS,
    updateAgeOnGet: true,
    dispose: (db, workspaceId) => {
        const workspaceKey = String(workspaceId);

        // TTL/LRU eviction must not close the live workspace DB. `getDb()` does
        // not always touch the cache, so the active entry can age out while still
        // referenced — closing it surfaces DatabaseClosedError on remount.
        if (workspaceKey === activeWorkspaceId && db === activeDb) {
            queueMicrotask(() => {
                if (workspaceKey === activeWorkspaceId && db === activeDb) {
                    workspaceDbCache.set(workspaceKey, db);
                    return;
                }

                // The active workspace changed before the deferred re-pin.
                // Close the now-orphaned handle instead of leaking a live
                // IndexedDB connection outside the cache.
                closeWorkspaceDb(db, workspaceKey);
            });
            return;
        }

        closeWorkspaceDb(db, workspaceKey);
    },
});

let activeWorkspaceId: string | null = null;
let activeDb: Or3DB = defaultDb;
let workspaceGeneration = 0;

export interface ActiveWorkspaceChangeEvent {
    oldWorkspaceId: string | null;
    newWorkspaceId: string | null;
    generation: number;
}

type ActiveWorkspaceListener = (event: ActiveWorkspaceChangeEvent) => void;

const activeWorkspaceListeners = new Set<ActiveWorkspaceListener>();

/**
 * Subscribe to active workspace database changes.
 * Notifications are ordered and include a monotonically increasing generation.
 * No Vue dependency — safe for core search/sync consumers.
 */
export function subscribeActiveWorkspaceDb(
    listener: ActiveWorkspaceListener
): () => void {
    // Server-rendered components never unmount or observe browser DB changes.
    if (!isBrowser()) return () => {};
    activeWorkspaceListeners.add(listener);
    return () => {
        activeWorkspaceListeners.delete(listener);
    };
}

export function getWorkspaceGeneration(): number {
    return workspaceGeneration;
}

function notifyActiveWorkspaceChange(
    oldWorkspaceId: string | null,
    newWorkspaceId: string | null
): void {
    const event: ActiveWorkspaceChangeEvent = {
        oldWorkspaceId,
        newWorkspaceId,
        generation: workspaceGeneration,
    };
    for (const listener of [...activeWorkspaceListeners]) {
        try {
            listener(event);
        } catch (error) {
            if (import.meta.dev) {
                console.warn('[db/client] workspace listener failed', error);
            }
        }
    }
}

/**
 * @deprecated Use getDb() instead to ensure you always get the current active DB.
 * Direct `db` imports capture a stale reference when workspace changes.
 */
/**
 * Purpose:
 * Legacy DB reference for compatibility with older imports.
 *
 * Behavior:
 * Tracks the active DB but can become stale if workspaces change.
 *
 * Constraints:
 * - Prefer `getDb()` to avoid stale references.
 *
 * Non-Goals:
 * - Does not guarantee correctness across workspace switches.
 *
 * @deprecated Use `getDb()` to always access the active workspace DB.
 */
export let db = defaultDb;

/**
 * Get the currently active database.
 * Always use this instead of importing `db` directly to avoid stale references.
 */
/**
 * Purpose:
 * Retrieve the currently active database instance.
 *
 * Behavior:
 * Returns the DB associated with the active workspace, or the default DB.
 *
 * Constraints:
 * - Assumes `setActiveWorkspaceDb` has been called when switching workspaces.
 *
 * Non-Goals:
 * - Does not open the DB or validate schema availability.
 */
export function getDb(): Or3DB {
    // Keep the active workspace entry hot in the LRU so TTL cannot close it
    // under in-flight readers (admin layout remount, favorites load, etc.).
    if (activeWorkspaceId) {
        if (workspaceDbCache.has(activeWorkspaceId)) {
            workspaceDbCache.get(activeWorkspaceId);
        } else if (activeDb !== defaultDb) {
            workspaceDbCache.set(activeWorkspaceId, activeDb);
        }
    }
    return activeDb;
}

/**
 * Purpose:
 * Access the default database instance used when no workspace is active.
 *
 * Behavior:
 * Returns the shared default DB created at module initialization.
 *
 * Constraints:
 * - The default DB uses the base name `or3-db`.
 *
 * Non-Goals:
 * - Does not switch or mutate the active workspace.
 */
export function getDefaultDb(): Or3DB {
    return defaultDb;
}

/**
 * Purpose:
 * Report the currently active workspace id.
 *
 * Behavior:
 * Returns the workspace id last set via `setActiveWorkspaceDb`.
 *
 * Constraints:
 * - Returns null when no workspace is active.
 *
 * Non-Goals:
 * - Does not validate that the workspace DB is open.
 */
export function getActiveWorkspaceId(): string | null {
    return activeWorkspaceId;
}

/**
 * Purpose:
 * Retrieve or create a workspace-specific DB instance.
 *
 * Behavior:
 * Uses an LRU cache to reuse DB instances and evict inactive ones.
 *
 * Constraints:
 * - Evicts least-recently-used DBs when cache capacity is exceeded.
 *
 * Non-Goals:
 * - Does not switch the active workspace automatically.
 */
export function getWorkspaceDb(workspaceId: string): Or3DB {
    const existing = workspaceDbCache.get(workspaceId);
    if (existing) return existing;

    // Re-pin the live active instance instead of constructing a second Dexie
    // handle for the same IndexedDB name after a cache eviction.
    if (
        activeWorkspaceId === workspaceId &&
        activeDb !== defaultDb &&
        activeDb.name === `or3-db-${workspaceId}`
    ) {
        workspaceDbCache.set(workspaceId, activeDb);
        return activeDb;
    }

    // Check if we're at capacity and will evict
    if (workspaceDbCache.size >= MAX_CACHED_WORKSPACE_DBS) {
        // Keep the active connection hot in the LRU. Evicting it would leave
        // activeDb pointing at a closed instance while a later lookup creates
        // a second instance for the same IndexedDB database.
        if (
            activeWorkspaceId &&
            activeWorkspaceId !== workspaceId &&
            workspaceDbCache.has(activeWorkspaceId)
        ) {
            workspaceDbCache.get(activeWorkspaceId);
        }
        if (import.meta.dev) {
            console.debug(`[db:client] Workspace DB cache full (${workspaceDbCache.size}/${MAX_CACHED_WORKSPACE_DBS}), will evict LRU`);
        }
    }

    const created = new Or3DB(`or3-db-${workspaceId}`);
    workspaceDbCache.set(workspaceId, created);
    if (import.meta.dev) {
        console.debug(`[db:client] Created workspace DB: ${workspaceId} (cache: ${workspaceDbCache.size}/${MAX_CACHED_WORKSPACE_DBS})`);
    }
    return created;
}

/** Replace an obsolete history handle without relabeling callbacks holding it. */
export async function rebindWorkspaceDb(workspaceId: string, expected: Or3DB): Promise<Or3DB> {
    if (getWorkspaceDb(workspaceId) !== expected) return getWorkspaceDb(workspaceId);
    const replacement = new Or3DB(expected.name);
    await replacement.open();
    if (getWorkspaceDb(workspaceId) !== expected) {
        replacement.retire();
        return getWorkspaceDb(workspaceId);
    }
    // Cache replacement closes the old connection and releases its capture and
    // managers. Old handles remain closed with their original history identity.
    const active = activeWorkspaceId === workspaceId && activeDb === expected;
    if (active) {
        activeDb = replacement;
        db = replacement;
    }
    closeWorkspaceDb(expected, workspaceId);
    workspaceDbCache.set(workspaceId, replacement);
    // Cache replacement releases the previous bridge by database name. Attach
    // the new bridge before listeners can author edits through the new handle.
    getHookBridge(replacement).start();
    if (active) {
        workspaceGeneration += 1;
        notifyActiveWorkspaceChange(workspaceId, workspaceId);
    }
    return replacement;
}

/**
 * Manually evict a workspace DB from cache and close it.
 * Useful when switching away from a workspace to free resources.
 */
/**
 * Purpose:
 * Evict and close a cached workspace DB instance.
 *
 * Behavior:
 * Removes the DB from the LRU cache which triggers cleanup and close.
 *
 * Constraints:
 * - No effect if the workspace DB is not cached.
 *
 * Non-Goals:
 * - Does not update the active workspace reference.
 */
export function evictWorkspaceDb(workspaceId: string): void;
export function evictWorkspaceDb(workspaceId: string, options: { force: boolean }): void;
export function evictWorkspaceDb(workspaceId: string, options?: { force?: boolean }): void {
    if (options?.force && workspaceId === activeWorkspaceId) {
        const handle = activeDb;
        setActiveWorkspaceDb(null);
        // Passive eviction may already have removed it pending a deferred re-pin.
        if (workspaceDbCache.peek(workspaceId) !== handle) closeWorkspaceDb(handle, workspaceId);
    }
    workspaceDbCache.delete(workspaceId);
}

/**
 * Get current workspace DB cache stats for debugging/monitoring.
 */
/**
 * Purpose:
 * Provide cache statistics for workspace DB instances.
 *
 * Behavior:
 * Returns current size, max capacity, and cached workspace ids.
 *
 * Constraints:
 * - Intended for diagnostics and debugging.
 *
 * Non-Goals:
 * - Does not provide lifecycle or health state.
 */
export function getWorkspaceDbCacheStats(): {
    size: number;
    max: number;
    keys: string[];
} {
    return {
        size: workspaceDbCache.size,
        max: MAX_CACHED_WORKSPACE_DBS,
        keys: [...workspaceDbCache.keys()],
    };
}

/**
 * Purpose:
 * Set the active workspace DB while retaining recent workspace connections.
 *
 * Behavior:
 * Switches the active DB reference. The bounded LRU cache handles delayed
 * cleanup so in-flight work against the previous workspace can settle safely.
 *
 * Constraints:
 * - Passing null resets to the default DB.
 *
 * Non-Goals:
 * - Does not validate workspace permissions.
 */
export function setActiveWorkspaceDb(workspaceId: string | null): Or3DB {
    const previousWorkspaceId = activeWorkspaceId;

    if (!workspaceId) {
        if (previousWorkspaceId === null) return activeDb;
        activeDb.detachWorkspace();
        // Increment generation before notifying so late async work can be ignored.
        workspaceGeneration += 1;
        activeWorkspaceId = null;
        activeDb = defaultDb;
        db = defaultDb;
        notifyActiveWorkspaceChange(previousWorkspaceId, null);
        return activeDb;
    }

    if (previousWorkspaceId === workspaceId) {
        return activeDb;
    }

    if (previousWorkspaceId) {
        activeDb.detachWorkspace();
        cleanupWorkspaceResources(
            `or3-db-${previousWorkspaceId}`,
            previousWorkspaceId
        );
    }

    workspaceGeneration += 1;
    activeWorkspaceId = workspaceId;
    activeDb = getWorkspaceDb(workspaceId);
    activeDb.resumeWorkspace();
    db = activeDb;
    notifyActiveWorkspaceChange(previousWorkspaceId, workspaceId);
    return activeDb;
}

/**
 * Create a workspace-specific database instance
 * Used in SSR mode where each workspace has isolated data
 */
/**
 * Purpose:
 * Explicitly create or retrieve a workspace DB instance.
 *
 * Behavior:
 * Delegates to `getWorkspaceDb`, which handles caching and creation.
 *
 * Constraints:
 * - Intended for SSR or callers that need direct DB access.
 *
 * Non-Goals:
 * - Does not set the active workspace.
 */
export function createWorkspaceDb(workspaceId: string): Or3DB {
    return getWorkspaceDb(workspaceId);
}
