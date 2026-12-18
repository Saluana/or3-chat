import { normalizeError, presentError, parseRetryAfter, errorDiagnostics } from '~~/shared/errors';
/** Persistent, workspace-scoped upload and download execution queue. */
import Dexie, { liveQuery } from 'dexie';
import { invalidateFirstBindEligibility } from '~/core/sync/history-incarnation';
import { getDb, getWorkspaceDb } from '~/db/client';
import type { FileBlobRow, Or3DB } from '~/db/client';
import { nowSec, nextClock, getWriteTxTableNames } from '~/db/util';
import { useHooks } from '~/core/hooks/useHooks';
import type { FileMeta } from '~/db/schema';
import type {
    FileTransfer,
    FileTransferDirection,
    RecoverableFileTransferState,
} from '~~/shared/storage/types';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import {
    computeHashHex,
    parseHash,
} from '~/utils/hash';
import {
    DEFAULT_FILE_MIME_TYPE,
    isSupportedRasterMimeType,
} from '~~/shared/files/file-kind';
import { err, reportError } from '~/utils/errors';
import { getActiveStorageProvider } from './provider-registry';
import type { ObjectStorageProvider, PresignedUrlResult } from './types';
import { isGenerationStorageId } from './generation';
import { cacheDownloadedFile, cleanupFileCache, markUploadedFileCached, usableFileBlob, type PressureAdmission } from './file-cache';
import { isCloudFileStorageConfigured, isCloudFileStorageEnabled, loadFilePolicy } from './file-policy';
import type { FilePolicy } from '~~/shared/storage/file-policy';
import { withStorageDeadline } from './storage-request';
import {
    DEFAULT_BACKOFF_BASE_MS,
    DEFAULT_BACKOFF_MAX_MS,
    DEFAULT_LEASE_DURATION_MS,
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_MAX_DOWNLOAD_BYTES,
    DEFAULT_PRESIGN_EXPIRY_MS,
    TRANSFER_CLEANUP_INTERVAL_MS,
    TRANSFER_RETENTION_SEC,
    getDefaultConcurrency,
    transferDeadlineMs,
    normalizeTransferMime,
    isRecoverableTransferError,
    recoverableTransferError,
    resolveUploadMethod,
    toCommitMeta,
    type FileTransferQueueConfig,
    type TransferExecutionContext,
    type TransferWaiter,
} from './transfer-queue-support';

export type { FileTransferQueueConfig } from './transfer-queue-support';

type BoundQueueContext = {
    workspaceId: string;
    db: Or3DB;
    scopeGeneration?: number;
};

type PartialDownload = { blob: Blob; etag: string; total: number; storageId: string; hash: string };
const MAX_PARTIAL_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const OFFLINE_ABORT = new DOMException('Device went offline', 'AbortError');

function isBrowserOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isAbortError(error: unknown): boolean {
    return typeof error === 'object'
        && error !== null
        && 'name' in error
        && (error as { name?: unknown }).name === 'AbortError';
}

function createAbortError(): Error {
    const error = new Error('Transfer cancelled');
    error.name = 'AbortError';
    return error;
}

function leaseLostError(): Error {
    return Object.assign(new Error('Transfer lease lost'), { name: 'LeaseLostError' });
}

/** Persistent transfer executor. Call `setWorkspaceId` before processing. */
export class FileTransferQueue {
    private concurrency: number;
    private maxAttempts: number;
    private backoffBaseMs: number;
    private backoffMaxMs: number;
    private running = new Set<string>();
    private uploadsEnabled = true;
    private runningUploads = new Set<string>();
    private waiters = new Map<string, TransferWaiter[]>();
    private abortControllers = new Map<string, AbortController>();
    private requeueOnAbort = new Set<string>();
    private workspaceId: string | null = null;
    private accountId: string | null = null;
    private scopeGeneration = 0;
    private partialDownloads = new Map<string, PartialDownload>();
    private processQueueTimeout: ReturnType<typeof setTimeout> | null = null;
    private processQueueAt: number | null = null;
    private lastCleanupAt = 0;
    private dbResolver?: () => Or3DB;
    private workspaceDbResolver: (workspaceId: string) => Or3DB;
    private leaseDurationMs: number;
    private maxDownloadBytes: number;
    private readonly workerId = createRuntimeUuid();
    private freshDownloads = new WeakMap<Or3DB, Map<string, Promise<Blob>>>();
    private completedDownloads = new Map<string, Blob>();
    private admissions = new Map<string, PressureAdmission>();
    private directUploads = 0;
    private leaseRenewals = new Map<string, ReturnType<typeof setInterval>>();
    private claimTokens = new Map<string, string>();
    private recoveryCursor: string | undefined;
    private recoveryComplete = false;
    private processing = false;
    private processAgain = false;
    private readonly onOnline = () => this.scheduleProcessQueue(0);
    private readonly onOffline = () => this.pauseRunning(OFFLINE_ABORT);
    private readonly activity = globalThis as {
        addEventListener?: (type: string, callback: () => void) => void;
        removeEventListener?: (type: string, callback: () => void) => void;
    };

    constructor(
        private db: Or3DB,
        private provider: ObjectStorageProvider,
        config: FileTransferQueueConfig = {}
    ) {
        this.concurrency = config.concurrency ?? getDefaultConcurrency();
        this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
        this.backoffBaseMs = config.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
        this.backoffMaxMs = config.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
        this.leaseDurationMs = config.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
        this.maxDownloadBytes = config.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
        this.dbResolver = config.dbResolver;
        this.workspaceDbResolver = config.workspaceDbResolver ?? getWorkspaceDb;
        this.activity.addEventListener?.('online', this.onOnline);
        this.activity.addEventListener?.('offline', this.onOffline);
    }

    setWorkspaceId(workspaceId: string | null, accountId: string | null = null) {
        const previousWorkspaceId = this.workspaceId;
        const scopeChanged = previousWorkspaceId !== workspaceId || this.accountId !== accountId;
        this.workspaceId = workspaceId;
        this.accountId = accountId;
        if (scopeChanged) {
            this.scopeGeneration++;
            this.admissions.clear();
            this.partialDownloads.clear();
            this.recoveryCursor = undefined;
            this.recoveryComplete = false;
        }

        // Cancel in-flight transfers for the old workspace when switching
        if (previousWorkspaceId && scopeChanged) {
            this.pauseRunning();
            if (this.processQueueTimeout) {
                clearTimeout(this.processQueueTimeout);
                this.processQueueTimeout = null;
                this.processQueueAt = null;
            }
        }

        if (workspaceId) {
            this.rebindDb();
            this.scheduleProcessQueue(0);
        }
    }

    setUploadsEnabled(enabled: boolean): void {
        if (enabled === this.uploadsEnabled) return;
        this.uploadsEnabled = enabled;
        this.recoveryCursor = undefined;
        this.recoveryComplete = false;
        if (!enabled) for (const id of this.runningUploads) {
            this.requeueOnAbort.add(id);
            this.abortControllers.get(id)?.abort();
        }
        if (enabled && this.workspaceId) {
            const db = this.db;
            const workspaceId = this.workspaceId;
            // Admission failures are resumable; validation failures stay failed.
            void db.file_transfers.filter(row => row.workspace_id === workspaceId && row.direction === 'upload' &&
                ['queued', 'failed'].includes(row.state) &&
                (row.last_error_details?.status === 402 || row.last_error_details?.code === 'ERR_STORAGE_QUOTA_EXCEEDED'))
                .modify({ state: 'queued', attempts: 0, consecutive_deferrals: 0, retry_at: 0 })
                .then(() => this.scheduleProcessQueue(0)).catch(() => {});
        }
        this.scheduleProcessQueue(0);
    }

    getWorkspaceId(): string | null {
        return this.workspaceId;
    }

    hasDirectUploads(): boolean { return this.directUploads > 0; }

    /** Reopening deleted metadata requires a fresh quota reservation even without local bytes. */
    async reserveRestore(meta: FileMeta, context: BoundQueueContext, assertCurrent: () => void): Promise<void> {
        const bound = { ...context, scopeGeneration: this.scopeGeneration };
        this.assertBoundContext(bound);
        assertCurrent();
        if (!this.uploadsEnabled || !isGenerationStorageId(meta.storage_id)) {
            throw new Error('Cloud file restore is unavailable.');
        }
        const result = await withStorageDeadline(signal => this.provider.getPresignedUploadUrl({
            workspaceId: context.workspaceId, hash: meta.hash, mimeType: normalizeTransferMime(meta.mime_type),
            sizeBytes: meta.size_bytes, expectedStorageId: meta.storage_id, signal,
        }));
        this.assertBoundContext(bound);
        assertCurrent();
        if (!this.uploadsEnabled || !result.reused || result.storageId !== meta.storage_id || result.url !== '') {
            throw new Error('Cloud file restore could not verify the original version.');
        }
    }

