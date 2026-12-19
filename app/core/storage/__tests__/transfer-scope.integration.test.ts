import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { beforeEach, afterEach, it, vi, expect } from 'vitest';
import { setActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { softDeleteFile, restoreMany } from '~/db/files';
import { getWriteTxTableNames } from '~/db/util';
import { useHooks } from '~/core/hooks/useHooks';
import { NotificationService } from '~/core/notifications/notification-service';
import { OutboxManager } from '~/core/sync/outbox-manager';
import { getHookBridge, _resetHookBridge } from '~/core/sync/hook-bridge';
import { prepareSyncWrite } from '~~/shared/sync/prepare-sync-write';
import { FULL_HISTORY_PULL_RETENTION, type PushBatch } from '~~/shared/sync/types';
import type { FileTransfer } from '~~/shared/storage/types';
import * as queues from '../transfer-queue';
import * as generations from '../generation';
import { createGatewayStorageProvider } from '../providers/gateway-storage-provider';

const session = vi.hoisted(() => ({ authenticated: true, user: { id: 'A' }, workspace: { id: '' }, role: 'editor' }));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => session }));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({
    doAction: async () => {}, applyFilters: async (_name: string, value: unknown) => value,
}) }));
vi.mock('../file-policy', () => ({
    isCloudFileStorageEnabled: () => true, isCloudFileStorageConfigured: () => true, loadFilePolicy: async () => null,
}));

const hash = 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const file = { hash, name: 'hello.txt', kind: 'file' as const, mime_type: 'text/plain', size_bytes: 5,
    ref_count: 0, created_at: 1, updated_at: 1, deleted: false, clock: 1 };
const signed = 'https://storage.invalid/upload';
const push = vi.fn(async ({ ops }: PushBatch) => {
    for (const op of ops) prepareSyncWrite(op);
    return { historyIncarnation: 'I', serverVersion: 1, results: ops.map(op =>
        ({ opId: op.stamp.opId, success: true, applied: true, serverVersion: 1 })) };
});
let db: Or3DB;
let queue: queues.FileTransferQueue;
let outbox: OutboxManager;
let storageId: string;
let transfer: FileTransfer;
type Pump = { running: Set<string>; processQueue(): Promise<void>; scheduleProcessQueue(delay: number): void;
    claimQueuedTransfers(...args: unknown[]): Promise<FileTransfer[]> };
let pump: Pump;
const control = vi.fn(async (url: string, req: RequestInit) => {
    if (url === signed) return new Response('', { status: 200 });
    if (url === '/api/storage/commit') return Response.json({ ok: true });
    if (url !== '/api/storage/presign-upload') throw new Error('unexpected storage request');
    const body = JSON.parse(String(req.body)) as { expected_storage_id?: string };
    if (body.expected_storage_id === storageId) return Response.json({ reused: true, url: '', storageId });
    return Response.json({ url: signed, method: 'PUT', storageId, intentId: crypto.randomUUID(),
        expiresAt: Date.now() + 60_000, headers: { 'if-none-match': '*', 'content-type': file.mime_type,
            'x-amz-checksum-sha256': Buffer.from(hash.slice(7), 'hex').toString('base64') } });
});

async function drain() {
    await pump.processQueue();
    await vi.waitFor(() => expect(pump.running.size).toBe(0));
    return db.file_transfers.get(transfer.id);
}

beforeEach(async () => {
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('fetch', control);
    vi.spyOn(generations, 'usesVersionedUploads').mockReturnValue(true);
    session.user.id = 'A';
    const workspaceId = session.workspace.id = 'transfer-' + crypto.randomUUID();
    storageId = 'or3-generations-v1/' + workspaceId + '/' + crypto.randomUUID();
    db = setActiveWorkspaceDb(workspaceId);
    await db.open();
    await db.sync_state.update('sync_history', { historyIncarnation: 'I', phase: 'ready', firstBindEligible: false });
    db.syncHistoryAtOpen = 'I';
    getHookBridge(db).start();
    outbox = new OutboxManager(db, {
        id: 'gateway', mode: 'gateway', capabilities: { historyIncarnation: 'v1' }, push,
        pull: async () => ({ changes: [], nextCursor: 0, hasMore: false, ...FULL_HISTORY_PULL_RETENTION }),
        subscribe: async () => () => {}, updateCursor: async () => {}, dispose: async () => {},
    }, { workspaceId, principalId: 'A' });
    queue = new queues.FileTransferQueue(db, createGatewayStorageProvider({ id: 's3' }),
        { requireSyncHistory: true, concurrency: 1 });
    vi.spyOn(queues, 'getStorageTransferQueue').mockReturnValue(queue);
    pump = queue as unknown as Pump;
    vi.spyOn(pump, 'scheduleProcessQueue').mockImplementation(() => {});
    queue.setWorkspaceId(workspaceId, 'A');
    await db.transaction('rw', getWriteTxTableNames(db, 'file_meta', { include: ['file_blobs', 'file_transfers'] }), async () => {
        await db.file_meta.put({ ...file });
        await db.file_blobs.put({ hash, blob: new NodeBlob(['hello']) as unknown as Blob });
        transfer = (await queue.enqueue(hash, 'upload', { db, workspaceId }))!;
    });
});
afterEach(async () => {
    queue.dispose();
    outbox.stop();
    _resetHookBridge();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    setActiveWorkspaceDb(null);
    await db.delete();
});

