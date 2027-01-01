import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import type { SnapshotItem, SnapshotResponse, SyncProvider, SyncScope } from '~~/shared/sync/types';
import { FULL_HISTORY_PULL_RETENTION } from '~~/shared/sync/types';
import { _resetCursorManagers, getSyncStateId } from '../cursor-manager';
import { _resetHookBridge } from '../hook-bridge';
import { SnapshotStager, readSnapshotBootstrapProgress } from '../snapshot-applier';
import { SubscriptionManager } from '../subscription-manager';
import { testUuid } from './sync-test-utils';

const hookState = vi.hoisted(() => ({ doAction: vi.fn(async (_name?: string, _payload?: { pulledCount?: number }) => undefined) }));
vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ doAction: hookState.doAction }) }));

const scope: SyncScope = { workspaceId: 'resume-workspace', principalId: 'owner-account' };
const config = { tables: ['kv'], bootstrapPageSize: 1, snapshotAuthorization: 'owner', reconnectDelays: [60_000] };
const next = 'page-2';
const nowOptions = (binding = 'owner') => ({
    binding, startedAt: Date.now(), expiresAt: Date.now() + 60_000, isCurrent: () => true,
});
const item = (id: string, name = id): SnapshotItem => ({
    kind: 'row', tableName: 'kv', pk: id,
    payload: { id, name, value: id, deleted: false, clock: 1, created_at: 1, updated_at: 1 },
    revision: { clock: 1, hlc: '1:0:remote', opId: testUuid(id) },
});
const page = (items: SnapshotItem[], nextPageToken: string | null = null, snapshotId = 'capture'): SnapshotResponse => ({
    workspaceId: scope.workspaceId, snapshotId, highWatermark: 10, historyIncarnation: 'I', items, nextPageToken,
});
const waitForAbort = <T>(signal?: AbortSignal) => new Promise<T>((_, reject) => {
    const stop = () => reject(new DOMException('cancelled', 'AbortError'));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
});
function provider(id = 'durable-provider') {
    return {
        id, mode: 'gateway' as const,
        capabilities: { historyIncarnation: 'v1', snapshotBootstrap: 'snapshot-v1', subscriptionPages: 'v1' } as const,
        snapshot: vi.fn<NonNullable<SyncProvider['snapshot']>>(async input =>
            input.pageToken ? page([item('b')]) : page([item('a')], next)),
        pull: vi.fn<SyncProvider['pull']>(async input => ({
            historyIncarnation: 'I', changes: [], nextCursor: input.cursor, hasMore: false, ...FULL_HISTORY_PULL_RETENTION,
        })),
        push: vi.fn<SyncProvider['push']>(async () => { throw new Error('Not used'); }),
        subscribe: vi.fn<SyncProvider['subscribe']>(async () => () => undefined),
        updateCursor: vi.fn<SyncProvider['updateCursor']>(async () => undefined),
        dispose: async () => undefined,
    } satisfies SyncProvider;
}