    /** Large user-selected files remain outside IndexedDB and are published after commit. */
    async uploadDirect(meta: FileMeta, blob: Blob, context: BoundQueueContext, assertCurrent: () => void): Promise<FileMeta> {
        this.assertBoundContext(context);
        assertCurrent();
        if (!this.uploadsEnabled) throw new Error('Cloud uploads are paused.');
        if (!this.provider.commitUpload) throw new Error('Verified Cloud uploads are unavailable for this provider.');
        const controller = new AbortController();
        const transfer = { id: createRuntimeUuid(), hash: meta.hash, workspace_id: context.workspaceId,
            direction: 'upload', state: 'running', attempts: 0, created_at: nowSec(), updated_at: nowSec() } as FileTransfer;
        this.abortControllers.set(transfer.id, controller);
        this.running.add(transfer.id);
        this.directUploads++;
        this.runningUploads.add(transfer.id);
        try {
            const storageId = await withStorageDeadline(signal => this.doUpload(transfer, signal,
                { ...context, dbName: context.db.name }, { meta, blob }), controller.signal, transferDeadlineMs(blob.size));
            this.assertBoundContext(context);
            assertCurrent();
            if (isCloudFileStorageEnabled()) await markUploadedFileCached(context.db, context.workspaceId, this.provider.id, meta.hash, assertCurrent, storageId).catch(() => {});
            return { ...meta, storage_id: storageId, storage_provider_id: this.provider.id,
                ...(isGenerationStorageId(storageId) ? { mime_type: normalizeTransferMime(meta.mime_type) } : {}) };
        } finally {
            this.abortControllers.delete(transfer.id);
            this.running.delete(transfer.id);
            this.requeueOnAbort.delete(transfer.id);
            this.directUploads--;
            this.runningUploads.delete(transfer.id);
            this.scheduleProcessQueue(0);
        }
    }

    /** Cancel a specific transfer by ID */
    cancelTransfer(id: string): void {
        this.requeueOnAbort.delete(id);
        this.partialDownloads.delete(id);
        const controller = this.abortControllers.get(id);
        if (controller) {
            controller.abort();
        }
    }

    /** Cancel all currently running transfers */
    cancelAllRunning(): void {
        for (const id of this.running) {
            this.cancelTransfer(id);
        }
    }

    private pauseRunning(reason?: DOMException): void {
        for (const id of this.running) {
            const controller = this.abortControllers.get(id);
            if (!controller || controller.signal.aborted) continue;
            this.requeueOnAbort.add(id);
            controller.abort(reason);
        }
    }

    /** Idempotently release every resource owned by this queue instance. */
    dispose(): void {
        if (queueInstance === this) queueInstance = null;
        this.workspaceId = null;
        this.accountId = null;
        this.scopeGeneration++;
        this.admissions.clear();
        this.partialDownloads.clear();
        this.pauseRunning();
        if (this.processQueueTimeout) clearTimeout(this.processQueueTimeout);
        this.processQueueTimeout = null;
        this.processQueueAt = null;
        for (const timer of this.leaseRenewals.values()) clearInterval(timer);
        this.leaseRenewals.clear();
        this.activity.removeEventListener?.('online', this.onOnline);
        this.activity.removeEventListener?.('offline', this.onOffline);
        for (const [id] of this.waiters) {
            this.rejectWaiters(id, 'Transfer queue disposed');
        }
    }

    async enqueue(
        hash: string,
        direction: FileTransferDirection,
        boundContext?: BoundQueueContext & { assertLocalUpload?: () => void }
    ): Promise<FileTransfer | null> {
        const workspaceId = boundContext?.workspaceId ?? this.workspaceId;
        if (!workspaceId) {
            return null;
        }

        const db = boundContext?.db ?? (this.rebindDb(), this.db);
        // Offline intake is already scoped to the local DB. It may record an
        // intent before a verified session is available to run the transfer.
        const localUpload = direction === 'upload' ? boundContext?.assertLocalUpload : undefined;
        const assertCurrent = () => {
            if (localUpload) localUpload();
            else if (boundContext) this.assertBoundContext(boundContext);
        };
        assertCurrent();

        const transfer = await db.transaction('rw', db.file_transfers, async () => {
            const existing = await this.findExistingTransfer(hash, direction, db, workspaceId);
            assertCurrent();
            if (existing) {
                // Prior 404 / pre-commit races park here; re-queue so later success can proceed.
                if (
                    existing.state === 'remote_missing' ||
                    existing.state === 'pending_upload'
                ) {
                    if (localUpload) return existing;
                    await this.retryRecoverable(existing.id, db, boundContext);
                    assertCurrent();
                    const retried = await db.file_transfers.get(existing.id);
                    assertCurrent();
                    return retried ?? existing;
                }
                if (existing.state !== 'failed') {
                    return existing;
                }
            }

            const now = nowSec();
            const created: FileTransfer = {
                id: createRuntimeUuid(),
                hash,
                workspace_id: workspaceId,
                direction,
                bytes_total: 0,
                bytes_done: 0,
                state: 'queued',
                attempts: 0,
                consecutive_deferrals: 0,
                retry_at: 0,
                created_at: now,
                updated_at: now,
            };

            assertCurrent();
            await db.file_transfers.put(created);
            assertCurrent();
            return created;
        });
        const tx = Dexie.currentTransaction as typeof Dexie.currentTransaction | undefined;
        if (tx?.db === db) tx.on('complete', () => this.scheduleProcessQueue(0));
        else if (direction === 'download') this.scheduleProcessQueue(0, true);
        else this.scheduleProcessQueue(0);
        return transfer;
    }

    async waitForTransfer(id: string, timeoutMs = 60_000, db = this.db, verified?: (blob: Blob) => void): Promise<void> {
        const current = await db.file_transfers.get(id);
        if (!current) throw new Error('Transfer not found');
        if (current.state === 'done') return;
        if (current.state === 'failed') throw Object.assign(new Error(current.last_error || 'Transfer failed'), current.last_error_details);
        if (current.state === 'pending_upload' || current.state === 'remote_missing')
            throw recoverableTransferError(current.state, current.last_error || 'Transfer requires reconciliation');
        return new Promise<void>((resolve, reject) => {
            const waiter: TransferWaiter = {
                verified,
                resolve, reject,
                timeout: setTimeout(() => {
                    this.removeWaiter(id, waiter);
                    reject(new Error('Transfer timeout'));
                }, timeoutMs),
            };
            const waiters = this.waiters.get(id) ?? [];
            waiters.push(waiter);
            this.waiters.set(id, waiters);
            // Observe the persisted row, including writes committed by another tab.
            const subscription = liveQuery(() => db.file_transfers.get(id)).subscribe({
                next: transfer => {
                    if (!transfer) this.rejectWaiters(id, new Error('Transfer not found'));
                    else if (transfer.state === 'done') this.resolveWaiters(id);
                    else if (transfer.state === 'failed' || transfer.state === 'pending_upload' || transfer.state === 'remote_missing') {
                        const message = transfer.last_error || 'Transfer failed';
                        this.rejectWaiters(id, transfer.state === 'failed'
                            ? Object.assign(new Error(message), transfer.last_error_details)
                            : recoverableTransferError(transfer.state, message));
                    }
                },
                error: error => this.rejectWaiters(id, error),
            });
            waiter.unsubscribe = () => subscription.unsubscribe();
        });
    }

    /** Explicitly retry a transfer after upload/reconciliation state changes. */
    async retryRecoverable(
        id: string,
        db = this.db,
        boundContext?: BoundQueueContext
    ): Promise<boolean> {
        const transfer = await db.file_transfers.get(id);
        if (boundContext) this.assertBoundContext(boundContext);
        if (
            !transfer ||
            (transfer.state !== 'pending_upload' && transfer.state !== 'remote_missing')
        ) {
            return false;
        }
        if (boundContext) this.assertBoundContext(boundContext);
        await db.transaction('rw', db.file_transfers, async () => {
            const current = await db.file_transfers.get(id);
            if (!current || (current.state !== 'pending_upload' && current.state !== 'remote_missing')) return;
            await db.file_transfers.update(id, { state: 'queued', consecutive_deferrals: 0, retry_at: 0, last_error: undefined, updated_at: nowSec() });
        });
        if (boundContext) this.assertBoundContext(boundContext);
        this.scheduleProcessQueue(0);
        return true;
    }