it('keeps an editor’s queued original private and sends identity only on same-origin control requests', async () => {
    expect(transfer.account_id).toBe('A');
    session.user.id = 'B';
    queue.setWorkspaceId(session.workspace.id, 'B');
    expect(await drain()).toMatchObject({ state: 'queued', account_id: 'A' });
    expect(control).not.toHaveBeenCalled();
    const second = await queue.enqueue(hash, 'upload');
    expect(second?.account_id).toBe('B');
    expect(second?.id).not.toBe(transfer.id);
    session.user.id = 'A';
    queue.setWorkspaceId(session.workspace.id, 'A');
    expect(await drain()).toMatchObject({ state: 'done', account_id: 'A' });
    expect((await db.file_transfers.get(second!.id))?.state).toBe('queued');
    expect(control.mock.calls.map(([url, req]) => [url, new Headers(req.headers).get('x-or3-account-id')]))
        .toEqual([['/api/storage/presign-upload', 'A'], [signed, null], ['/api/storage/commit', 'A']]);
    expect((await db.pending_ops.toArray()).every(op => op.accountId === 'A')).toBe(true);
});

it('holds a legacy transfer even when the same account is active', async () => {
    await db.file_transfers.update(transfer.id, { account_id: undefined });
    expect(await drain()).toMatchObject({ state: 'queued', attempts: 0 });
    expect(control).not.toHaveBeenCalled();
    expect(await db.file_transfers.count()).toBe(1);
});

it('does not publish before first binding and resumes without a new upload intent', async () => {
    await db.sync_state.update('sync_history', { historyIncarnation: null, phase: 'unbound', firstBindEligible: true });
    expect(await drain()).toMatchObject({ state: 'queued', attempts: 0 });
    expect(control).not.toHaveBeenCalled();
    expect(await db.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: true });
    expect(pump.scheduleProcessQueue).toHaveBeenCalledWith(2_000);
    await db.sync_state.update('sync_history', { historyIncarnation: 'I', phase: 'ready', firstBindEligible: false });
    expect(await drain()).toMatchObject({ state: 'done' });
});

it.each([true, false])('links a retained original and confirms its put before delete, versioned=%s', async versioned => {
    vi.mocked(generations.usesVersionedUploads).mockReturnValue(versioned);
    await softDeleteFile(hash);
    await outbox.flush();
    expect(push).not.toHaveBeenCalled();
    expect(await drain()).toMatchObject({ state: 'done' });
    expect(await db.file_meta.get(hash)).toMatchObject({ deleted: true, storage_id: storageId });
    await outbox.flush();
    expect(push.mock.calls.map(([batch]) => batch.ops.map(op => op.operation))).toEqual([['put'], ['delete']]);
    expect(push.mock.calls[0]![0].ops[0]!.payload).toMatchObject({ deleted: false, storage_id: storageId });
    expect(await db.pending_ops.count()).toBe(0);
    await restoreMany([hash]);
    await outbox.flush();
    expect(await db.file_meta.get(hash)).toMatchObject({ deleted: false, storage_id: storageId });
    expect(await db.pending_ops.count()).toBe(0);
    expect(control.mock.calls.filter(([url]) => url === signed)).toHaveLength(1);
});

it('repairs a previously completed but unlinked original on restore, without a restart', async () => {
    await softDeleteFile(hash);
    await db.file_transfers.update(transfer.id, { state: 'done' });
    await restoreMany([hash]);
    expect(await db.file_transfers.where('state').equals('queued').count()).toBe(1);
    await drain();
    expect(await db.file_meta.get(hash)).toMatchObject({ deleted: false, storage_id: storageId });
});

it('rolls completion and attachment back together if local storage is interrupted', async () => {
    vi.spyOn(db.file_meta, 'put').mockRejectedValueOnce(new DOMException('transaction interrupted', 'AbortError'));
    expect(await drain()).toMatchObject({ attempts: 0, state: 'queued' });
    expect((await db.file_meta.get(hash))?.storage_id).toBeUndefined();
    await db.file_transfers.update(transfer.id, { retry_at: 0 });
    expect(await drain()).toMatchObject({ state: 'done' });
    expect((await db.file_meta.get(hash))?.storage_id).toBe(storageId);
});

