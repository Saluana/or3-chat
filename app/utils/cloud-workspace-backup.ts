import { getActiveWorkspaceId, getDb, getWorkspaceGeneration } from '~/db/client';
import { getCachedSessionContext, getCachedSessionPayload } from '~/composables/auth/useSessionContext';
import type { useSessionContext } from '~/composables/auth/useSessionContext';
import { createGatewayWorkspaceApi } from '~/core/workspace/gateway-workspace-api';
import { createGatewaySyncProvider } from '~/core/sync/providers/gateway-sync-provider';
import { changedHistoryFromError } from '~/core/sync/history-incarnation';
import { generateHLC, getDeviceId } from '~/core/sync/hlc';
import { getStorageTransferQueue } from '~/core/storage/transfer-queue';
import { getActiveStorageProvider } from '~/core/storage/provider-registry';
import { FileMetaSchema, type FileMeta } from '~/db/schema';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { ARCHIVE_TABLES, CloudBackupError, createCloudBackupStreamCheck, readCloudBackupRows, scanCloudBackup } from '~~/shared/storage/workspace-archive';
import { MAX_SYNC_PUSH_BATCH_BYTES, syncJsonByteLength } from '~~/shared/sync/schemas';
import { prepareSyncWrite, SyncWriteError } from '~~/shared/sync/prepare-sync-write';
import type { PendingOp } from '~~/shared/sync/types';
import { MAX_AUTOMATIC_RETRY_MS, normalizeError } from '~~/shared/errors';
import { loadFilePolicy } from '~/core/storage/file-policy';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { hasExplorerSemantics } from '~~/shared/explorer/sync-contract';

type BackupWriter = { write(chunk: Uint8Array<ArrayBuffer>): Promise<unknown>; close(): Promise<unknown>; abort(reason?: unknown): Promise<unknown> };
const HISTORY_CHANGED = 'Server history changed during restore. Retry with a fresh workspace.';

async function retryRateLimit<T>(operation: () => Promise<T>, assertCurrent: () => void): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        assertCurrent();
        try { return await operation(); }
        catch (error) {
            const metadata = normalizeError(error);
            if (metadata.status !== 429 || attempt >= 4) throw error;
            const deadline = Date.now() + Math.min(MAX_AUTOMATIC_RETRY_MS, Math.max(1_000, metadata.retryAfterMs ?? 60_000));
            while (Date.now() < deadline) { assertCurrent(); await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now()))); }
        }
    }
}

function captureOrigin(generation = getWorkspaceGeneration()) {
    const session = getCachedSessionContext();
    const workspaceId = session?.workspace?.id;
    const subject = session?.user?.id;
    const db = getDb();
    if (!session?.authenticated || !workspaceId || !subject || getActiveWorkspaceId() !== workspaceId) throw new CloudBackupError('Cloud workspace is not ready.');
    return { workspaceId, subject, db, generation, assertCurrent() {
        const current = getCachedSessionContext();
        if (getWorkspaceGeneration() !== generation || !current?.authenticated || current.user?.id !== subject || current.workspace?.id !== workspaceId || getDb() !== db || getActiveWorkspaceId() !== workspaceId) {
            throw new CloudBackupError('Account or workspace changed during backup. Please retry.');
        }
    } };
}

function writeFailed(cause: unknown): never {
    // A cancelled download stays a cancellation, not a failure.
    if ((cause as { name?: unknown } | null)?.name === 'AbortError') throw cause;
    throw new CloudBackupError('The backup file could not be saved. Delete the incomplete file, check free disk space, and export again.', { cause });
}