    async ensureDownloadedBlob(
        hash: string,
        boundContext?: BoundQueueContext,
        options?: { returnBeforeCache?: boolean },
    ): Promise<Blob | undefined> {
        const db = boundContext?.db ?? this.db;
        const workspaceId = boundContext?.workspaceId ?? this.workspaceId;
        const capturedContext = workspaceId ? { workspaceId, db, scopeGeneration: this.scopeGeneration } : undefined;
        const existing = await db.file_blobs.get(hash);
        if (capturedContext) this.assertBoundContext(capturedContext);
        const local = await usableFileBlob(existing, db);
        if (capturedContext) this.assertBoundContext(capturedContext);
        if (local) return local;
        if (!capturedContext || !workspaceId) return undefined;
        const active = this.admissions.get(hash);
        if (!existing && active) {
            const meta = await db.file_meta.get(hash);
            this.assertBoundContext(capturedContext);
            if (this.admissions.get(hash) === active && active.policyCurrent() &&
                (queueInstance !== this || getActiveStorageProvider() === this.provider) &&
                meta && !meta.deleted && meta.clock === active.clock && meta.storage_id === active.row.cache_storage_id &&
                meta.storage_provider_id === this.provider.id && meta.size_bytes === active.row.blob.size &&
                active.row.cache_workspace_id === workspaceId && isCloudFileStorageEnabled()) return active.row.blob;
        }
        if (existing?.blob && existing.cache_accessed_at) {
            // Do not serve or delete an unreadable cached copy. Reuse the same
            // authorized and hash-verified download path as non-admitted originals.
            const now = nowSec();
            return this.readFreshDownload({
                id: createRuntimeUuid(), hash, workspace_id: workspaceId, direction: 'download',
                state: 'queued', created_at: now, updated_at: now,
                attempts: 0, bytes_total: 0, bytes_done: 0,
            }, capturedContext, existing);
        }
        const transfer = await this.enqueue(hash, 'download', {
            workspaceId,
            db,
        });
        if (!transfer) return undefined;
        this.assertBoundContext(capturedContext);
        try {
            let verified: Blob | undefined;
            await this.waitForTransfer(transfer.id, transferDeadlineMs((await db.file_meta.get(hash))?.size_bytes ?? 0) + 60_000, db,
                options?.returnBeforeCache ? blob => { verified = blob; } : undefined);
            this.assertBoundContext(capturedContext);
            if (verified) return verified;
        } catch (error) {
            this.assertBoundContext(capturedContext);
            // Pre-commit / temporary remote gaps are expected; caller retries later.
            if (isRecoverableTransferError(error)) return undefined;
            const parked = await db.file_transfers.get(transfer.id);
            this.assertBoundContext(capturedContext);
            if (
                parked?.state === 'pending_upload' ||
                parked?.state === 'remote_missing'
            ) {
                return undefined;
            }
            throw error;
        }
        this.assertBoundContext(capturedContext);
        const transient = this.completedDownloads.get(transfer.id);
        if (transient) return transient;
        const row = await db.file_blobs.get(hash);
        this.assertBoundContext(capturedContext);
        const stored = await usableFileBlob(row, db);
        this.assertBoundContext(capturedContext);
        if (stored) return stored;
        // Cache admission may deliberately reject this file. The executing tab's
        // transient bytes are not shared, so retrieve and verify bytes for this caller.
        return this.readFreshDownload(transfer, capturedContext, row);
    }

    private async readFreshDownload(transfer: FileTransfer, context: BoundQueueContext, repair?: FileBlobRow): Promise<Blob> {
        const { db, workspaceId, scopeGeneration } = context;
        const meta = await db.file_meta.get(transfer.hash);
        this.assertBoundContext(context);
        const key = JSON.stringify([this.accountId, scopeGeneration, workspaceId, this.provider.id, transfer.hash,
            meta?.storage_id, meta?.clock, repair?.cache_accessed_at]);
        let pending = this.freshDownloads.get(db);
        if (!pending) this.freshDownloads.set(db, pending = new Map());
        let request = pending.get(key);
        if (!request) {
            request = this.fetchFreshDownload(transfer, context, repair).finally(() => pending.delete(key));
            pending.set(key, request);
        }
        const blob = await request;
        this.assertBoundContext(context);
        return blob;
    }

    private async fetchFreshDownload(
        transfer: FileTransfer,
        context: BoundQueueContext,
        repair?: FileBlobRow,
    ): Promise<Blob> {
        this.assertBoundContext(context);
        const { workspaceId, db } = context;
        const controller = new AbortController();
        const localTransfer = { ...transfer, id: createRuntimeUuid(), lease_token: undefined };
        this.abortControllers.set(localTransfer.id, controller);
        this.running.add(localTransfer.id);
        try {
            const blob = await withStorageDeadline(signal => this.doDownload(localTransfer, signal,
                { ...context, workspaceId, dbName: db.name, db }, undefined, repair), controller.signal, 300_000);
            this.assertBoundContext(context);
            return blob;
        } finally {
            this.abortControllers.delete(localTransfer.id);
            this.running.delete(localTransfer.id);
            this.scheduleProcessQueue(0);
        }
    }

    private isBoundContextCurrent(context: BoundQueueContext): boolean {
        return this.db === context.db && this.workspaceId === context.workspaceId &&
            (context.scopeGeneration === undefined || this.scopeGeneration === context.scopeGeneration);
    }

    private assertBoundContext(context: BoundQueueContext): void {
        if (!this.isBoundContextCurrent(context)) {
            throw new Error('workspace changed during storage transfer');
        }
    }

    private async findExistingTransfer(
        hash: string,
        direction: FileTransferDirection,
        db = this.db,
        workspaceId = this.workspaceId
    ): Promise<FileTransfer | undefined> {
        try {
            const existing = await db.file_transfers
                .where('[hash+direction]')
                .equals([hash, direction])
                .toArray();
            return existing.find(transfer => transfer.workspace_id === workspaceId && transfer.state !== 'done' && transfer.state !== 'failed')
                ?? existing.find(transfer => transfer.workspace_id === workspaceId && transfer.state === 'failed');
        } catch (error) {
            if (!this.isDatabaseClosedError(error)) {
                throw error;
            }
            if (db !== this.db) throw error;
            this.rebindDb();
            return undefined;
        }
    }

    /** Repair pre-atomic-intake originals in bounded startup pages. */
    private async recoverOrphanUploads(context: BoundQueueContext): Promise<void> {
        if (!this.uploadsEnabled || this.recoveryComplete || !isCloudFileStorageEnabled()) return;
        const rows = this.recoveryCursor
            ? await context.db.file_meta.where(':id').above(this.recoveryCursor).limit(50).toArray()
            : await context.db.file_meta.orderBy(':id').limit(50).toArray();
        for (const meta of rows) {
            if (!this.isBoundContextCurrent(context)) return;
            if (meta.deleted || meta.storage_id) continue;
            await context.db.transaction('rw', context.db.file_meta, context.db.file_blobs, context.db.file_transfers, async () => {
                const current = await context.db.file_meta.get(meta.hash);
                const original = await context.db.file_blobs.get(meta.hash);
                if (!current || current.deleted || current.storage_id || !original || original.cache_accessed_at) return;
                if ((await context.db.file_transfers.where('[hash+direction]').equals([meta.hash, 'upload']).toArray())
                    .some(row => row.workspace_id === context.workspaceId && row.state !== 'done')) return;
                if (this.isBoundContextCurrent(context)) await this.enqueue(meta.hash, 'upload', context);
            });
        }
        if (!this.isBoundContextCurrent(context)) return;
        this.recoveryCursor = rows.at(-1)?.hash;
        this.recoveryComplete = rows.length < 50;
        if (!this.recoveryComplete) this.scheduleProcessQueue(0);
    }

    private async processQueue(): Promise<void> {
        if (!this.workspaceId || isBrowserOffline()) return;
        if (this.processing) { this.processAgain = true; return; }
        if (this.running.size >= this.concurrency) return;
        this.processing = true;

        const context = {
            workspaceId: this.workspaceId,
            dbName: this.db.name,
            db: this.db,
            scopeGeneration: this.scopeGeneration,
        };
        try {
            await this.cleanupOldTransfers();
            if (!this.isBoundContextCurrent(context)) return;
            await this.recoverOrphanUploads(context);
            if (!this.isBoundContextCurrent(context) || isBrowserOffline()) return;
            const available = this.concurrency - this.running.size;
            const candidates = await this.claimQueuedTransfers(context, available);

            if (!candidates.length) {
                await this.scheduleNextPersistedRetry(context);
                return;
            }

            for (const transfer of candidates) {
                if (!this.isBoundContextCurrent(context) || isBrowserOffline() ||
                    (transfer.direction === 'upload' && !this.uploadsEnabled)) {
                    await this.safeUpdateTransfer(transfer.id, { state: 'queued', retry_at: 0,
                        lease_owner: undefined, lease_token: undefined, lease_expires_at: undefined }, context.db, transfer.lease_token);
                    this.claimTokens.delete(transfer.id);
                    continue;
                }
                this.running.add(transfer.id);
                if (transfer.direction === 'upload') this.runningUploads.add(transfer.id);
                void this.processTransfer(transfer, context).finally(() => {
                    this.running.delete(transfer.id);
                    this.runningUploads.delete(transfer.id);
                    this.scheduleProcessQueue(0);
                });
            }
        } catch (error) {
            if (!this.isDatabaseClosedError(error)) {
                if (!this.isBoundContextCurrent(context)) return;
                throw error;
            }
            this.rebindDb();
            this.scheduleProcessQueue(50);
        } finally {
            this.processing = false;
            if (this.processAgain) {
                this.processAgain = false;
                this.scheduleProcessQueue(0);
            }
        }
    }