it('reschedules a failed claim and interrupted presign without spending upload attempts', async () => {
    vi.spyOn(pump, 'claimQueuedTransfers').mockRejectedValueOnce(
        new DOMException('Connection to Indexed Database server lost', 'UnknownError'));
    vi.mocked(pump.scheduleProcessQueue).mockClear();
    await pump.processQueue();
    expect(pump.scheduleProcessQueue).toHaveBeenCalledExactlyOnceWith(250);
    control.mockRejectedValueOnce(new DOMException('temporary interruption', 'AbortError'));
    expect(await drain()).toMatchObject({ state: 'queued', attempts: 0, consecutive_deferrals: 1 });
    await db.file_transfers.update(transfer.id, { retry_at: 0 });
    expect(await drain()).toMatchObject({ state: 'done' });
});

it.each(['queued', 'running'] as const)('rearms %s deadlines crossed between scans', async state => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    await db.file_transfers.update(transfer.id, { state, retry_at: 5_010, lease_expires_at: 5_010 });
    const claim = pump.claimQueuedTransfers.bind(queue);
    vi.spyOn(pump, 'claimQueuedTransfers').mockImplementationOnce(async (...args) => {
        const result = await claim(...args);
        now.mockReturnValue(5_020);
        return result;
    });
    vi.mocked(pump.scheduleProcessQueue).mockClear();
    await pump.processQueue();
    expect(pump.scheduleProcessQueue).toHaveBeenCalledExactlyOnceWith(1);
});

it('does not send a private notification delete until the create is acknowledged', async () => {
    const service = new NotificationService(db, useHooks(), 'A');
    expect(await service.create({ type: 'system', title: 'Alert' })).not.toBeNull();
    expect(await service.clearAll()).toBe(1);
    await outbox.flush();
    expect(push.mock.calls.map(([batch]) => batch.ops.map(op => [op.tableName, op.operation])))
        .toEqual([[['notifications', 'put']], [['notifications', 'delete']]]);
    expect(await db.pending_ops.where('status').equals('failed_permanent').count()).toBe(0);
});

it('does not stamp a commit as the new editor when a cookie changes before local attachment', async () => {
    const respond = control.getMockImplementation()!;
    control.mockImplementationOnce(async (path, request) => respond(path, request))
        .mockImplementationOnce(async (path, request) => respond(path, request))
        .mockImplementationOnce(async (path, request) => {
            session.user.id = 'B';
            return respond(path, request);
        });
    expect(await drain()).toMatchObject({ state: 'queued', attempts: 0, account_id: 'A' });
    expect((await db.file_meta.get(hash))?.storage_id).toBeUndefined();
    expect((await db.pending_ops.toArray()).every(row => row.accountId === 'A')).toBe(true);
});

it('binds download and deletion grants without disclosing the account to another origin', async () => {
    const transport = vi.fn(async (_url: string, _req: RequestInit) =>
        Response.json({ ok: true, url: signed, expiresAt: Date.now() + 30_000 }));
    vi.stubGlobal('fetch', transport);
    const local = createGatewayStorageProvider();
    const foreign = createGatewayStorageProvider({ baseUrl: 'https://gateway.invalid' });
    const input = { expectedUserId: 'A', workspaceId: session.workspace.id, hash };
    await local.getPresignedDownloadUrl(input);
    await local.deleteObject!(input);
    await foreign.getPresignedDownloadUrl(input);
    expect(transport.mock.calls.map(([, req]) => new Headers(req.headers).get('x-or3-account-id'))).toEqual(['A', 'A', null]);
    expect(transport.mock.calls[0]![1].redirect).toBe('error');
    expect(JSON.parse(String(transport.mock.calls[2]![1].body))).not.toHaveProperty('expectedUserId');
});

it('preserves a server-backoff notification create across a separate flush before allowing deletion', async () => {
    const service = new NotificationService(db, useHooks(), 'A');
    await service.create({ type: 'system', title: 'Alert' });
    const [created] = await db.pending_ops.where('status').equals('pending').filter(op => op.tableName === 'notifications').toArray();
    await db.pending_ops.update(created!.id, { status: 'retry_wait', nextAttemptAt: Date.now() + 60_000, wireNormalized: true });
    await service.clearAll();
    await outbox.flush();
    expect(push).not.toHaveBeenCalled();
    expect(await db.pending_ops.get(created!.id)).toMatchObject({ status: 'retry_wait', attempts: 0, wireNormalized: true });
    await db.pending_ops.toCollection().modify({ nextAttemptAt: 0 });
    await outbox.flush();
    expect(push.mock.calls.map(([batch]) => batch.ops.map(op => op.operation))).toEqual([['put'], ['delete']]);
});