describe('durable first-sync save point', () => {
    let db: Or3DB;
    let managers: SubscriptionManager[];
    beforeEach(async () => {
        _resetCursorManagers(); _resetHookBridge();
        db = new Or3DB(`snapshot-resume-${crypto.randomUUID()}`);
        managers = [];
        await db.open();
        await db.sync_state.put({ id: 'sync_history', historyIncarnation: 'I', phase: 'ready',
            resetTarget: null, firstBindEligible: false, cursor: 0, deviceId: 'test', lastSyncAt: 0 });
    });
    afterEach(async () => {
        await Promise.all(managers.map(manager => manager.stop()));
        _resetCursorManagers(); _resetHookBridge();
        await db.delete();
    });

    function createManager(transport: SyncProvider, authorization = 'owner') {
        const manager = new SubscriptionManager(db, transport, scope, { ...config, snapshotAuthorization: authorization });
        managers.push(manager);
        return manager;
    }

    it.each(['snapshot', 'pull', 'updateCursor'] as const)('fences a stale generation on %s account mismatch', async method => {
        const transport = provider();
        transport[method].mockRejectedValue(Object.assign(new Error('Workspace session changed'), { status: 401 }));
        const manager = createManager(transport);
        const reconnect = vi.spyOn(manager as unknown as { scheduleReconnect(generation: number): void }, 'scheduleReconnect');
        await manager.start();
        await vi.waitFor(() => expect(manager.getStatus()).toBe('disconnected'));
        expect(reconnect).not.toHaveBeenCalled();
        expect(transport[method]).toHaveBeenCalledTimes(1);
        if (method !== 'updateCursor') expect(transport.updateCursor).not.toHaveBeenCalled();
        if (method === 'snapshot') expect(await db.kv.count()).toBe(0);
    });

    it('retains a prefix across independent manager lifecycles and never downloads a committed page twice', async () => {
        const initial = provider();
        initial.snapshot.mockImplementationOnce(async () => page([item('a')], next))
            .mockImplementationOnce(async (_request, options) => waitForAbort(options?.signal));
        const first = createManager(initial);
        const stopped = first.start();
        await vi.waitFor(() => expect(initial.snapshot).toHaveBeenCalledTimes(2));
        expect(await db.kv.count()).toBe(0);
        await first.stop(); await stopped;
        expect(await readSnapshotBootstrapProgress(db, scope)).toEqual({ phase: 'downloading', downloadedRecords: 1 });

        const pending = { id: 'a', name: 'a', value: 'unsent edit', deleted: false, clock: 8,
            hlc: '8:0:local', op_id: testUuid('unsent'), created_at: 1, updated_at: 8 };
        await db.kv.put(pending);
        await db.pending_ops.put({ accountId: scope.principalId, id: pending.op_id, pk: pending.id, tableName: 'kv', operation: 'put',
            payload: pending, status: 'pending', attempts: 0, createdAt: Date.now(),
            stamp: { opId: pending.op_id, clock: pending.clock, hlc: pending.hlc, deviceId: 'local' } });
        const owned = (await db.pending_ops.get(pending.op_id))!;
        await db.kv.put({ ...pending, id: 'b', name: 'b', op_id: testUuid('legacy') });
        for (const accountId of ['other', undefined]) {
            const id = testUuid(accountId ?? 'legacy');
            await db.pending_ops.put({ ...owned, accountId, id, pk: 'b',
                payload: { ...pending, id: 'b', name: 'b', op_id: id },
                stamp: { ...owned.stamp, opId: id } });
        }
        const resumed = provider();
        const second = createManager(resumed);
        await second.start();
        expect(resumed.snapshot.mock.calls.map(([request]) => request.pageToken)).toEqual([next]);
        expect(resumed.pull.mock.calls.map(([request]) => request.cursor)).toEqual([10]);
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['a', 'b']);
        expect(await db.kv.get('a')).toMatchObject({ value: 'unsent edit', clock: 8 });
        expect(await db.kv.get('b')).toMatchObject({ value: 'b', clock: 1 });
        expect(await db.pending_ops.count()).toBe(2);
        expect(await db.pending_ops.get(testUuid('legacy'))).toBeUndefined();
        expect(await db.sync_quarantine.toArray()).toMatchObject([{
            accountId: undefined, status: 'quarantined', op: { id: testUuid('legacy') },
            localRow: { id: 'b', value: 'unsent edit' },
        }]);
        expect(await db.pending_ops.get(pending.op_id)).toMatchObject({ status: 'pending' });
        expect(await db.sync_state.get(getSyncStateId(scope))).toMatchObject({ cursor: 10 });
        expect(await readSnapshotBootstrapProgress(db, scope)).toBeNull();
    });

    it.each(['http', 'convex'] as const)('restarts an expired %s receipt once without touching canonical data', async kind => {
        const initial = provider();
        initial.snapshot.mockImplementationOnce(async () => page([item('a')], next))
            .mockImplementationOnce(async (_request, options) => waitForAbort(options?.signal));
        const first = createManager(initial);
        const stopped = first.start();
        await vi.waitFor(() => expect(initial.snapshot).toHaveBeenCalledTimes(2));
        await first.stop(); await stopped;
        await db.kv.put({ id: 'local', name: 'openai_api_key', value: 'local-only', deleted: false, clock: 1, created_at: 1, updated_at: 1 });

        const resumed = provider();
        resumed.snapshot.mockImplementationOnce(async () => {
            throw kind === 'convex' ? { data: { statusCode: 410, code: 'OR3_SYNC_SNAPSHOT_UNAVAILABLE' } } : { status: 410 };
        }).mockImplementationOnce(async () => page([item('c')], 'fresh-page-2', 'fresh'))
            .mockImplementationOnce(async () => page([item('d')], null, 'fresh'));
        await createManager(resumed).start();
        expect(resumed.snapshot.mock.calls.map(([request]) => request.pageToken)).toEqual([next, undefined, 'fresh-page-2']);
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['c', 'd', 'local']);
        expect(await readSnapshotBootstrapProgress(db, scope)).toBeNull();
    });

    it.each(['role', 'provider'] as const)('does not reuse pages after a %s change', async kind => {
        const initial = provider();
        initial.snapshot.mockImplementationOnce(async () => page([item('a')], next))
            .mockImplementationOnce(async (_request, options) => waitForAbort(options?.signal));
        const first = createManager(initial);
        const stopped = first.start();
        await vi.waitFor(() => expect(initial.snapshot).toHaveBeenCalledTimes(2));
        await first.stop(); await stopped;

        const downgraded = provider(kind === 'provider' ? 'another-provider' : undefined);
        await createManager(downgraded, kind === 'role' ? 'viewer' : 'owner').start();
        expect(downgraded.snapshot.mock.calls.map(([request]) => request.pageToken)).toEqual([undefined, next]);
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['a', 'b']);
    });

    it('reauthorizes the original completed snapshot after a stop before installation', async () => {
        const initial = provider();
        const first = createManager(initial);
        hookState.doAction.mockImplementation(async (name?: string, payload?: { pulledCount?: number }) => {
            if (name === 'sync.bootstrap:action:progress' && payload?.pulledCount === 2) await first.stop();
        });
        try {
            await first.start();
            expect(await db.kv.count()).toBe(0);
            expect(await readSnapshotBootstrapProgress(db, scope)).toEqual({ phase: 'downloading', downloadedRecords: 2 });
        } finally {
            hookState.doAction.mockImplementation(async () => undefined);
        }

        const resumed = provider();
        await createManager(resumed).start();
        expect(resumed.snapshot.mock.calls.map(([request]) => request.pageToken)).toEqual([next]);
        expect(resumed.pull.mock.calls.map(([request]) => request.cursor)).toEqual([10]);
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['a', 'b']);
    });

    it('discards a resumed receipt on a real access denial without starting another download', async () => {
        const initial = provider();
        initial.snapshot.mockImplementationOnce(async () => page([item('a')], next))
            .mockImplementationOnce(async (_request, options) => waitForAbort(options?.signal));
        const first = createManager(initial);
        const stopped = first.start();
        await vi.waitFor(() => expect(initial.snapshot).toHaveBeenCalledTimes(2));
        await first.stop(); await stopped;

        const denied = provider();
        denied.snapshot.mockRejectedValue({ status: 403 });
        const resumed = createManager(denied);
        await resumed.start();
        expect(denied.snapshot.mock.calls.map(([request]) => request.pageToken)).toEqual([next]);
        expect(resumed.getStatus()).toBe('error');
        expect(await db.kv.count()).toBe(0);
        expect(await readSnapshotBootstrapProgress(db, scope)).toBeNull();
    });

    it('does not install a backend response without qualified history support', async () => {
        const transport = provider();
        transport.snapshot.mockResolvedValue({ ...page([item('a')]), historyIncarnation: undefined });
        const manager = createManager(transport);
        await manager.start();
        expect(manager.getStatus()).toBe('error');
        expect(transport.pull).not.toHaveBeenCalled();
        expect(await db.kv.count()).toBe(0);
        expect(await readSnapshotBootstrapProgress(db, scope)).toBeNull();
    });

    it('keeps the tail gate after install and completes real catch-up after restart', async () => {
        const initial = provider();
        initial.pull.mockImplementationOnce(async (_request, options) => waitForAbort(options?.signal));
        const first = createManager(initial);
        const stopped = first.start();
        await vi.waitFor(() => expect(initial.pull).toHaveBeenCalledTimes(1));
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['a', 'b']);
        expect(await readSnapshotBootstrapProgress(db, scope)).toEqual({ phase: 'catching-up', downloadedRecords: 2 });
        await first.stop(); await stopped;

        const resumed = provider();
        const idle = { historyIncarnation: 'I', ...FULL_HISTORY_PULL_RETENTION, changes: [], nextCursor: 11, hasMore: false };
        resumed.pull.mockResolvedValueOnce(idle);
        await createManager(resumed).start();
        expect(resumed.snapshot).not.toHaveBeenCalled();
        expect(resumed.pull.mock.calls.map(([request]) => request.cursor)).toEqual([10]);
        expect(await readSnapshotBootstrapProgress(db, scope)).toBeNull();
        await resumed.subscribe.mock.calls[0]![3]!.onPage!(11, idle);
        expect(resumed.updateCursor.mock.calls.map(([, , version]) => version)).toEqual([11]);
    });

    it('retries a throttled snapshot ACK on a quiet page only after Retry-After', async () => {
        const transport = provider();
        transport.updateCursor.mockRejectedValueOnce({ status: 429, retryAfterMs: 25_000 });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
            await createManager(transport).start();
            const receive = transport.subscribe.mock.calls[0]![3]!.onPage!;
            const idle = { historyIncarnation: 'I', ...FULL_HISTORY_PULL_RETENTION, changes: [], nextCursor: 10, hasMore: false };
            await receive(10, idle);
            expect(transport.updateCursor).toHaveBeenCalledTimes(1);
            clock.mockReturnValue(Date.now() + 25_000);
            await receive(10, idle);
            await receive(10, idle);
            expect(transport.updateCursor.mock.calls.map(([, , version]) => version)).toEqual([10, 10]);
        } finally { clock.mockRestore(); }
    });

    it.each(['throttled', 'accepted'])('keeps newer live coverage when a pending snapshot ACK is %s', async outcome => {
        const transport = provider();
        const first = Promise.withResolvers<void>();
        transport.updateCursor.mockReturnValueOnce(first.promise);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
            await createManager(transport).start();
            const receive = transport.subscribe.mock.calls[0]![3]!.onPage!;
            const page = { historyIncarnation: 'I', ...FULL_HISTORY_PULL_RETENTION, changes: [], nextCursor: 11, hasMore: false };
            await receive(10, page);
            expect((await db.sync_state.get(getSyncStateId(scope)))?.cursor).toBe(11);
            expect(transport.updateCursor).toHaveBeenCalledTimes(1);
            if (outcome === 'throttled') {
                first.reject({ status: 429, retryAfterMs: 25_000 });
                await receive(11, { ...page, nextCursor: 12 });
                clock.mockReturnValue(Date.now() + 24_999);
                await receive(12, { ...page, nextCursor: 12 });
                expect(transport.updateCursor).toHaveBeenCalledTimes(1);
                clock.mockReturnValue(Date.now() + 1);
            } else {
                first.resolve();
            }
            const latest = outcome === 'throttled' ? 12 : 11;
            await receive(latest, { ...page, nextCursor: latest });
            await receive(latest, { ...page, nextCursor: latest });
            expect(transport.updateCursor.mock.calls.map(([, , version]) => version)).toEqual([10, latest]);
        } finally { first.resolve(); clock.mockRestore(); }
    });

    it('rejects a repeated continuation across an app reopen and keeps canonical data hidden', async () => {
        const initial = new SnapshotStager(db, scope, ['kv']);
        await initial.start(nowOptions());
        await initial.appendPage(page([item('a')], next));
        await initial.appendPage(page([item('b')], 'page-3'), next);

        const adopted = new SnapshotStager(db, scope, ['kv']);
        await adopted.start(nowOptions());
        await expect(adopted.appendPage(page([item('c')], next), 'page-3')).rejects.toThrow('token repeated');
        expect(await db.kv.count()).toBe(0);
        expect(await db.snapshot_staging.count()).toBe(3);
        expect(adopted.getReceipt()?.nextPageToken).toBe('page-3');
    });

    it('restores the validated order boundary after a filtered-only page', async () => {
        const initial = new SnapshotStager(db, scope, ['kv']);
        await initial.start(nowOptions());
        await initial.appendPage(page([item('zz', 'openai_api_key')], next));
        expect(await db.snapshot_staging.count()).toBe(1);

        const adopted = new SnapshotStager(db, scope, ['kv']);
        await adopted.start(nowOptions());
        expect(adopted.getReceipt()).toMatchObject({ sequence: 0, previousKey: ['kv', 'zz', 'row'] });
        await expect(adopted.appendPage(page([item('a')]), next)).rejects.toThrow('out of order');
        await adopted.appendPage(page([item('zzz')]), next);
        await adopted.apply('test');
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['zzz']);
    });

    it('rolls back the staged page and receipt together, including when a newer tab adopts it', async () => {
        const initial = new SnapshotStager(db, scope, ['kv']);
        await initial.start(nowOptions());
        await initial.appendPage(page([item('a')], next));
        let checks = 0;
        await expect(initial.appendPage(page([item('b')]), next, () => ++checks === 1)).rejects.toMatchObject({ name: 'AbortError' });
        expect(await db.snapshot_staging.count()).toBe(2);
        expect(initial.getReceipt()?.nextPageToken).toBe(next);

        const newer = new SnapshotStager(db, scope, ['kv']);
        await newer.start(nowOptions());
        await expect(initial.appendPage(page([item('b')]), next)).rejects.toMatchObject({ name: 'AbortError' });
        await initial.dispose();
        expect(await db.snapshot_staging.count()).toBe(2);
        await newer.appendPage(page([item('b')]), next);
        await newer.apply('test');
        expect(await db.kv.orderBy('id').primaryKeys()).toEqual(['a', 'b']);
    });

    it('clears a corrupt prefix instead of applying it', async () => {
        const first = new SnapshotStager(db, scope, ['kv']);
        await first.start(nowOptions());
        await first.appendPage(page([item('a'), item('b'), item('c')], next));
        await db.snapshot_staging.delete(`${first.getGeneration()}:1`);
        const adopted = new SnapshotStager(db, scope, ['kv']);
        await adopted.start(nowOptions());
        expect(adopted.getReceipt()).toBeUndefined();
        expect(await db.snapshot_staging.count()).toBe(1);
        expect(await db.kv.count()).toBe(0);
    });
});