    private async processTransfer(
        transfer: FileTransfer,
        context: TransferExecutionContext = {
            workspaceId: transfer.workspace_id,
            dbName: this.db.name,
            db: this.db,
        }
    ): Promise<void> {
        const controller = new AbortController();
        this.abortControllers.set(transfer.id, controller);
        if (transfer.direction === 'upload' && !this.uploadsEnabled) {
            this.requeueOnAbort.add(transfer.id);
            controller.abort();
        }

        const claimed = await context.db.transaction('rw', context.db.file_transfers, async () => {
            const current = await context.db.file_transfers.get(transfer.id);
            if (!current) return;
            if (current.state === 'queued' && (current.retry_at ?? 0) <= Date.now()) {
                const next = this.claim(current);
                await context.db.file_transfers.put(next);
                return next;
            }
            if (current.state === 'running' && current.lease_owner === this.workerId &&
                current.lease_token && current.lease_token === transfer.lease_token &&
                (current.lease_expires_at ?? 0) > Date.now()) return current;
        });
        if (!claimed) { this.abortControllers.delete(transfer.id); return; }
        transfer = claimed;
        this.claimTokens.set(transfer.id, transfer.lease_token!);
        this.startLeaseRenewal(transfer.id, context.db, transfer.lease_token!);
        // One fresh policy read per operation, shared by admission and maintenance.
        // Start it alongside I/O; policy failure cannot fail verified file bytes.
        const policy = isCloudFileStorageConfigured()
            ? loadFilePolicy(context.workspaceId, controller.signal).catch(() => null) : undefined;

        const admission: { work?: PressureAdmission } = {};
        try {
            let uploadedId: string | undefined;
            const size = (await context.db.file_meta.get(transfer.hash))?.size_bytes ?? 0;
            await withStorageDeadline(async signal => {
                if (transfer.direction === 'upload') {
                    uploadedId = await this.doUpload(transfer, signal, context);
                } else {
                    const blob = await this.doDownload(transfer, signal, context, policy, undefined,
                        work => {
                            if (signal.aborted || !this.isBoundContextCurrent(context)) work.close();
                            else admission.work = work;
                        });
                    if (signal.aborted) throw createAbortError();
                    this.assertBoundContext(context);
                    this.completedDownloads.set(transfer.id, blob);
                }
            }, controller.signal, transferDeadlineMs(size));

            const latest = await context.db.file_transfers.get(transfer.id);
            const markedDone = await this.safeUpdateTransfer(transfer.id, {
                state: 'done',
                bytes_done: latest?.bytes_total ?? transfer.bytes_total,
                consecutive_deferrals: 0,
                retry_at: 0,
                lease_owner: undefined,
                lease_expires_at: undefined,
                lease_token: undefined,
            }, context.db, transfer.lease_token);
            if (!markedDone) {
                return;
            }
            const underPressure = !!admission.work;
            if (admission.work) {
                this.admitAfterDownload(admission.work, context);
                admission.work = undefined;
            }
            this.resolveWaiters(transfer.id);
            if (!underPressure && isCloudFileStorageEnabled()) void (async () => {
                const guard = () => {
                    this.assertBoundContext(context);
                    if (!isCloudFileStorageEnabled() || (queueInstance === this && getActiveStorageProvider() !== this.provider)) throw createAbortError();
                };
                if (this.provider.commitUpload && uploadedId) {
                    await markUploadedFileCached(context.db, context.workspaceId, this.provider.id, transfer.hash, guard, uploadedId);
                }
                const settings = await policy;
                if (!settings) return;
                this.assertBoundContext(context);
                // Admission has already reconciled capacity. Sweep expiry without
                // another origin scan unless a stale copy actually passes proof.
                await cleanupFileCache(context.db, context.workspaceId, this.provider, settings, guard, transfer.direction === 'download');
            })().catch(() => {}); // Cache maintenance cannot fail a committed transfer.
        } catch (error) {
            if ((error as Error | undefined)?.name === 'LeaseLostError' || (controller.signal.reason as Error | undefined)?.name === 'LeaseLostError') return;
            if (this.isDatabaseClosedError(error)) {
                await this.requeueTransferAfterDatabaseClose(transfer, context);
                return;
            }

            // Handle abort specially - don't retry aborted transfers
            // Chromium can surface an aborted fetch as `TypeError: Failed to fetch`
            // instead of an AbortError. The signal is the authoritative source.
            if (controller.signal.aborted || isAbortError(error)) {
                if (this.requeueOnAbort.delete(transfer.id)) {
                    await this.safeUpdateTransfer(transfer.id, {
                        state: 'queued',
                        retry_at: 0,
                        ...(controller.signal.reason === OFFLINE_ABORT && { consecutive_deferrals: 0 }),
                        last_error: undefined,
                        lease_owner: undefined,
                        lease_expires_at: undefined,
                        lease_token: undefined,
                    }, context.db, transfer.lease_token);
                    return;
                }
                const settled = await this.safeUpdateTransfer(transfer.id, {
                    state: 'failed',
                    last_error: 'Transfer cancelled',
                    lease_owner: undefined, lease_expires_at: undefined, lease_token: undefined,
                }, context.db, transfer.lease_token);
                if (settled) this.rejectWaiters(transfer.id, 'Transfer cancelled');
                return;
            }

            const recoverableState =
                error && typeof error === 'object' && 'transferState' in error
                    ? (error as { transferState?: RecoverableFileTransferState }).transferState
                    : undefined;
            if (recoverableState === 'pending_upload' || recoverableState === 'remote_missing') {
                const message = error instanceof Error ? error.message : 'Transfer requires reconciliation';
                const parkedError = isRecoverableTransferError(error)
                    ? error
                    : recoverableTransferError(recoverableState, message);
                const settled = await this.safeUpdateTransfer(transfer.id, {
                    state: recoverableState,
                    last_error: message,
                    lease_owner: undefined, lease_expires_at: undefined, lease_token: undefined,
                }, context.db, transfer.lease_token);
                if (settled) this.rejectWaiters(transfer.id, parkedError);
                return;
            }

            const metadata = normalizeError(error, { source: 'storage', code: 'ERR_STORAGE_PROVIDER_ERROR' });
            // Server maintenance/rate-limit deferrals retain the durable transfer
            // and its retry budget. A later attempt obtains a fresh presigned URL.
            const admissionDeferred = transfer.direction === 'upload' && (metadata.status === 402 || metadata.code === 'ERR_STORAGE_QUOTA_EXCEEDED');
            const offline = isBrowserOffline();
            const errorName = (error as Error | undefined)?.name;
            const networkError = error instanceof TypeError || errorName === 'NetworkError';
            // Leave offline-only failures due so the next online event (or
            // startup) can resume them. Offline pumps exit before claiming work.
            const offlineOnly = offline && (networkError || metadata.code === 'ERR_NETWORK') &&
                !admissionDeferred && (metadata.status ?? 0) === 0 && metadata.retryAfterMs === undefined;
            const deferred = admissionDeferred || offline ||
                metadata.status === 429 || metadata.status === 408 || (metadata.status !== undefined && metadata.status >= 500) ||
                networkError || errorName === 'TimeoutError';
            const attempts = transfer.attempts + (deferred ? 0 : 1);
            const consecutiveDeferrals = deferred && !offlineOnly
                ? Math.min((transfer.consecutive_deferrals ?? 0) + 1, Number.MAX_SAFE_INTEGER)
                : 0;
            const message = presentError(metadata).message;

            // Check if error is marked as non-retryable (e.g., file too large)
            const isNonRetryable = typeof error === 'object' && 
                error !== null && 
                'retryable' in error && 
                (error as { retryable?: boolean }).retryable === false;

            const failed = (!admissionDeferred && isNonRetryable) || (!deferred && attempts >= this.maxAttempts);
            const delay = failed || offlineOnly ? 0 : Math.max(
                this.getBackoffDelay(Math.max(1, deferred ? consecutiveDeferrals : attempts)),
                metadata.retryAfterMs ?? 0,
                admissionDeferred ? 60_000 : 0
            );
            const updated = await this.safeUpdateTransfer(transfer.id, {
                state: failed ? 'failed' : 'queued',
                attempts,
                consecutive_deferrals: failed ? 0 : consecutiveDeferrals,
                last_error: message,
                last_error_details: errorDiagnostics(metadata),
                retry_at: failed || offlineOnly ? 0 : Date.now() + delay,
                lease_owner: undefined,
                lease_expires_at: undefined,
                lease_token: undefined,
            }, context.db, transfer.lease_token);
            if (!updated) {
                return;
            }

            if (failed) {
                this.rejectWaiters(transfer.id, Object.assign(new Error(message), metadata));
                reportError(Object.assign(new Error(message), errorDiagnostics(metadata)), {
                    tags: { domain: 'storage', stage: transfer.direction },
                    silent: true,
                });
                return;
            }

            this.scheduleProcessQueue(delay);
        } finally {
            admission.work?.close();
            setTimeout(() => this.completedDownloads.delete(transfer.id), 0);
            this.requeueOnAbort.delete(transfer.id);
            this.stopLeaseRenewal(transfer.id);
            this.abortControllers.delete(transfer.id);
            if (this.claimTokens.get(transfer.id) === transfer.lease_token) this.claimTokens.delete(transfer.id);
        }
    }

    private async claimQueuedTransfers(
        context: TransferExecutionContext,
        limit: number
    ): Promise<FileTransfer[]> {
        if (limit <= 0) return [];
        const now = Date.now();
        return context.db.transaction('rw', context.db.file_transfers, async () => {
            const expired = await context.db.file_transfers
                .where('[state+workspace_id+lease_expires_at]')
                .between(
                    ['running', context.workspaceId, Dexie.minKey],
                    ['running', context.workspaceId, now], true, true
                )
                .filter(row => this.uploadsEnabled || row.direction === 'download')
                .limit(limit)
                .toArray();
            const queued = await context.db.file_transfers
                .where('[state+workspace_id+retry_at]')
                .between(
                    ['queued', context.workspaceId, Dexie.minKey],
                    ['queued', context.workspaceId, now], true, true
                )
                .filter(row => this.uploadsEnabled || row.direction === 'download')
                .limit(limit)
                .toArray();
            const candidates = [...expired, ...queued].slice(0, limit);
            const claimed: FileTransfer[] = [];
            for (const candidate of candidates) {
                const current = await context.db.file_transfers.get(candidate.id);
                if (!current) continue;
                const queuedAndDue =
                    current.state === 'queued' && (current.retry_at ?? 0) <= now;
                const abandoned =
                    current.state === 'running' && (current.lease_expires_at ?? 0) <= now;
                if (!queuedAndDue && !abandoned) continue;
                const next = this.claim(current);
                await context.db.file_transfers.put(next);
                this.claimTokens.set(next.id, next.lease_token!);
                claimed.push(next);
            }
            return claimed;
        });
    }