/** Only canonical, fully uploaded data can be represented by a Cloud snapshot. */
export async function exportCloudWorkspace(createWriter: () => Promise<BackupWriter>, generation?: number): Promise<void> {
    const origin = captureOrigin(generation);
    origin.assertCurrent();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let writer: BackupWriter | undefined;
    const check = createCloudBackupStreamCheck();
    try {
        const deadline = Date.now() + 30_000;
        for (;;) {
            origin.assertCurrent();
            const [ops, uploads] = await Promise.all([
                origin.db.pending_ops.filter(op => op.status !== 'applied' && op.status !== 'discarded').count(),
                origin.db.file_transfers.filter(transfer => transfer.direction === 'upload' && transfer.state !== 'done').count(),
            ]);
            if (!ops && !uploads && !getStorageTransferQueue()?.hasDirectUploads()) break;
            if (Date.now() >= deadline) throw new CloudBackupError('Backup is waiting for sync or uploads. Resolve unfinished transfers and retry; local originals have been kept.');
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        origin.assertCurrent();
        const response = await fetch(`/api/workspaces/backup?workspaceId=${encodeURIComponent(origin.workspaceId)}`, { cache: 'no-store', headers: { 'x-or3-account-id': origin.subject } });
        origin.assertCurrent();
        if (response.status === 409) {
            const detail = await response.json().catch(() => null) as { data?: { code?: unknown } } | null;
            if (detail?.data?.code === 'UNAVAILABLE_RECORDS') {
                throw new CloudBackupError('Backup incomplete. Recover unavailable workspace records and retry.');
            }
            throw new CloudBackupError('A workspace file, including possibly a file in Trash, has incomplete or incompatible Cloud storage metadata. Contact your administrator to inspect the file and its original.');
        }
        if (!response.ok || !response.body) throw new CloudBackupError('Cloud backup could not start. Check sync and storage availability.');
        reader = response.body.getReader();
        writer = await createWriter();
        origin.assertCurrent();
        for (;;) {
            origin.assertCurrent();
            const { done, value } = await reader.read();
            origin.assertCurrent();
            if (done) break;
            check.write(value);
            await writer.write(value.slice()).catch(writeFailed);
        }
        check.finish();
        await writer.close().catch(writeFailed);
        origin.assertCurrent();
    } catch (error) { await writer?.abort(error).catch(() => {}); throw error; }
    finally { await reader?.cancel().catch(() => {}); }
}

/** Validate first, then restore through existing authorized upload and sync contracts. */
export async function restoreCloudWorkspace(file: Blob, session: ReturnType<typeof useSessionContext>, onProgress: (value: number) => void, generation?: number): Promise<void> {
    const origin = captureOrigin(generation);
    origin.assertCurrent();
    const originals: Array<{ hash: string; body: Blob }> = [];
    const metadata = new Map<string, FileMeta>();
    let rowCount = 0;
    const scan = { containsExplorer: false };
    function restorePayload(table: string, row: Record<string, unknown>, clock: number) {
        const payload: Record<string, unknown> = { ...row, clock, deleted: false };
        delete payload.hlc; delete payload.op_id; delete payload.server_version;
        delete payload.workspace_id;
        if (table === 'notifications') payload.user_id = origin.subject;
        return payload;
    }
    const meta = await scanCloudBackup(file, async frame => {
        origin.assertCurrent();
        if (frame.header.type === 'row') {
            const table = frame.header.table;
            const payload = restorePayload(table, frame.row!, 1);
            try {
                prepareSyncWrite({
                    tableName: table, pk: String(table === 'file_meta' ? payload.hash : payload.id),
                    operation: 'put', payload,
                    stamp: { deviceId: getDeviceId(), opId: createRuntimeUuid(), clock: 1, hlc: generateHLC() },
                });
            } catch (cause) {
                if (!(cause instanceof SyncWriteError)) throw cause;
                throw new CloudBackupError(`Cannot restore a record in ${table}. ${cause.message}. No workspace was created.`, { cause });
            }
            rowCount++;
            scan.containsExplorer ||= hasExplorerSemantics(frame.header.table, String(frame.row?.id), frame.row);
            if (frame.header.table === 'file_meta') {
                const row = FileMetaSchema.parse(frame.row);
                metadata.set(row.hash, row);
            }
        } else if (frame.header.type === 'file') originals.push({ hash: frame.header.hash, body: frame.body });
    });
    origin.assertCurrent();
    if (scan.containsExplorer && getCachedSessionPayload()?.explorerCapability !== 'v1') {
        throw new CloudBackupError('This backup contains folders. Update the sync provider before restoring it.');
    }
    const largestFile = originals.reduce((largest, original) => Math.max(largest, original.body.size), 0);
    if (largestFile > 1024 * 1024 * 1024) throw new CloudBackupError('A backup original exceeds the supported 1 GiB Cloud upload limit. No workspace was created.');
    const api = createGatewayWorkspaceApi(origin.subject);
    const name = `${meta.workspaceName.replace(/(?: \(restored\))+$/, '').slice(0, 75)} (restored)`;
    let targetId: string | undefined;
    let switched = false;
    let destinationGeneration: number | undefined;
    try {
        const target = await api.create({ name: `${name} — incomplete`, description: 'Restoring a Cloud workspace backup.', restore: true });
        targetId = target.id;
        origin.assertCurrent();
        await api.setActive({ id: target.id });
        switched = true;
        await session.refresh();
        const deadline = Date.now() + 10_000;
        for (;;) {
            const current = getCachedSessionContext();
            if (!current?.authenticated || current.user?.id !== origin.subject || current.workspace?.id !== target.id) {
                throw new CloudBackupError('Account or workspace changed during restore.');
            }
            if (getActiveWorkspaceId() === target.id && (originals.length === 0 || getStorageTransferQueue()?.getWorkspaceId() === target.id)) {
                const db = getDb();
                const guard = await db.sync_state.get('sync_history');
                // First bootstrap replaces the unbound handle. Capture the
                // destination only after that handoff, before starting uploads.
                if (db === getDb() && guard?.phase === 'ready' && guard.historyIncarnation && db.syncHistoryAtOpen === guard.historyIncarnation) break;
            }
            if (Date.now() >= deadline) throw new CloudBackupError('Restored workspace is not ready.');
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const destination = captureOrigin();
        destinationGeneration = destination.generation;
        if (destination.subject !== origin.subject || destination.workspaceId !== target.id) throw new CloudBackupError('Account changed during restore.');
        const queue = getStorageTransferQueue();
        const provider = getActiveStorageProvider();
        if (originals.length > 0 && (!queue || !provider?.commitUpload)) throw new CloudBackupError('Verified Cloud uploads are unavailable.');
        const policy = originals.length ? await loadFilePolicy(target.id) : null;
        destination.assertCurrent();
        if (policy && largestFile > policy.maxUploadBytes) {
            // The restoring user owns this new workspace. Admit its verified originals.
            await $fetch<void, '/api/admin/workspace/file-policy'>('/api/admin/workspace/file-policy', { method: 'POST', headers: ADMIN_HEADERS,
                body: { workspaceId: target.id, policy: { ...policy, maxUploadBytes: largestFile } } });
            destination.assertCurrent();
        }
        const rebound = new Map<string, FileMeta>();
        let completed = 0;
        for (const original of originals) {
            destination.assertCurrent();
            const row = metadata.get(original.hash)!;
            // The backup File is the durable source. Never stage its originals in IndexedDB.
            rebound.set(row.hash, await retryRateLimit(() => queue!.uploadDirect(
                { ...row, storage_id: undefined, storage_provider_id: undefined }, original.body,
                { db: destination.db, workspaceId: target.id }, destination.assertCurrent), destination.assertCurrent));
            destination.assertCurrent();
            onProgress(Math.round(++completed / (originals.length + rowCount || 1) * 100));
        }
        const sync = createGatewaySyncProvider();
        // Native upload commits already authored metadata in the destination.
        // Restore must advance those revisions, never reset their clocks.
        const clocks = new Map<string, number>();
        let pageToken: string | undefined;
        let historyIncarnation: string | null = null;
        do {
            destination.assertCurrent();
            const page = await retryRateLimit(() => sync.snapshot!({ scope: { workspaceId: target.id, principalId: destination.subject },
                historyIncarnation, tables: [...ARCHIVE_TABLES], pageSize: 200, pageToken }), destination.assertCurrent);
            destination.assertCurrent();
            if (!page.historyIncarnation || (historyIncarnation !== null && page.historyIncarnation !== historyIncarnation)) {
                throw new CloudBackupError(HISTORY_CHANGED);
            }
            historyIncarnation = page.historyIncarnation;
            for (const item of page.items) clocks.set(`${item.tableName}:${item.pk}`, item.revision.clock + 1);
            pageToken = page.nextPageToken ?? undefined;
        } while (pageToken);
        let ops: PendingOp[] = [];
        let bytes = 0;
        const flush = async () => {
            if (!ops.length) return;
            destination.assertCurrent();
            const result = await retryRateLimit(() => sync.push({ scope: { workspaceId: target.id, principalId: destination.subject }, historyIncarnation, ops }), destination.assertCurrent);
            destination.assertCurrent();
            if (result.historyIncarnation !== historyIncarnation) throw new CloudBackupError(HISTORY_CHANGED);
            if (result.results.some(item => !item.success || item.applied !== true)) throw new CloudBackupError('Some restored records were not applied.');
            completed += ops.filter(op => op.operation === 'put').length; ops = []; bytes = 0;
            onProgress(Math.round(completed / (originals.length + rowCount || 1) * 100));
        };
        const enqueue = async (op: PendingOp) => {
            prepareSyncWrite(op);
            // Include scope, history and delimiters, with room for gateway capability fields.
            const overhead = syncJsonByteLength({ scope: { workspaceId: target.id, principalId: destination.subject }, historyIncarnation, ops: [] }) + 1024;
            const size = syncJsonByteLength(op) + 1;
            if (overhead + size > MAX_SYNC_PUSH_BATCH_BYTES) throw new CloudBackupError('A restored record exceeds the sync batch limit.');
            if (ops.length >= 50 || overhead + bytes + size > MAX_SYNC_PUSH_BATCH_BYTES) await flush();
            ops.push(op); bytes += size;
        };
        for await (const { table, row } of readCloudBackupRows(file)) {
            destination.assertCurrent();
            const pk = String(table === 'file_meta' ? row.hash : row.id);
            const clock = clocks.get(`${table}:${pk}`) ?? 1;
            const payload = restorePayload(table, table === 'file_meta' ? rebound.get(pk)! : row, clock);
            const opId = createRuntimeUuid();
            const op: PendingOp = { id: opId, tableName: table, operation: 'put', pk,
                payload, stamp: { deviceId: getDeviceId(), opId, clock, hlc: generateHLC() }, createdAt: Date.now(), attempts: 0, status: 'pending' };
            await enqueue(op);
            if (row.deleted === true) {
                // Preserve the full metadata, then soft-delete it through the
                // sync protocol. A deleted flag on a put is not a portable delete.
                const deleteId = createRuntimeUuid();
                await enqueue({ ...op, id: deleteId, operation: 'delete', payload: undefined,
                    stamp: { ...op.stamp, opId: deleteId, clock: clock + 1, hlc: generateHLC() } });
            }
        }
        await flush();
        destination.assertCurrent();
        await api.update({ id: target.id, name, description: 'Restored from a verified Cloud backup.' });
        destination.assertCurrent();
        await session.refresh();
        destination.assertCurrent();
        onProgress(100);
    } catch (error) {
        // Preserve both workspaces. Do not redirect a user who deliberately switched accounts/workspaces.
        const current = getCachedSessionContext();
        if (switched && current?.user?.id === origin.subject && current.workspace?.id === targetId &&
            (destinationGeneration === undefined || destinationGeneration === getWorkspaceGeneration())) {
            await api.setActive({ id: origin.workspaceId }).then(() => session.refresh()).catch(() => {});
        }
        const reason = changedHistoryFromError(error) ? ` ${HISTORY_CHANGED}` : error instanceof CloudBackupError ? ` ${error.message}` : '';
        const recovery = targetId
            ? `Check your workspace list for "${name}" or its incomplete copy before retrying.`
            : 'Check your workspace list for an incomplete copy before retrying.';
        throw new CloudBackupError(`Restore did not finish. Your source and backup are safe. ${recovery}${reason}`, { cause: error });
    }
}