    private async scheduleNextPersistedRetry(context: TransferExecutionContext): Promise<void> {
        const now = Date.now();
        const [future, leases] = await Promise.all([context.db.file_transfers
            .where('[state+workspace_id+retry_at]')
            .between(
                ['queued', context.workspaceId, now],
                ['queued', context.workspaceId, Dexie.maxKey]
            )
            .filter(row => this.uploadsEnabled || row.direction === 'download')
            .limit(1)
            .toArray(), context.db.file_transfers
            .where('[state+workspace_id+lease_expires_at]')
            .between(['running', context.workspaceId, now], ['running', context.workspaceId, Dexie.maxKey])
            .filter(row => this.uploadsEnabled || row.direction === 'download')
            .limit(1).toArray()]);
        const next = Math.min(future[0]?.retry_at ?? Infinity, leases[0]?.lease_expires_at ?? Infinity);
        if (Number.isFinite(next)) {
            this.scheduleProcessQueue(Math.max(0, next - now));
        }
    }

    private claim(current: FileTransfer): FileTransfer {
        return { ...current, state: 'running', lease_owner: this.workerId,
            lease_token: createRuntimeUuid(), lease_expires_at: Date.now() + this.leaseDurationMs,
            last_attempt_at: Date.now(), retry_at: 0, updated_at: nowSec() };
    }

    private startLeaseRenewal(id: string, db: Or3DB, token: string): void {
        this.stopLeaseRenewal(id);
        const intervalMs = Math.max(250, Math.floor(this.leaseDurationMs / 3));
        const timer = setInterval(() => {
            void this.renewLease(id, db, token).catch(() => {
                this.abortControllers.get(id)?.abort(leaseLostError());
                this.stopLeaseRenewal(id);
            });
        }, intervalMs);
        this.leaseRenewals.set(id, timer);
    }

    private stopLeaseRenewal(id: string): void {
        const timer = this.leaseRenewals.get(id);
        if (timer) clearInterval(timer);
        this.leaseRenewals.delete(id);
    }

    private async renewLease(id: string, db: Or3DB, token = this.claimTokens.get(id)): Promise<boolean> {
        return db.transaction('rw', db.file_transfers, async () => {
            const current = await db.file_transfers.get(id);
            if (
                !current ||
                current.state !== 'running' ||
                current.lease_owner !== this.workerId || !token || current.lease_token !== token ||
                (current.lease_expires_at ?? 0) <= Date.now()
            ) {
                this.stopLeaseRenewal(id);
                if (this.claimTokens.get(id) === token) this.abortControllers.get(id)?.abort(leaseLostError());
                return false;
            }
            await db.file_transfers.update(id, {
                lease_expires_at: Date.now() + this.leaseDurationMs,
                updated_at: nowSec(),
            });
            return true;
        });
    }

    private scheduleProcessQueue(delayMs: number, immediateDownload = false): void {
        if (!this.workspaceId) return;
        const targetAt = Date.now() + delayMs;
        if (this.processQueueTimeout) {
            if (this.processQueueAt !== null && this.processQueueAt <= targetAt) {
                return;
            }
            clearTimeout(this.processQueueTimeout);
        }
        this.processQueueAt = targetAt;
        const pump = () => {
            this.processQueueTimeout = null;
            this.processQueueAt = null;
            void this.processQueue().catch((error) => {
                if (this.isDatabaseClosedError(error)) {
                    this.rebindDb();
                    if (this.workspaceId) {
                        this.scheduleProcessQueue(50);
                    }
                    return;
                }
                console.error('[storage-transfer-queue] processQueue failed', errorDiagnostics(error));
            });
        };
        const timer = this.processQueueTimeout = setTimeout(pump, delayMs);
        if (immediateDownload) queueMicrotask(() => {
            if (this.processQueueTimeout !== timer) return;
            clearTimeout(timer);
            pump();
        });
    }

    private async doUpload(
        transfer: FileTransfer,
        signal: AbortSignal,
        context: TransferExecutionContext = {
            workspaceId: transfer.workspace_id,
            dbName: this.db.name,
            db: this.db,
        },
        source?: { meta: FileMeta; blob: Blob }
    ): Promise<string> {
        const meta = source?.meta ?? await context.db.file_meta.get(transfer.hash);
        const initialRow = source ? await context.db.file_meta.get(transfer.hash) : meta;
        const blobRow = source ? { blob: source.blob } : await context.db.file_blobs.get(transfer.hash);
        if (!meta || !blobRow?.blob) {
            throw err(
                'ERR_STORAGE_FILE_NOT_FOUND',
                'File metadata or blob missing',
                { tags: { domain: 'storage', stage: 'upload' } }
            );
        }

        const hooks = useHooks();
        const policy = await hooks.applyFilters(
            'storage.files.upload:filter:policy',
            {
                hash: meta.hash,
                mime_type: meta.mime_type,
                size_bytes: meta.size_bytes,
            }
        );
        if (policy === false) {
            throw err('ERR_FILE_VALIDATION', 'Upload rejected by policy', {
                tags: { domain: 'storage', stage: 'upload' },
            });
        }

        await hooks.doAction('storage.files.upload:action:before', {
            hash: meta.hash,
            workspace_id: transfer.workspace_id,
            size_bytes: meta.size_bytes,
        });

        const urlOptions = await hooks.applyFilters(
            'storage.files.url:filter:options',
            {
                hash: meta.hash,
                expiry_ms: DEFAULT_PRESIGN_EXPIRY_MS,
            }
        );

        await this.updateTransfer(transfer.id, {
            bytes_total: meta.size_bytes,
            bytes_done: 0,
        }, context.db, transfer.lease_token);

        const expectedStorageId = isGenerationStorageId(meta.storage_id) ? meta.storage_id : undefined;
        // Direct uploads have no durable retry row. Retry admission only, before
        // sending bytes, so an overlapping billing lease is invisible to the user.
        const presign = await (async () => {
            for (let attempt = 0; ; attempt++) {
                await this.assertTransferActive(transfer, context.db, signal);
                try { return await this.provider.getPresignedUploadUrl({
                    workspaceId: transfer.workspace_id, hash: meta.hash,
                    ...(expectedStorageId ? { expectedStorageId } : {}),
                    mimeType: meta.mime_type, sizeBytes: meta.size_bytes,
                    expiresInMs: urlOptions.expiry_ms, disposition: urlOptions.disposition, signal,
                }); } catch (error) {
                    const metadata = normalizeError(error);
                    if (!source || metadata.status !== 503 || attempt >= 3) throw error;
                    await new Promise<void>((resolve, reject) => {
                        const abort = () => { clearTimeout(timer); reject(signal.reason); };
                        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); },
                            Math.min(10_000, Math.max(250, metadata.retryAfterMs ?? 2_000)));
                        signal.addEventListener('abort', abort, { once: true });
                        if (signal.aborted) abort();
                    });
                }
            }
        })();
        await this.assertTransferActive(transfer, context.db, signal);

        if (expectedStorageId && (!presign.reused || presign.storageId !== expectedStorageId)) {
            throw new Error('The remote file version changed. Refresh before retrying.');
        }
        const managed = isGenerationStorageId(presign.storageId);
        if (managed && !this.provider.commitUpload) throw new Error('Verified Cloud uploads are unavailable.');
        if (presign.reused && (!managed || presign.url !== '')) throw new Error('Invalid Cloud reuse response.');
        const storageId = presign.reused ? presign.storageId! : await this.sendBytes(
            presign, meta, blobRow.blob, transfer, context.db, signal);

        if (this.provider.commitUpload) {
            await this.assertTransferActive(transfer, context.db, signal);
            const current = await context.db.file_meta.get(meta.hash);
            if ((initialRow && !current) || (current?.deleted && initialRow?.deleted !== true) ||
                (managed && current?.storage_id !== initialRow?.storage_id && current?.storage_id !== storageId)) {
                throw createAbortError();
            }
            await this.assertTransferActive(transfer, context.db, signal);
            // Storage commit authors canonical sync metadata without a history
            // envelope. A lost response must not preserve local-only provenance.
            await context.db.transaction('rw', ['sync_state'], () => invalidateFirstBindEligibility(context.db));
            await this.assertTransferActive(transfer, context.db, signal);
            if (!presign.reused) {
                const commit = {
                    workspaceId: transfer.workspace_id,
                    hash: meta.hash,
                    storageId,
                    intentId: presign.intentId,
                    meta: toCommitMeta(managed ? { ...meta, mime_type: normalizeTransferMime(meta.mime_type) } : meta),
                    storageProviderId: this.provider.id,
                    signal,
                };
                try {
                    await this.provider.commitUpload(commit);
                } catch (error) {
                    // Retain neither a signed URL nor a cross-session capability.
                    // Generation-backed storage reconciles through a fresh presign.
                    const failure = normalizeError(error, { source: 'storage' });
                    const transient = failure.status ? [500, 502, 503, 504].includes(failure.status) :
                        error instanceof TypeError || error instanceof SyntaxError ||
                        (error instanceof Error && error.name === 'TimeoutError');
                    if (managed || !this.provider.supports.replayUploadCommit || !presign.intentId ||
                        !transient || failure.retryAfterMs !== undefined || presign.expiresAt <= Date.now() ||
                        signal.aborted || !this.uploadsEnabled || !this.isBoundContextCurrent(context)) throw error;
                    await this.assertTransferActive(transfer, context.db, signal);
                    const live = await context.db.file_meta.get(meta.hash);
                    if (live?.clock !== initialRow?.clock || live?.storage_id !== initialRow?.storage_id ||
                        live?.deleted !== initialRow?.deleted || live?.created_at !== initialRow?.created_at ||
                        !this.uploadsEnabled || !this.isBoundContextCurrent(context) ||
                        (queueInstance === this && getActiveStorageProvider() !== this.provider)) throw error;
                    await this.assertTransferActive(transfer, context.db, signal);
                    await this.provider.commitUpload(commit);
                }
            }
        }

        await this.assertTransferActive(transfer, context.db, signal);
        if (!source) await this.persistUploadMetadata(meta, storageId, context.db, transfer, signal);

        await hooks.doAction('storage.files.upload:action:after', {
            hash: meta.hash,
            workspace_id: transfer.workspace_id,
            storage_id: storageId,
        });
        return storageId;
    }

    private async sendBytes(
        presign: PresignedUrlResult, meta: FileMeta, blob: Blob,
        transfer: FileTransfer, db: Or3DB, signal: AbortSignal,
    ): Promise<string> {
        if (!presign.url) throw new Error('Upload URL missing.');
        // Signed S3 keys are lower-case. Merging a second Content-Type can
        // cause fetch to concatenate the values, invalidating the signature.
        const uploadHeaders = new Headers(presign.headers);
        if (!uploadHeaders.has('content-type')) uploadHeaders.set('content-type', meta.mime_type);
        const managed = isGenerationStorageId(presign.storageId);
        if (managed) {
            const digest = parseHash(meta.hash);
            if (!presign.intentId || resolveUploadMethod(presign) !== 'PUT' ||
                uploadHeaders.get('if-none-match') !== '*' ||
                uploadHeaders.get('content-type') !== normalizeTransferMime(meta.mime_type) ||
                digest?.algorithm !== 'sha256' ||
                uploadHeaders.get('x-amz-checksum-sha256') !==
                    btoa(String.fromCharCode(...digest.hex.match(/../g)!.map(pair => Number.parseInt(pair, 16))))) {
                throw new Error('Invalid immutable Cloud upload authorization.');
            }
        }
        const uploadResponse = await fetch(presign.url, {
            method: resolveUploadMethod(presign),
            headers: uploadHeaders,
            ...(managed ? { credentials: 'omit', redirect: 'error' } as const : {}),
            body: blob,
            signal,
        }).catch((error: unknown) => {
            // A transport can abort its request without aborting this transfer.
            // Retry that interruption with backoff instead of marking the original
            // permanently cancelled. The queue still owns explicit cancellations.
            if (!signal.aborted && isAbortError(error)) {
                throw new DOMException('The upload connection was interrupted.', 'NetworkError');
            }
            throw error;
        });
        await this.assertTransferActive(transfer, db, signal);

        // A lost successful PUT may be retried against the same immutable key.
        // Only the server's independent commit verification can accept its bytes.
        if (!uploadResponse.ok && !(managed && uploadResponse.status === 412)) {
            // 413 Content Too Large - file exceeds storage provider's size limit
            if (uploadResponse.status === 413) {
                const sizeMB = (meta.size_bytes / (1024 * 1024)).toFixed(2);
                throw err(
                    'ERR_FILE_TOO_LARGE',
                    `File too large for storage provider (${sizeMB} MB). ` +
                    `Try compressing the image or using a smaller file.`,
                    { 
                        tags: { domain: 'storage', stage: 'upload' },
                        status: uploadResponse.status,
                        source: 'storage',
                        retryable: false, // Don't retry - permanent failure
                    }
                );
            }
            throw err(
                'ERR_STORAGE_UPLOAD_FAILED',
                `Upload failed (${uploadResponse.status})`,
                { tags: { domain: 'storage', stage: 'upload' }, status: uploadResponse.status, source: 'storage', retryAfterMs: parseRetryAfter(uploadResponse.headers.get('retry-after')) }
            );
        }

        let storageId = presign.storageId;
        if (!storageId) {
            try {
                const payload = (await uploadResponse.json()) as
                    | { storageId?: string; storage_id?: string }
                    | null;
                storageId = payload?.storageId ?? payload?.storage_id;
            } catch {
                storageId = undefined;
            }
        }

        if (!storageId) {
            throw err(
                'ERR_STORAGE_UPLOAD_FAILED',
                'Upload missing storage id',
                { tags: { domain: 'storage', stage: 'upload' } }
            );
        }

        return storageId;
    }

    /** Remote proof can take seconds on a weak connection. Return verified
     * downloads immediately and share them only for this bounded proof pass. */
    private admitAfterDownload(work: PressureAdmission, context: TransferExecutionContext) {
        const { hash, blob } = work.row;
        const retained = [...this.admissions.values()].reduce((n, item) => n + item.row.blob.size, 0);
        if (!this.isBoundContextCurrent(context) || this.admissions.size >= 4 ||
            retained + blob.size > 48 * 1024 * 1024 || this.admissions.has(hash)) {
            work.close();
            return;
        }
        this.admissions.set(hash, work);
        const guard = () => {
            this.assertBoundContext(context);
            if (this.admissions.get(hash) !== work || !isCloudFileStorageEnabled() ||
                (queueInstance === this && getActiveStorageProvider() !== this.provider)) throw createAbortError();
        };
        void work.run(guard).catch(() => { /* Retain every unproven victim. */ }).finally(() => {
            if (this.admissions.get(hash) === work) this.admissions.delete(hash);
            work.close();
        });
    }

    private async doDownload(
        transfer: FileTransfer,
        signal: AbortSignal,
        context: TransferExecutionContext = {
            workspaceId: transfer.workspace_id,
            dbName: this.db.name,
            db: this.db,
        },
        policy?: Promise<FilePolicy | null>,
        repair?: FileBlobRow,
        defer?: (work: PressureAdmission) => void,
    ): Promise<Blob> {
        const meta = await context.db.file_meta.get(transfer.hash);
        if (!meta?.storage_id) {
            throw recoverableTransferError(
                'pending_upload',
                'Remote upload has not been committed yet'
            );
        }

        const hooks = useHooks();
        await hooks.doAction('storage.files.download:action:before', {
            hash: meta.hash,
            workspace_id: transfer.workspace_id,
        });

        const urlOptions = await hooks.applyFilters(
            'storage.files.url:filter:options',
            {
                hash: meta.hash,
                expiry_ms: DEFAULT_PRESIGN_EXPIRY_MS,
            }
        );

        const presign = await this.provider.getPresignedDownloadUrl({
            workspaceId: transfer.workspace_id,
            hash: meta.hash,
            storageId: meta.storage_id,
            mimeType: meta.mime_type,
            expiresInMs: urlOptions.expiry_ms,
            disposition: urlOptions.disposition,
            signal,
        });
        await this.assertTransferActive(transfer, context.db, signal);

        const managed = isGenerationStorageId(meta.storage_id);
        if (managed && presign.storageId !== meta.storage_id) throw new Error('Cloud file version changed.');
        const scopeGeneration = this.scopeGeneration;
        const browserLocation = Reflect.get(globalThis, 'location') as { href: string; origin: string } | undefined;
        let fsDownload = false;
        try {
            const url = new URL(presign.url, browserLocation?.href);
            fsDownload = Boolean(this.accountId && url.origin === browserLocation?.origin && url.pathname === '/api/storage/fs/download');
        } catch { /* Other providers retain the existing full-download behavior. */ }
        let partial = fsDownload ? this.partialDownloads.get(transfer.id) : undefined;
        if (partial && (partial.storageId !== meta.storage_id || partial.hash !== meta.hash)) {
            this.partialDownloads.delete(transfer.id);
            partial = undefined;
        }
        const headers = new Headers(presign.headers);
        if (partial) {
            headers.set('Range', `bytes=${partial.blob.size}-`);
            headers.set('If-Range', partial.etag);
        }
        let response = await fetch(presign.url, {
            method: presign.method ?? 'GET',
            headers,
            credentials: managed ? 'omit' : 'include',
            signal,
        });
        if (partial && (response.status === 416 || (response.status === 206 &&
            (response.headers.get('etag') !== partial.etag ||
             response.headers.get('content-range') !== `bytes ${partial.blob.size}-${partial.total - 1}/${partial.total}` ||
             Number(response.headers.get('content-length')) !== partial.total - partial.blob.size)))) {
            await response.body?.cancel();
            this.partialDownloads.delete(transfer.id);
            partial = undefined;
            // A fresh grant rechecks access before restarting the safe GET.
            const fresh = await this.provider.getPresignedDownloadUrl({
                workspaceId: transfer.workspace_id, hash: meta.hash, storageId: meta.storage_id,
                mimeType: meta.mime_type, expiresInMs: urlOptions.expiry_ms,
                disposition: urlOptions.disposition, signal,
            });
            await this.assertTransferActive(transfer, context.db, signal);
            response = await fetch(fresh.url, { method: fresh.method ?? 'GET', headers: fresh.headers, credentials: 'include', signal });
        }
        if (signal.aborted) {
            await response.body?.cancel();
            throw createAbortError();
        }

        if (!response.ok) {
            if ([401, 403, 404, 410, 416].includes(response.status)) this.partialDownloads.delete(transfer.id);
            if (response.status === 404 || response.status === 410) {
                throw recoverableTransferError(
                    'remote_missing',
                    'Remote object is temporarily missing and requires reconciliation'
                );
            }
            throw err(
                'ERR_STORAGE_DOWNLOAD_FAILED',
                `Download failed (${response.status})`,
                { tags: { domain: 'storage', stage: 'download' }, status: response.status, source: 'storage', retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) }
            );
        }

        // FS downloads may omit Content-Type; treat missing/octet-stream as trusting file_meta.
        const responseMime = response.headers.get('content-type');
        const actualMime = responseMime
            ? normalizeTransferMime(responseMime)
            : '';
        const expectedMime = normalizeTransferMime(meta.mime_type);
        const fileKind = (meta as { kind?: string }).kind;
        const expectedMimeCanBeActive =
            fileKind === 'file'
                ? false
                : fileKind === 'pdf'
                    ? expectedMime === 'application/pdf'
                    : fileKind === 'image'
                        ? isSupportedRasterMimeType(expectedMime)
                        : isSupportedRasterMimeType(expectedMime) ||
                            expectedMime === 'application/pdf';
        const mimeTrusted =
            !actualMime ||
            actualMime === 'application/octet-stream' ||
            actualMime === expectedMime;
        if (!mimeTrusted) {
            this.partialDownloads.delete(transfer.id);
            await response.body?.cancel();
            throw err(
                'ERR_STORAGE_DOWNLOAD_FAILED',
                'Downloaded object content-type mismatch',
                { tags: { domain: 'storage', stage: 'download' }, retryable: false }
            );
        }
        const blobMime =
            actualMime && actualMime !== 'application/octet-stream'
                ? expectedMimeCanBeActive
                    ? responseMime!
                    : DEFAULT_FILE_MIME_TYPE
                : expectedMimeCanBeActive
                    ? meta.mime_type
                    : DEFAULT_FILE_MIME_TYPE;

        const maxBytes = isCloudFileStorageConfigured() ? Math.max(this.maxDownloadBytes, meta.size_bytes) : this.maxDownloadBytes;
        const { blob, bytesTotal } = fsDownload
            ? await this.readResumableDownload(response, transfer, context.db, maxBytes, blobMime, signal, scopeGeneration, meta.storage_id, partial)
            : await this.readBlobWithProgress(response, transfer.id, context.db, maxBytes, blobMime, signal, transfer.lease_token);
        this.partialDownloads.delete(transfer.id);
        await this.updateTransfer(transfer.id, {
            bytes_total: bytesTotal,
            bytes_done: bytesTotal,
        }, context.db, transfer.lease_token);

        const parsed = parseHash(meta.hash);
        if (!parsed) {
            throw err(
                'ERR_STORAGE_DOWNLOAD_FAILED',
                'Invalid hash format for verification',
                { tags: { domain: 'storage', stage: 'download' } }
            );
        }

        const computedHex = await computeHashHex(blob, parsed.algorithm);
        await this.assertTransferActive(transfer, context.db, signal);
        if (computedHex !== parsed.hex) {
            throw err(
                'ERR_STORAGE_DOWNLOAD_FAILED',
                'Downloaded blob hash mismatch',
                { tags: { domain: 'storage', stage: 'download' } }
            );
        }

        if (isCloudFileStorageConfigured()) {
            // Only the executing tab can hand verified bytes directly to previews.
            // Keep the lease, durable completion and other waiters on the normal path.
            this.assertBoundContext(context);
            if (!signal.aborted && isCloudFileStorageEnabled() &&
                (queueInstance !== this || getActiveStorageProvider() === this.provider)) {
                for (const waiter of this.waiters.get(transfer.id) ?? []) {
                    if (!waiter.verified) continue;
                    clearTimeout(waiter.timeout);
                    this.removeWaiter(transfer.id, waiter);
                    waiter.verified(blob);
                    waiter.resolve();
                }
            }
            try {
                const settings = await (policy ?? loadFilePolicy(context.workspaceId, signal));
                this.assertBoundContext(context);
                const maintenance = isCloudFileStorageEnabled();
                if (settings) await cacheDownloadedFile(context.db, context.workspaceId, this.provider.id, meta.hash, meta.storage_id, blob, settings,
                    async () => {
                        this.assertBoundContext(context);
                        if ((maintenance && !isCloudFileStorageEnabled()) ||
                            (queueInstance === this && getActiveStorageProvider() !== this.provider)) throw createAbortError();
                        await this.assertTransferActive(transfer, context.db, signal);
                        this.assertBoundContext(context);
                    }, maintenance ? this.provider : undefined, repair, meta.clock, defer);
            } catch {
                await this.assertTransferActive(transfer, context.db, signal);
                // The verified download is usable even when cache admission fails.
            }
        } else if (!repair) {
            await context.db.transaction('rw', context.db.file_blobs, context.db.file_transfers, async () => {
                await this.assertTransferActive(transfer, context.db, signal);
                await context.db.file_blobs.put({ hash: meta.hash, blob });
            });
        }

        await hooks.doAction('storage.files.download:action:after', {
            hash: meta.hash,
            workspace_id: transfer.workspace_id,
            size_bytes: bytesTotal,
        });
        return blob;
    }

    private async readResumableDownload(
        response: Response, transfer: FileTransfer, db: Or3DB, maxBytes: number,
        mime: string, signal: AbortSignal, scopeGeneration: number, storageId: string,
        partial?: PartialDownload,
    ): Promise<{ blob: Blob; bytesTotal: number }> {
        const etag = response.headers.get('etag');
        const length = Number(response.headers.get('content-length'));
        if (partial && response.status === 206) {
            const expected = `bytes ${partial.blob.size}-${partial.total - 1}/${partial.total}`;
            if (etag !== partial.etag || response.headers.get('content-range') !== expected || length !== partial.total - partial.blob.size) {
                this.partialDownloads.delete(transfer.id);
                await response.body?.cancel();
                throw err('ERR_STORAGE_DOWNLOAD_FAILED', 'Invalid resumed download response', { tags: { domain: 'storage', stage: 'download' } });
            }
        } else if (response.status === 200) {
            this.partialDownloads.delete(transfer.id);
            partial = undefined;
        } else {
            this.partialDownloads.delete(transfer.id);
            await response.body?.cancel();
            throw err('ERR_STORAGE_DOWNLOAD_FAILED', 'Unexpected partial download response', { tags: { domain: 'storage', stage: 'download' } });
        }
        const total = partial?.total ?? length;
        const browserLocation = Reflect.get(globalThis, 'location') as { origin: string } | undefined;
        const resumable = Boolean(response.body && etag && /^"[^"\s]+"$/.test(etag) &&
            Number.isSafeInteger(total) && total > 0 && total <= maxBytes && total <= MAX_PARTIAL_DOWNLOAD_BYTES &&
            (partial || response.headers.get('accept-ranges')?.toLowerCase() === 'bytes') &&
            (!response.url || new URL(response.url).origin === browserLocation?.origin));
        if (!resumable) {
            if (partial) {
                this.partialDownloads.delete(transfer.id);
                await response.body?.cancel();
                throw err('ERR_STORAGE_DOWNLOAD_FAILED', 'Untrusted resumed download response', { tags: { domain: 'storage', stage: 'download' } });
            }
            return this.readBlobWithProgress(response, transfer.id, db, maxBytes, mime, signal, transfer.lease_token);
        }

        const reader = response.body!.getReader();
        const chunks: BlobPart[] = partial ? [partial.blob] : [];
        let received = partial?.blob.size ?? 0;
        let lastUpdate = 0;
        const abort = () => { void reader.cancel('transfer aborted').catch(() => {}); };
        signal.addEventListener('abort', abort, { once: true });
        try {
            for (;;) {
                signal.throwIfAborted();
                const { done, value } = await reader.read();
                signal.throwIfAborted();
                if (done) break;
                received += value.byteLength;
                if (received > total) throw new Error('Download exceeds declared length');
                chunks.push(Uint8Array.from(value).buffer);
                if (Date.now() - lastUpdate > 200) {
                    await this.updateTransfer(transfer.id, { bytes_done: received, bytes_total: total }, db, transfer.lease_token);
                    lastUpdate = Date.now();
                }
            }
            if (received !== total) throw new Error('Download ended before declared length');
            return { blob: new Blob(chunks, { type: mime }), bytesTotal: total };
        } catch (error) {
            await reader.cancel().catch(() => {});
            if ((error as Error | undefined)?.name !== 'LeaseLostError' && received > 0 && received < total && this.scopeGeneration === scopeGeneration &&
                (!signal.aborted || this.requeueOnAbort.has(transfer.id))) {
                const blob = new Blob(chunks);
                this.partialDownloads.delete(transfer.id);
                let used = [...this.partialDownloads.values()].reduce((sum, item) => sum + item.blob.size, 0);
                while (used + blob.size > MAX_PARTIAL_DOWNLOAD_BYTES && this.partialDownloads.size) {
                    const oldest = this.partialDownloads.keys().next().value!;
                    used -= this.partialDownloads.get(oldest)!.blob.size;
                    this.partialDownloads.delete(oldest);
                }
                this.partialDownloads.set(transfer.id, { blob, etag: etag!, total, storageId, hash: transfer.hash });
            }
            throw error;
        } finally {
            signal.removeEventListener('abort', abort);
            reader.releaseLock();
        }
    }

    private async readBlobWithProgress(
        response: Response,
        transferId: string,
        db: Or3DB = this.db,
        maxBytes = this.maxDownloadBytes,
        mimeType = response.headers.get('content-type') ?? '',
        signal?: AbortSignal,
        claimToken?: string,
    ): Promise<{ blob: Blob; bytesTotal: number }> {
        if (signal?.aborted) {
            await response.body?.cancel();
            throw createAbortError();
        }
        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > maxBytes) {
            await response.body?.cancel();
            throw err('ERR_STORAGE_DOWNLOAD_FAILED', 'Download exceeds configured byte limit', {
                tags: { domain: 'storage', stage: 'download' },
                retryable: false,
            });
        }
        if (!response.body) {
            const blob = await response.blob();
            if (blob.size > maxBytes) {
                throw err('ERR_STORAGE_DOWNLOAD_FAILED', 'Download exceeds configured byte limit', {
                    tags: { domain: 'storage', stage: 'download' },
                    retryable: false,
                });
            }
            return { blob, bytesTotal: contentLength || blob.size };
        }

        const reader = response.body.getReader();
        const abortReader = () => {
            void reader.cancel('transfer aborted').catch(() => {});
        };
        signal?.addEventListener('abort', abortReader, { once: true });
        let received = 0;
        let lastUpdate = 0;
        const UPDATE_INTERVAL_MS = 200; // Update every 200ms max

        // Use a TransformStream approach to avoid double buffering
        // Stream chunks directly into a new Response for blob conversion
        const stream = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                if (signal?.aborted) {
                    await reader.cancel('transfer aborted');
                    controller.error(createAbortError());
                    return;
                }
                const { done, value } = await reader.read();
                if (signal?.aborted) {
                    await reader.cancel('transfer aborted');
                    controller.error(createAbortError());
                    return;
                }
                if (done) {
                    // Final update on completion
                    await this.updateTransfer(transferId, {
                        bytes_done: received,
                        bytes_total: contentLength || received,
                    }, db, claimToken);
                    controller.close();
                    return;
                }

                received += value.byteLength;
                if (received > maxBytes) {
                    await reader.cancel('download byte limit exceeded');
                    controller.error(err(
                        'ERR_STORAGE_DOWNLOAD_FAILED',
                        'Download exceeds configured byte limit',
                        { tags: { domain: 'storage', stage: 'download' }, retryable: false }
                    ));
                    return;
                }

                const now = Date.now();
                if (now - lastUpdate > UPDATE_INTERVAL_MS) {
                    await this.updateTransfer(transferId, {
                        bytes_done: received,
                        bytes_total: contentLength || received,
                    }, db, claimToken);
                    lastUpdate = now;
                }

                controller.enqueue(value);
            },
        });

        try {
            const blob = await new Response(stream, {
                headers: mimeType ? { 'content-type': mimeType } : undefined,
            }).blob();
            if (signal?.aborted) throw createAbortError();
            return { blob, bytesTotal: contentLength || blob.size };
        } finally {
            signal?.removeEventListener('abort', abortReader);
        }
    }

    private async persistUploadMetadata(
        meta: FileMeta,
        storageId: string,
        db: Or3DB,
        transfer: FileTransfer,
        signal: AbortSignal,
    ): Promise<void> {
        await db.transaction(
            'rw',
            getWriteTxTableNames(db, 'file_meta', { include: ['file_transfers'] }),
            async () => {
                await this.assertTransferActive(transfer, db, signal);
                const existing = await db.file_meta.get(meta.hash);
                if (!existing || existing.deleted) return;
                if (isGenerationStorageId(storageId) && existing.storage_id !== meta.storage_id &&
                    existing.storage_id !== storageId) throw createAbortError();
                await db.file_meta.put({
                    ...existing,
                    ...(isGenerationStorageId(storageId) ? { mime_type: normalizeTransferMime(meta.mime_type) } : {}),
                    storage_id: storageId,
                    storage_provider_id: this.provider.id,
                    updated_at: nowSec(),
                    clock: nextClock(existing.clock),
                });
            });
    }

    private async updateTransfer(
        id: string,
        patch: Partial<FileTransfer>,
        db: Or3DB = this.db,
        claimToken?: string,
    ): Promise<void> {
        // Direct uploads/downloads have no durable row to mutate.
        if (!claimToken) return;
        await db.transaction('rw', db.file_transfers, async () => {
            await this.assertClaim(id, claimToken, db);
            await db.file_transfers.update(id, {
                ...patch,
                updated_at: nowSec(),
            });
        });
    }

    private async assertClaim(id: string, token: string, db: Or3DB): Promise<void> {
        const row = await db.file_transfers.get(id);
        if (!row || row.state !== 'running' || row.lease_owner !== this.workerId ||
            row.lease_token !== token || (row.lease_expires_at ?? 0) <= Date.now()) throw leaseLostError();
    }

    private async assertTransferActive(transfer: FileTransfer, db: Or3DB, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        if (transfer.lease_token) await this.assertClaim(transfer.id, transfer.lease_token, db);
        signal.throwIfAborted();
    }

    private async safeUpdateTransfer(
        id: string,
        patch: Partial<FileTransfer>,
        db: Or3DB = this.db,
        claimToken?: string,
    ): Promise<boolean> {
        try {
            await this.updateTransfer(id, patch, db, claimToken);
            return true;
        } catch (error) {
            if ((error as Error | undefined)?.name === 'LeaseLostError') return false;
            if (!this.isDatabaseClosedError(error)) {
                throw error;
            }
            this.rebindDb();
            return false;
        }
    }

    private async cleanupOldTransfers(): Promise<void> {
        const now = Date.now();
        if (now - this.lastCleanupAt < TRANSFER_CLEANUP_INTERVAL_MS) {
            return;
        }
        this.lastCleanupAt = now;

        const cutoff = nowSec() - TRANSFER_RETENTION_SEC;
        await this.db.file_transfers
            .where('[state+created_at]')
            .between(['done', 0], ['done', cutoff])
            .delete();
        // Failed uploads remain visible and protect their staging originals.
    }

    private getBackoffDelay(attempt: number): number {
        const delay = Math.min(this.backoffBaseMs * Math.pow(2, attempt - 1), this.backoffMaxMs);
        // Spread clients across the retry window without exceeding the local cap.
        return Math.min(Math.round(delay * (0.75 + Math.random() * 0.5)), this.backoffMaxMs);
    }

    private rebindDb(): void {
        if (!this.dbResolver) return;
        this.db = this.dbResolver();
    }

    private async requeueTransferAfterDatabaseClose(
        transfer: FileTransfer,
        context: TransferExecutionContext
    ): Promise<void> {
        const recoveryDb = this.workspaceDbResolver(context.workspaceId);
        await this.safeUpdateTransfer(transfer.id, {
            state: 'queued',
            retry_at: 0,
            last_error: undefined,
            lease_owner: undefined,
            lease_expires_at: undefined,
            lease_token: undefined,
        }, recoveryDb, transfer.lease_token);
        if (this.workspaceId === context.workspaceId) {
            this.db = recoveryDb;
        } else {
            this.rebindDb();
        }
    }

    private isDatabaseClosedError(error: unknown): boolean {
        if (!error || typeof error !== 'object') return false;
        const name = (error as { name?: unknown }).name;
        if (name === 'DatabaseClosedError') return true;
        const message = (error as { message?: unknown }).message;
        return typeof message === 'string' && message.includes('Database has been closed');
    }

    private resolveWaiters(id: string) {
        const waiters = this.waiters.get(id);
        if (!waiters) return;
        waiters.forEach((waiter) => {
            clearTimeout(waiter.timeout);
            waiter.unsubscribe?.();
            waiter.resolve();
        });
        this.waiters.delete(id);
    }

    private rejectWaiters(id: string, error: unknown) {
        const waiters = this.waiters.get(id);
        if (!waiters) return;
        const rejection =
            error instanceof Error ? error : new Error(String(error));
        waiters.forEach((waiter) => {
            clearTimeout(waiter.timeout);
            waiter.unsubscribe?.();
            waiter.reject(rejection);
        });
        this.waiters.delete(id);
    }

    private removeWaiter(id: string, waiter: TransferWaiter): void {
        const waiters = this.waiters.get(id);
        if (!waiters) return;
        waiter.unsubscribe?.();
        const remaining = waiters.filter((candidate) => candidate !== waiter);
        if (remaining.length) this.waiters.set(id, remaining);
        else this.waiters.delete(id);
    }
}

let queueInstance: FileTransferQueue | null = null;

/**
 * Purpose:
 * Return the singleton FileTransferQueue instance for the current client session.
 *
 * Constraints:
 * - Client-only; returns null in SSR
 */
export function getStorageTransferQueue(): FileTransferQueue | null {
    if (!import.meta.client) return null;
    if (queueInstance) return queueInstance;

    const provider = getActiveStorageProvider();
    if (!provider) return null;

    queueInstance = new FileTransferQueue(getDb(), provider, {
        dbResolver: getDb,
    });
    return queueInstance;
}
